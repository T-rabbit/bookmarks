/**
 * app.js — 主应用入口（书签页）
 * 职责：初始化主题、绑定顶栏/侧栏事件、加载数据、串起键盘快捷键。
 */

import { api, goLogin, errorMessage } from './js/api.js';
import { letterOf } from './js/dom.js';
import { initTheme, toggleTheme } from './js/theme.js';
import { toast } from './js/toast.js';
import * as store from './js/store.js';
import * as actions from './js/actions.js';
import { render, initViewEvents } from './js/render.js';
import { installKeyboard } from './js/keys.js';
import { openInvites } from './js/invites.js';
import { openChangePassword } from './js/dialogs.js';
import { initDragAndDrop } from './js/dnd.js';

const $ = (id) => document.getElementById(id);
const SORT_KEY = 'bm-sort';
const SORT_VALUES = ['created', 'clicked', 'popular', 'title', 'custom'];

initTheme();

/* ---------- 小工具 ---------- */
const searchInput = $('q');
const clearBtn = $('q-clear');
const sortSelect = $('sort');
const userBtn = $('user-btn');
const userMenu = $('user-menu');

function focusSearch() {
  if (!searchInput) return;
  searchInput.focus();
  const len = searchInput.value.length;
  try {
    searchInput.setSelectionRange(len, len);
  } catch {
    /* 部分输入框不支持，忽略 */
  }
}

function setMenuOpen(open) {
  if (!userMenu || !userBtn) return;
  userMenu.hidden = !open;
  userBtn.setAttribute('aria-expanded', String(open));
}

/**
 * 把顶栏真实高度写进 --topbar-bottom。
 * toast 用 `top: calc(var(--topbar-bottom) + 20px)` 定位，从而永远在顶栏下方，
 * 不会因为顶栏换行/字号变化而压住排序、添加、主题、头像等按钮。
 */
function syncTopbarOffset() {
  const bar = document.querySelector('.topbar');
  if (!bar) return;
  const bottom = Math.round(bar.getBoundingClientRect().bottom);
  if (bottom > 0) document.documentElement.style.setProperty('--topbar-bottom', `${bottom}px`);
}

/* ---------- 离线细条（v1.2） ---------- */
function syncOfflineBar() {
  const bar = $('offline-bar');
  if (!bar) return;
  bar.hidden = !store.state.offline;
  document.body.classList.toggle('is-offline', Boolean(store.state.offline));
}

/** 网络回来 / 页面重新可见时，静默重试一次完整同步（成功自动隐藏离线条） */
function retryWhenOnline() {
  const retry = () => {
    if (!store.state.user) return;
    syncSession().catch(() => {});
  };
  window.addEventListener('online', retry);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && store.state.offline) retry();
  });
}

/* ---------- 账户信息 ---------- */
function applyUser(user) {
  if (!user) return;
  const name = String(user.name || '我');
  if (userBtn) {
    userBtn.textContent = letterOf(name, '我');
    userBtn.title = name;
  }
  const nameEl = $('user-name');
  if (nameEl) nameEl.textContent = name;
  const ownerEl = $('user-owner');
  if (ownerEl) ownerEl.hidden = !user.isOwner;
  const subEl = $('user-sub');
  if (subEl) subEl.textContent = user.isOwner ? '站长 · 数据仅自己可见' : '数据仅自己可见';

  // 邀请码管理只给站长看（v1.1 §14）；非站长连入口都不渲染
  const invitesEl = $('menu-invites');
  if (invitesEl) invitesEl.hidden = !user.isOwner;
}

/* ---------- 事件绑定 ---------- */
function bindChrome() {
  // 顶栏高度同步（首屏、窗口变化、顶栏自身尺寸变化都要跟着走）
  syncTopbarOffset();
  window.addEventListener('resize', syncTopbarOffset, { passive: true });
  if (typeof ResizeObserver === 'function') {
    const bar = document.querySelector('.topbar');
    if (bar) new ResizeObserver(syncTopbarOffset).observe(bar);
  }

  // 搜索：输入即过滤
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      store.setQuery(searchInput.value);
    });
    searchInput.addEventListener('search', () => {
      store.setQuery(searchInput.value);
    });
  }
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      if (searchInput) searchInput.value = '';
      store.setQuery('');
      focusSearch();
    });
  }

  // 排序（记住上次选择）
  if (sortSelect) {
    try {
      const saved = localStorage.getItem(SORT_KEY);
      if (saved && SORT_VALUES.includes(saved)) {
        sortSelect.value = saved;
        store.state.sort = saved;
      }
    } catch {
      /* ignore */
    }
    sortSelect.addEventListener('change', () => {
      const value = SORT_VALUES.includes(sortSelect.value) ? sortSelect.value : 'created';
      store.setSort(value);
      try {
        localStorage.setItem(SORT_KEY, value);
      } catch {
        /* ignore */
      }
    });
  }

  // 顶部添加
  $('add')?.addEventListener('click', () => actions.addBookmark());

  // 侧栏导入 / 导出
  $('import-btn')?.addEventListener('click', () => actions.importBookmarks());
  $('export-btn')?.addEventListener('click', () => actions.exportBookmarks('html'));

  // 账户菜单
  userBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    setMenuOpen(userMenu.hidden);
  });
  document.addEventListener('click', (e) => {
    if (!userMenu || userMenu.hidden) return;
    if (e.target instanceof Element && e.target.closest('.user-wrap')) return;
    setMenuOpen(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && userMenu && !userMenu.hidden) setMenuOpen(false);
  });

  $('menu-invites')?.addEventListener('click', () => {
    setMenuOpen(false);
    openInvites();
  });
  $('menu-import')?.addEventListener('click', () => {
    setMenuOpen(false);
    actions.importBookmarks();
  });
  $('menu-export')?.addEventListener('click', () => {
    setMenuOpen(false);
    actions.exportBookmarks('html');
  });
  $('menu-password')?.addEventListener('click', () => {
    setMenuOpen(false);
    openChangePassword();
  });

  // v1.5 批量多选操作条
  $('batch-toggle')?.addEventListener('click', () => store.setBatchMode(!store.state.batchMode));
  $('batch-cancel')?.addEventListener('click', () => store.setBatchMode(false));
  $('batch-select-all')?.addEventListener('click', () => store.selectAllVisible());
  $('batch-move')?.addEventListener('click', () => actions.batchMoveGroup());
  $('batch-tag')?.addEventListener('click', () => actions.batchAddTags());
  $('batch-delete')?.addEventListener('click', () => actions.batchDelete());

  // v1.7 双地址（内网/公网）访问模式切换
  $('net-mode')?.addEventListener('click', (e) => {
    const btn = e.target instanceof Element ? e.target.closest('[data-net]') : null;
    if (!btn) return;
    store.setNetMode(btn.dataset.net);
  });
  window.addEventListener('online', () => {
    if (store.state.netMode === 'auto' && store.hasAnyDualUrl()) {
      store.probeLanReachability(true).catch(() => {});
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && store.state.batchMode && !document.querySelector('dialog[open]')) {
      store.setBatchMode(false);
    }
  });
  $('menu-logout')?.addEventListener('click', async () => {
    setMenuOpen(false);
    try {
      await api.logout();
    } catch {
      /* 后端失败也照样退出本地会话 */
    }
    // 退出登录必须清缓存：换账号绝不能看到上一个账号的数据（SPEC v1.2 §18.2）
    store.clearAllCaches();
    location.replace('/login');
  });

  // 键盘
  installKeyboard({
    onNew: () => actions.addBookmark(),
    onOpen: (item) => actions.openItem(item),
    onFocusSearch: focusSearch,
    onToggleTheme: () => toggleTheme(),
  });

  initViewEvents({ onFocusSearch: focusSearch });
  // v1.4：拖拽排序（Pointer Events，触屏长按；HTML5 DnD 不可用于移动端）
  initDragAndDrop();
}

/* ---------- 渲染订阅：输入框与状态保持同步 ---------- */
function bindRender() {
  store.subscribe(() => {
    if (searchInput && searchInput.value !== store.state.query) {
      searchInput.value = store.state.query;
    }
    if (clearBtn) clearBtn.hidden = !store.state.query;
    syncOfflineBar();
    render();
  });
}

/* ---------- 启动 ---------- */
/** load 之后再动态加载 sw-client 并注册（首访不抢首屏连接/带宽） */
function setupServiceWorker() {
  const start = () => {
    import('./js/sw-client.js')
      .then((mod) => mod.registerServiceWorker())
      .catch(() => {});
  };
  if (document.readyState === 'complete') start();
  else window.addEventListener('load', start, { once: true });
}

function resetClientState() {
  store.state.items = [];
  store.state.tags = [];
  store.state.stats = null;
  store.state.rev = '';
  store.state.ready = false;
  store.state.offline = false;
  store.state.synced = false;
  store.bumpVersion();
}

/**
 * 会话校验 + 数据同步（boot 与「网络恢复」重试共用）
 * - /api/auth/me 401 → 清缓存跳登录
 * - 网络失败/超时：有缓存就进入离线模式（保留内容 + 显示离线条），没有缓存才显示错误页
 * - 其余成功路径：条件请求 bootstrap（304 就什么都不做）
 */
async function syncSession() {
  let user;
  try {
    user = await store.loadMe();
  } catch (err) {
    if (err && err.status === 401) {
      store.clearAllCaches();
      goLogin();
      return;
    }
    if (store.state.ready) {
      // 离线：继续用本地缓存
      store.setOffline(true);
      return;
    }
    throw err;
  }

  if (!user) {
    store.clearAllCaches();
    goLogin();
    return;
  }

  const cachedId = store.state.user ? Number(store.state.user.id) : null;
  if (cachedId && cachedId !== Number(user.id)) {
    // 同一浏览器换了账号：清掉上一个人的缓存，避免闪现/串数据
    store.clearAllCaches();
    resetClientState();
  }
  applyUser(user);
  await store.bootstrap();
  if (store.state.netMode === 'auto' && store.hasAnyDualUrl()) {
    store.probeLanReachability().catch(() => {});
  }
}

async function boot() {
  // v1.2：Service Worker 放到 load 之后（动态 import，不进首屏模块图；失败静默）
  setupServiceWorker();
  retryWhenOnline();

  // 1) 先用上次缓存（key 含 userId）瞬间铺满页面，重复访问不等网络
  const cache = store.readCache();
  if (cache) {
    store.applyCache(cache);
    applyUser(cache.user);
  }
  bindRender();
  render();

  // 2) 校验会话 + 条件请求（带上次 rev，304 就什么都不做）
  try {
    await syncSession();
    if (store.state.offline && cache) {
      toast('网络不给力，正在显示本地缓存', 'info', 3200);
    }
  } catch (err) {
    // 没有任何缓存可用时，才显示错误空态
    store.state.ready = true;
    store.state.error = errorMessage(err);
    store.emit();
    toast(`书签加载失败：${errorMessage(err)}`, 'error', 4000);
  }
}


bindChrome();
boot();
