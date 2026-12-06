/**
 * sw.js — Service Worker（v1.2「本地缓存优先」）
 *
 * 目标：app shell 走本地缓存，二次访问静态资源 0 网络传输；数据新鲜度交给
 *       /api/bookmarks 的 ETag（304）与 store 的 rev 校验，SW 不碰 /api/*。
 *
 * 策略：
 *  - install：从 GET /api/version 取 assets 指纹做缓存版本号，预缓存 shell
 *  - fetch  ：同源导航请求 + shell 静态资源 → cache-first + 后台更新（SWR）
 *             /api/*、跨域、非 GET 一律不拦截（直接走网络）
 *  - activate：删掉旧前缀缓存、clients.claim()，升级时通知页面（由页面弹 toast，不自动刷新）
 *  - 离线：导航请求无缓存且网络失败 → 返回内联离线页（中文），不白屏
 *
 * 无构建、无依赖，纯静态文件。
 */

const CACHE_PREFIX = 'bm-shell-';
const FALLBACK_CACHE = `${CACHE_PREFIX}unversioned`;
const META_CACHE = 'bm-meta';
const META_KEY = '/active-cache-name';

/** 预缓存清单：/ 与 /login 两个页面 + 全部静态资源（含 ES 模块） */
const SHELL = [
  '/',
  '/login',
  '/style.css',
  '/theme-boot.js',
  '/app.js',
  '/login.js',
  '/favicon.svg',
  '/manifest.webmanifest',
  '/js/api.js',
  '/js/pinyin.js',
  '/js/store.js',
  '/js/dom.js',
  '/js/icons.js',
  '/js/render.js',
  '/js/dialogs.js',
  '/js/actions.js',
  '/js/keys.js',
  '/js/theme.js',
  '/js/toast.js',
  '/js/invite-code.js',
  '/js/invites.js',
  '/js/groups.js',
  '/js/dnd.js',
  '/js/sw-client.js',
];

const SHELL_ASSETS = new Set(SHELL.filter((url) => url !== '/' && url !== '/login'));

/* ---------------- 缓存名字（跨 SW 重启保持稳定） ---------------- */
let shellCachePromise = null;

/** 当前应使用的缓存名：优先读 meta 记录（跨 SW 重启也能拿到），否则扫描 */
async function readActiveName() {
  try {
    const meta = await caches.open(META_CACHE);
    const res = await meta.match(META_KEY);
    if (res) {
      const name = (await res.text()).trim();
      if (name && (await caches.has(name))) return name;
    }
  } catch {
    /* ignore */
  }
  try {
    const keys = await caches.keys();
    const existing = keys.filter((key) => key.startsWith(CACHE_PREFIX));
    return existing[0] || FALLBACK_CACHE;
  } catch {
    return FALLBACK_CACHE;
  }
}

async function writeActiveName(name) {
  try {
    const meta = await caches.open(META_CACHE);
    await meta.put(META_KEY, new Response(name));
  } catch {
    /* ignore */
  }
}

async function shellCache() {
  if (!shellCachePromise) {
    shellCachePromise = (async () => {
      try {
        const name = await readActiveName();
        return { name, cache: await caches.open(name) };
      } catch {
        return { name: FALLBACK_CACHE, cache: await caches.open(FALLBACK_CACHE) };
      }
    })();
  }
  return shellCachePromise;
}

/* ---------------- 版本号：/api/version 的 assets 指纹 ---------------- */
async function fetchVersion() {
  try {
    const res = await fetch('/api/version', { cache: 'no-store' });
    if (!res || !res.ok) return '';
    const data = await res.json();
    return (data && typeof data.assets === 'string' && data.assets) || '';
  } catch {
    return '';
  }
}

/** base64 指纹 → 安全的缓存名片段 */
function cacheNameFor(assets) {
  const safe = String(assets || '')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, 24);
  return `${CACHE_PREFIX}${safe || 'unversioned'}`;
}

/* ---------------- install：预缓存 shell ---------------- */
self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const assets = await fetchVersion();
      const name = assets ? cacheNameFor(assets) : FALLBACK_CACHE;
      shellCachePromise = null;
      let cache;
      try {
        cache = await caches.open(name);
      } catch {
        return;
      }
      shellCachePromise = Promise.resolve({ name, cache });
      await Promise.all(
        SHELL.map(async (url) => {
          try {
            // cache: 'reload' 绕过 HTTP 缓存，确保拿到当前部署的字节
            const res = await fetch(new Request(url, { cache: 'reload', redirect: 'follow' }));
            if (!res || !res.ok || res.redirected) return; // 302 到 /login 的响应不能缓存成 '/'
            await cache.put(url, res.clone());
          } catch {
            /* 单个资源失败不影响整体安装 */
          }
        }),
      );
      // 预缓存完成后再登记为「当前缓存」，避免旧 SW 用到半成品
      await writeActiveName(name);
      // 新 SW 立刻接管，配合页面 toast 提示「刷新后生效」
      await self.skipWaiting();
    })(),
  );
});

/* ---------------- activate：淘汰旧缓存 + 接管 ---------------- */
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const { name } = await shellCache();
      let removed = 0;
      try {
        const keys = await caches.keys();
        await Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== name)
            .map(async (key) => {
              removed += 1;
              await caches.delete(key);
            }),
        );
      } catch {
        /* ignore */
      }
      try {
        await self.clients.claim();
      } catch {
        /* ignore */
      }
      if (removed > 0) {
        updatedAt = Date.now();
        // 发版后的新版本接管：让页面弹一次 toast（不自动刷新）
        try {
          const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
          for (const client of clients) client.postMessage({ type: 'bm:updated' });
        } catch {
          /* ignore */
        }
      }
    })(),
  );
});

/* ---------------- 离线兜底页 ---------------- */
function offlineResponse() {
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>离线 · 我的书签</title>
<style>
  :root { color-scheme: light dark; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; padding:24px;
         font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
         background:#f5f6f9; color:#15171c; }
  @media (prefers-color-scheme: dark) { body { background:#0c0e12; color:#edf0f5; } }
  .box { max-width:26rem; text-align:center; }
  .mark { width:54px; height:54px; margin:0 auto 18px; border-radius:16px; display:grid; place-items:center;
          background:rgba(79,70,229,.12); color:#4f46e5; font-size:26px; }
  h1 { font-size:18px; margin:0 0 8px; }
  p { margin:0 0 8px; font-size:13.5px; line-height:1.7; color:#5b6270; }
  @media (prefers-color-scheme: dark) { p { color:#9aa3b2; } }
  a { display:inline-block; margin-top:14px; padding:8px 16px; border-radius:10px; text-decoration:none;
      background:#4f46e5; color:#fff; font-size:13.5px; }
</style></head>
<body><div class="box">
  <div class="mark">⌁</div>
  <h1>当前离线</h1>
  <p>网络连接不可用，这台设备上还没有可用的本地缓存。</p>
  <p>恢复网络后点下面的按钮重新加载即可继续使用。</p>
  <a href="/">重新加载</a>
</div></body></html>`;
  return new Response(html, {
    status: 503,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/* ---------------- 运行时：导航与静态资源 ---------------- */
function isNavigation(request) {
  if (request.mode === 'navigate') return true;
  const accept = request.headers.get('accept') || '';
  return accept.includes('text/html');
}

async function cacheFirstWithUpdate(request, isNav) {
  const { cache } = await shellCache();

  // 导航带 query（如 /login?next=/）时忽略 search 匹配同一路径
  const cached = await cache.match(request, isNav ? { ignoreSearch: true } : undefined);

  const networkPromise = fetch(request)
    .then(async (response) => {
      if (response && response.ok && response.status !== 304 && !response.redirected) {
        try {
          await cache.put(request, response.clone());
        } catch {
          /* ignore */
        }
      }
      return response;
    })
    .catch(() => null);

  if (cached) {
    // 后台更新，不等它
    networkPromise.catch(() => {});
    return cached;
  }

  const response = await networkPromise;
  if (response) return response;
  if (isNav) return offlineResponse();
  return new Response('', { status: 504, statusText: 'offline' });
}

/* ---------------- 运行时版本检查（发版即生效） ----------------
 * 浏览器只在 sw.js 字节变化时才会重新 install；我们靠 /api/version 的 assets 指纹
 * 在每次导航时（节流 5 秒）自检：指纹变了就预缓存新 shell、删旧缓存、通知页面。
 */
let lastVersionCheck = 0;
/** 最近一次换缓存的时间戳（页面 load 后才挂监听，靠它补发一次「已更新」提示） */
let updatedAt = 0;

async function maybeUpdate() {
  const now = Date.now();
  if (now - lastVersionCheck < 5000) return;
  lastVersionCheck = now;

  const assets = await fetchVersion();
  if (!assets) return;
  const name = cacheNameFor(assets);

  const current = await readActiveName();
  if (name === current) return;

  let cache;
  try {
    cache = await caches.open(name);
  } catch {
    return;
  }
  await Promise.all(
    SHELL.map(async (url) => {
      try {
        const res = await fetch(new Request(url, { cache: 'reload' }));
        if (!res || !res.ok || res.redirected) return;
        await cache.put(url, res.clone());
      } catch {
        /* ignore */
      }
    }),
  );

  await writeActiveName(name);
  shellCachePromise = Promise.resolve({ name, cache });

  let removed = 0;
  try {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => key.startsWith(CACHE_PREFIX) && key !== name)
        .map(async (key) => {
          removed += 1;
          await caches.delete(key);
        }),
    );
  } catch {
    /* ignore */
  }

  if (removed > 0) {
    updatedAt = Date.now();
    try {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clients) client.postMessage({ type: 'bm:updated' });
    } catch {
      /* ignore */
    }
  }
}

/** 页面在 load 之后主动问一句：刚刚是不是换过版本？（30 秒内有效） */
self.addEventListener('message', (event) => {
  const data = (event && event.data) || {};
  if (data.type !== 'bm:query-update') return;
  if (updatedAt && Date.now() - updatedAt < 30000) {
    updatedAt = 0;
    try {
      if (event.source && typeof event.source.postMessage === 'function') {
        event.source.postMessage({ type: 'bm:updated' });
      }
    } catch {
      /* ignore */
    }
  }
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (!request || request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // 跨域不拦截
  if (url.origin !== self.location.origin) return;
  // 数据接口交给 ETag / store 自己处理，SW 不插手
  if (url.pathname.startsWith('/api/')) return;
  // SW 脚本自身、油猴/脚本猫 .user.js 安装脚本、Range 请求不拦截
  if (url.pathname === '/sw.js' || url.pathname.endsWith('.user.js')) return;
  if (request.headers.has('range')) return;

  const nav = isNavigation(request);
  const isShellAsset = SHELL_ASSETS.has(url.pathname);
  if (!nav && !isShellAsset) return;

  event.respondWith(cacheFirstWithUpdate(request, nav));
  if (nav) event.waitUntil(maybeUpdate().catch(() => {}));
});
