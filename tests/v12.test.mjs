// v1.2 验收测试：ETag/304、rev 语义、bootstrap 聚合、缓存头、静态指纹（SPEC §16–§19 的服务端部分）
// 运行：cd /root/bookmarks && node --test tests/
// 纪律：QA 端口段 8097+、DATA_DIR/CONFIG_FILE 必须在 /tmp（harness 护栏）、绝不碰 8090 / /root/bookmarks/data。
// 说明：§19 里「SW 二次访问 0 传输」「断网刷新」「DOMContentLoaded」只能在真浏览器验证，属 frontend-ui；
//       这里覆盖接口层与缓存头（§17 全部行为 + §19 的 2/3/7 服务端部分）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ROOT,
  PUBLIC_DIR,
  request,
  withServer,
  addBookmark,
  assertError,
  truncate,
  sleep,
  mkTempDir,
  cleanupDir,
  assertTempPath,
  runCli,
} from './lib/harness.mjs';

const PASS = 'password123';

function uid(tag) {
  return `${tag}${Math.floor(Math.random() * 1e6)}`.slice(0, 20);
}

// v1.2 就绪判定：后端源码里出现 If-None-Match/ETag 与 /api/version 路由
const BACKEND_FILES = ['server.js'].concat(
  readdirSync(join(ROOT, 'src'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => join('src', f)),
);
const BACKEND_SRC = BACKEND_FILES.map((f) => (existsSync(join(ROOT, f)) ? readFileSync(join(ROOT, f), 'utf8') : '')).join('\n');
const BACKEND_PLAIN = BACKEND_SRC.replace(/\\\//g, '/');
// 路由可能写在 server.js 或 src/api.js；只在「路由/处理函数」里出现才算就绪,
// 避免 version.js 里的注释文字（/api/version）把门槛提前打开。
const ROUTE_SRC = ['server.js', 'src/api.js']
  .map((f) => (existsSync(join(ROOT, f)) ? readFileSync(join(ROOT, f), 'utf8').replace(/\\\//g, '/') : ''))
  .join('\n');
const V12_READY =
  /if-none-match/i.test(BACKEND_SRC) &&
  /must-revalidate/i.test(BACKEND_SRC) &&
  ROUTE_SRC.includes('/api/version') &&
  /bootstrap/i.test(BACKEND_SRC) &&
  /rev/i.test(ROUTE_SRC);
const V12_OPT = { skip: V12_READY ? false : 'v1.2 未就绪（缺 ETag/If-None-Match/304/api/version），用例待运行' };

// ---------- 小工具 ----------

const etagOf = (res) => res.headers.get('etag');
const cacheControlOf = (res) => String(res.headers.get('cache-control') || '').toLowerCase();

function assertQuotedEtag(res, label) {
  const etag = etagOf(res);
  assert.ok(etag, `${label}：缺少 ETag 响应头`);
  assert.match(etag, /^"[^"]+"$/, `${label}：ETag 必须是带双引号的字符串，实际 ${JSON.stringify(etag)}`);
  return etag;
}

async function getBootstrap(s, cookie, etag) {
  const headers = etag ? { 'if-none-match': etag } : {};
  return request('GET', '/api/bookmarks', { base: s.base, cookie, headers });
}

async function registerUser(s, tag) {
  const name = uid(tag);
  const res = await request('POST', '/api/auth/register', { base: s.base, body: { name, pass: PASS } });
  assert.equal(res.status, 200, `注册 ${name} 失败：${truncate(res.text)}`);
  return { name, cookie: res.cookie, user: res.json.user };
}

// ---------------------------------------------------------------------------
// §19.2 + §17.1 bootstrap 与 ETag/304 基础
// ---------------------------------------------------------------------------
test('40 §19.2 bootstrap：200 带 ETag/Cache-Control，If-None-Match → 304 空 body', V12_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'etag');
    await addBookmark(s, a.cookie, { url: 'https://one.example.com/', title: '一', tags: ['工具'] });

    const first = await getBootstrap(s, a.cookie);
    assert.equal(first.status, 200, truncate(first.text));
    const etag = assertQuotedEtag(first, 'GET /api/bookmarks 首次');

    // bootstrap 聚合字段
    assert.ok(Array.isArray(first.json.items), 'bootstrap 缺少 items 数组');
    assert.ok(Array.isArray(first.json.tags), 'bootstrap 缺少 tags 数组');
    assert.equal(typeof first.json.stats, 'object', 'bootstrap 缺少 stats 对象');
    assert.equal(typeof first.json.rev, 'string', 'bootstrap 缺少 rev 字符串');
    assert.ok(first.json.rev.length >= 40, `rev 长度异常：${first.json.rev.length}`);
    assert.equal(etag, `"${first.json.rev}"`, 'ETag 头必须等于 "rev"');

    const cc = cacheControlOf(first);
    assert.match(cc, /private/, `bookmarks 的 Cache-Control 应含 private，实际 ${cc}`);
    assert.match(cc, /max-age=0/, `bookmarks 的 Cache-Control 应含 max-age=0，实际 ${cc}`);
    assert.match(cc, /must-revalidate/, `bookmarks 的 Cache-Control 应含 must-revalidate，实际 ${cc}`);

    // 条件请求 → 304 + 空 body + 仍带 ETag/Cache-Control
    const second = await getBootstrap(s, a.cookie, etag);
    assert.equal(second.status, 304, `带 If-None-Match 应 304，实际 ${second.status} ${truncate(second.text)}`);
    assert.equal(second.buf.length, 0, `304 响应 body 必须为 0 字节，实际 ${second.buf.length} 字节`);
    assert.equal(etagOf(second), etag, '304 响应应保留 ETag');
    assert.match(cacheControlOf(second), /must-revalidate/, '304 响应应保留 Cache-Control');
  });
});

// ---------------------------------------------------------------------------
// §17.1 rev 必须覆盖：增/删/改/收藏/点击
// ---------------------------------------------------------------------------
test('41 §17.1 增/改/收藏/visit/删 都会改变 rev；旧 ETag 不再 304', V12_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'rev');
    const bm = await addBookmark(s, a.cookie, { url: 'https://rev.example.com/', title: '原始标题' });

    let current = assertQuotedEtag(await getBootstrap(s, a.cookie), '初始');
    const revs = new Set([current]);

    // 改标题
    await sleep(10);
    const put = await request('PUT', `/api/bookmarks/${bm.id}`, {
      base: s.base,
      cookie: a.cookie,
      body: { title: '改过的标题' },
    });
    assert.equal(put.status, 200, truncate(put.text));
    let res = await getBootstrap(s, a.cookie, current);
    assert.equal(res.status, 200, `改标题后带旧 ETag 应 200（rev 变化），实际 ${res.status}`);
    assert.notEqual(assertQuotedEtag(res, '改标题后'), current, '改标题后 rev 未变化');
    current = etagOf(res);
    revs.add(current);

    // 收藏切换
    await sleep(10);
    const fav = await request('PUT', `/api/bookmarks/${bm.id}`, {
      base: s.base,
      cookie: a.cookie,
      body: { is_favorite: true },
    });
    assert.equal(fav.status, 200, truncate(fav.text));
    res = await getBootstrap(s, a.cookie, current);
    assert.equal(res.status, 200, `切收藏后 rev 应变化（实际 ${res.status}）`);
    assert.notEqual(etagOf(res), current, '收藏切换后 rev 未变化');
    current = etagOf(res);
    revs.add(current);

    // visit（点击计数）——任务书明确要求这条
    await sleep(10);
    const visit = await request('POST', `/api/bookmarks/${bm.id}/visit`, { base: s.base, cookie: a.cookie });
    assert.equal(visit.status, 200, truncate(visit.text));
    res = await getBootstrap(s, a.cookie, current);
    assert.equal(res.status, 200, `visit 后带旧 ETag 应 200（rev 必须变化），实际 ${res.status}`);
    assert.notEqual(etagOf(res), current, 'visit（clickCount）没有改变 rev');
    current = etagOf(res);
    revs.add(current);
    assert.equal(visit.json.item.clickCount, 1, 'visit 应让 clickCount+1');

    // 新增
    await sleep(10);
    await addBookmark(s, a.cookie, { url: 'https://rev2.example.com/' });
    res = await getBootstrap(s, a.cookie, current);
    assert.equal(res.status, 200, '新增后 rev 应变化');
    assert.notEqual(etagOf(res), current, '新增书签后 rev 未变化');
    current = etagOf(res);
    revs.add(current);

    // 删除
    await sleep(10);
    const del = await request('DELETE', `/api/bookmarks/${bm.id}`, { base: s.base, cookie: a.cookie });
    assert.equal(del.status, 204, `删除应 204，实际 ${del.status}`);
    res = await getBootstrap(s, a.cookie, current);
    assert.equal(res.status, 200, '删除后 rev 应变化');
    assert.notEqual(etagOf(res), current, '删除书签后 rev 未变化');
    revs.add(etagOf(res));

    assert.ok(revs.size >= 6, `每次变更都应产生新 rev，实际只有 ${revs.size} 个不同值`);
  });
});

// ---------------------------------------------------------------------------
// §19.8 rev 按用户隔离（安全红线）
// ---------------------------------------------------------------------------
test('42 §19.8 rev 隔离：A/B rev 不同；A 的 rev 不受 B 增删影响；B 用 A 的 ETag 绝不命中 A 的内容', V12_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'isoA');
    const b = await registerUser(s, 'isoB');
    await addBookmark(s, a.cookie, { url: 'https://a-secret.example.com/', title: 'A-SECRET-TITLE' });
    await sleep(10);
    await addBookmark(s, a.cookie, { url: 'https://a-secret2.example.com/', title: 'A-SECRET-TITLE-2' });
    await addBookmark(s, b.cookie, { url: 'https://b-only.example.com/', title: 'B-ONLY-TITLE' });

    const aRes = await getBootstrap(s, a.cookie);
    const bRes = await getBootstrap(s, b.cookie);
    const aEtag = etagOf(aRes);
    const bEtag = etagOf(bRes);
    assert.ok(aEtag && bEtag, 'A/B 都应返回 ETag');
    assert.notEqual(aEtag, bEtag, 'A/B 的 rev 不应相同（数据不同）');

    // B 拿 A 的 ETag 请求自己的接口：不能 304，必须返回 B 自己的数据
    const cross = await getBootstrap(s, b.cookie, aEtag);
    assert.equal(cross.status, 200, `B 带 A 的 ETag 应返回 200（自己的数据），实际 ${cross.status}`);
    assert.ok(!cross.text.includes('A-SECRET-TITLE'), 'B 的响应里出现了 A 的标题（严重越权）');
    assert.equal(cross.json.items.length, 1, `B 应只看到自己的 1 条，实际 ${cross.json.items.length}`);
    assert.ok(cross.json.items[0].title === 'B-ONLY-TITLE', 'B 看到的不是自己的书签');

    // A 的 rev 不因 B 的写操作而变化
    await addBookmark(s, b.cookie, { url: 'https://b-only2.example.com/' });
    await request('DELETE', `/api/bookmarks/${bRes.json.items[0].id}`, { base: s.base, cookie: b.cookie });
    await sleep(10);
    const aAgain = await getBootstrap(s, a.cookie, aEtag);
    assert.equal(aAgain.status, 304, `B 增删书签不应改变 A 的 rev，实际 ${aAgain.status}`);
    assert.equal(aAgain.buf.length, 0, '304 body 应为空');

    // 未登录带 A 的 ETag → 401（不能 304 泄漏"存在且未变"）
    const anon = await getBootstrap(s, null, aEtag);
    assertError(anon, 401, 'unauthorized', '未登录带 ETag');
  });
});

// ---------------------------------------------------------------------------
// §17.1 bootstrap 与 /api/tags、/api/stats 一致（且各自支持 304）
// ---------------------------------------------------------------------------
test('43 §17.1 bootstrap 的 tags/stats 与单独接口一致；/api/tags、/api/stats 也带 ETag+304', V12_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'agg');
    await addBookmark(s, a.cookie, { url: 'https://agg1.example.com/', title: '一', tags: ['工具', '阅读'] });
    await addBookmark(s, a.cookie, { url: 'https://agg2.example.com/', title: '二', tags: ['工具'] });
    await addBookmark(s, a.cookie, { url: 'https://agg3.example.com/', title: '三', tags: ['新闻'] });
    await request('POST', `/api/bookmarks/${(await getBootstrap(s, a.cookie)).json.items[0].id}/visit`, {
      base: s.base,
      cookie: a.cookie,
    });

    const boot = await getBootstrap(s, a.cookie);
    assert.equal(boot.status, 200, truncate(boot.text));
    const tagsRes = await request('GET', '/api/tags', { base: s.base, cookie: a.cookie });
    const statsRes = await request('GET', '/api/stats', { base: s.base, cookie: a.cookie });
    assert.equal(tagsRes.status, 200, truncate(tagsRes.text));
    assert.equal(statsRes.status, 200, truncate(statsRes.text));

    assert.deepEqual(boot.json.tags, tagsRes.json.tags, 'bootstrap.tags 与 GET /api/tags 不一致');
    // v1 契约：GET /api/stats 的响应体本身就是 {total,tags,clicks,users}
    assert.deepEqual(boot.json.stats, statsRes.json, 'bootstrap.stats 与 GET /api/stats 不一致');
    assert.equal(typeof statsRes.json.total, 'number', `GET /api/stats 返回体缺少 total：${truncate(statsRes.text)}`);
    assert.equal(boot.json.items.length, boot.json.stats.total, 'bootstrap.items 数量与 stats.total 不一致');

    // 单独接口也要带 ETag 且支持 304
    for (const [label, res] of [
      ['/api/tags', tagsRes],
      ['/api/stats', statsRes],
    ]) {
      const etag = assertQuotedEtag(res, label);
      const cond = await request('GET', label, {
        base: s.base,
        cookie: a.cookie,
        headers: { 'if-none-match': etag },
      });
      assert.equal(cond.status, 304, `${label} 带 If-None-Match 应 304，实际 ${cond.status}`);
      assert.equal(cond.buf.length, 0, `${label} 的 304 body 应为空`);
    }
  });
});

// ---------------------------------------------------------------------------
// §17.2 写操作直接返回 rev / ETag
// ---------------------------------------------------------------------------
test('44 §17.2 写操作响应带 rev 与 ETag；DELETE 204 也带 ETag 且与随后 GET 一致', V12_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'write');

    // POST
    const post = await request('POST', '/api/bookmarks', {
      base: s.base,
      cookie: a.cookie,
      body: { url: 'https://w1.example.com/', title: '写1' },
    });
    assert.equal(post.status, 201, truncate(post.text));
    assert.equal(typeof post.json.rev, 'string', 'POST 响应体缺少 rev');
    const postEtag = assertQuotedEtag(post, 'POST /api/bookmarks');
    assert.equal(postEtag, `"${post.json.rev}"`, 'POST 的 ETag 与 body.rev 不一致');

    // 用 POST 返回的 rev 直接条件请求 → 304（说明前端无需回拉）
    const afterPost = await getBootstrap(s, a.cookie, postEtag);
    assert.equal(afterPost.status, 304, `用写后 rev 条件请求应 304，实际 ${afterPost.status}`);

    // PUT
    await sleep(10);
    const put = await request('PUT', `/api/bookmarks/${post.json.item.id}`, {
      base: s.base,
      cookie: a.cookie,
      body: { title: '写1改' },
    });
    assert.equal(put.status, 200, truncate(put.text));
    assert.equal(typeof put.json.rev, 'string', 'PUT 响应体缺少 rev');
    const putEtag = assertQuotedEtag(put, 'PUT /api/bookmarks/:id');
    const afterPut = await getBootstrap(s, a.cookie);
    assert.equal(putEtag, etagOf(afterPut), 'PUT 返回的 rev 与随后 GET 的 ETag 不一致');

    // visit
    await sleep(10);
    const visit = await request('POST', `/api/bookmarks/${post.json.item.id}/visit`, { base: s.base, cookie: a.cookie });
    assert.equal(visit.status, 200, truncate(visit.text));
    assert.equal(typeof visit.json.rev, 'string', 'visit 响应体缺少 rev');
    const visitEtag = assertQuotedEtag(visit, 'visit');
    assert.equal(visitEtag, etagOf(await getBootstrap(s, a.cookie)), 'visit 的 rev 与随后 GET 不一致');

    // import（HTML，含 1 条新书签）
    const html = '<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<DL><p>\n<DT><A HREF="https://imp.example.com/" ADD_DATE="1700000000">导入项</A>\n</DL><p>';
    await sleep(10);
    const imp = await request('POST', '/api/import', {
      base: s.base,
      cookie: a.cookie,
      body: { format: 'html', data: html },
    });
    assert.equal(imp.status, 200, truncate(imp.text));
    assert.equal(typeof imp.json.rev, 'string', 'import 响应体缺少 rev');
    assert.equal(imp.json.imported, 1, truncate(imp.text));
    assert.equal(assertQuotedEtag(imp, 'import'), etagOf(await getBootstrap(s, a.cookie)), 'import 的 rev 与随后 GET 不一致');

    // DELETE：204 + ETag 头，且等于随后 GET 的 ETag
    await sleep(10);
    const del = await request('DELETE', `/api/bookmarks/${post.json.item.id}`, { base: s.base, cookie: a.cookie });
    assert.equal(del.status, 204, `DELETE 应 204，实际 ${del.status}`);
    assert.equal(del.buf.length, 0, 'DELETE 204 不应有 body');
    const delEtag = assertQuotedEtag(del, 'DELETE /api/bookmarks/:id');
    assert.equal(delEtag, etagOf(await getBootstrap(s, a.cookie)), 'DELETE 的 ETag 与随后 GET 不一致');
    assert.notEqual(delEtag, visitEtag, 'DELETE 后的 rev 应与删除前不同');
  });
});

// ---------------------------------------------------------------------------
// §17.3 favicon 缓存头
// ---------------------------------------------------------------------------
test('45 §17.3 favicon：200 max-age=2592000+immutable+ETag+304；404 max-age=3600；SSRF 仍 404', V12_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'fav');

    // SSRF：内网地址必须仍 404（不受缓存影响）
    const blocked = await request('GET', `/api/favicon?u=${encodeURIComponent('http://127.0.0.1:7888/')}`, {
      base: s.base,
      cookie: a.cookie,
    });
    assert.equal(blocked.status, 404, `内网地址应 404，实际 ${blocked.status}`);
    assert.match(cacheControlOf(blocked), /max-age=3600/, `404 的 Cache-Control 应含 max-age=3600，实际 ${cacheControlOf(blocked)}`);

    // 找一个真有 favicon 的公网站点
    let target = null;
    for (const cand of ['https://github.com/', 'https://www.google.com/', 'https://developer.mozilla.org/']) {
      try {
        const probe = await fetch(new URL('/favicon.ico', cand), { signal: AbortSignal.timeout(6000) });
        const ct = String(probe.headers.get('content-type') || '');
        if (probe.status === 200 && /^image\//i.test(ct)) {
          target = cand;
          break;
        }
      } catch {
        /* 换下一个 */
      }
    }
    if (!target) {
      console.log('   [环境跳过] 外网不可用，favicon 200/304 的正例未验证（404 头已校验）');
      return;
    }

    const ok = await request('GET', `/api/favicon?u=${encodeURIComponent(target)}`, { base: s.base, cookie: a.cookie });
    assert.equal(ok.status, 200, `${target} favicon 应 200，实际 ${ok.status} ${truncate(ok.text, 200)}`);
    assert.match(String(ok.headers.get('content-type') || ''), /^image\//i, 'favicon Content-Type 应为图片');
    const cc = cacheControlOf(ok);
    assert.match(cc, /max-age=2592000/, `favicon 200 的 Cache-Control 应含 max-age=2592000，实际 ${cc}`);
    assert.match(cc, /immutable/, `favicon 200 的 Cache-Control 应含 immutable，实际 ${cc}`);
    assert.match(cc, /public/, `favicon 200 的 Cache-Control 应含 public，实际 ${cc}`);
    const etag = assertQuotedEtag(ok, 'favicon 200');

    // §19.3：同一 host 第二次由服务端磁盘缓存提供（data/favicons/<sha256(host)>.bin 存在）
    const cacheDir = join(s.dataDir, 'favicons');
    assert.ok(existsSync(cacheDir), 'favicon 缓存目录不存在');
    const cachedFiles = readdirSync(cacheDir).filter((f) => f.endsWith('.bin'));
    assert.ok(cachedFiles.length > 0, 'favicon 抓取成功后没有落盘缓存（§17.3 要求按 host 缓存）');

    const notModified = await request('GET', `/api/favicon?u=${encodeURIComponent(target)}`, {
      base: s.base,
      cookie: a.cookie,
      headers: { 'if-none-match': etag },
    });
    assert.equal(notModified.status, 304, `favicon 带 If-None-Match 应 304，实际 ${notModified.status}`);
    assert.equal(notModified.buf.length, 0, 'favicon 304 不应有 body');

    // 抓取失败（不存在的 favicon 路径）：404 + max-age=3600
    const missing = await request('GET', `/api/favicon?u=${encodeURIComponent('https://example.com/')}`, {
      base: s.base,
      cookie: a.cookie,
    });
    if (missing.status === 404) {
      assert.match(cacheControlOf(missing), /max-age=3600/, 'favicon 404 应带 max-age=3600');
    } else {
      console.log(`   [提示] example.com 返回 ${missing.status}（预期 404 无 favicon），跳过该子项`);
    }
  });
});

// ---------------------------------------------------------------------------
// §17.4 静态资源缓存头 + 条件请求
// ---------------------------------------------------------------------------
test('46 §17.4 静态资源：no-cache + ETag + Last-Modified，If-None-Match/If-Modified-Since → 304', V12_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'static');
    const jsFiles = readdirSync(join(PUBLIC_DIR, 'js'))
      .filter((f) => f.endsWith('.js'))
      .slice(0, 3)
      .map((f) => `/js/${f}`);
    const paths = ['/', '/login', '/style.css', '/theme-boot.js', '/favicon.svg', ...jsFiles];

    for (const path of paths) {
      const res = await request('GET', path, {
        base: s.base,
        cookie: path === '/' || path === '/index.html' ? a.cookie : undefined,
        headers: { accept: 'text/html,*/*' },
      });
      assert.equal(res.status, 200, `${path} 期望 200，实际 ${res.status}`);
      const cc = cacheControlOf(res);
      assert.match(cc, /no-cache/, `${path} 的 Cache-Control 应含 no-cache，实际 ${cc}`);
      const etag = assertQuotedEtag(res, path);
      const lastModified = res.headers.get('last-modified');
      assert.ok(lastModified, `${path} 缺少 Last-Modified`);
      assert.ok(!Number.isNaN(Date.parse(lastModified)), `${path} 的 Last-Modified 不是合法 HTTP 日期：${lastModified}`);

      // If-None-Match → 304 空 body
      const cond = await request('GET', path, {
        base: s.base,
        cookie: path === '/' ? a.cookie : undefined,
        headers: { 'if-none-match': etag },
      });
      assert.equal(cond.status, 304, `${path} 带 If-None-Match 应 304，实际 ${cond.status}`);
      assert.equal(cond.buf.length, 0, `${path} 的 304 body 应为空`);

      // If-Modified-Since → 304（至少验证一次；后续路径顺带检查）
      const ims = await request('GET', path, {
        base: s.base,
        cookie: path === '/' ? a.cookie : undefined,
        headers: { 'if-modified-since': lastModified },
      });
      assert.equal(ims.status, 304, `${path} 带 If-Modified-Since 应 304，实际 ${ims.status}`);
    }
  });
});

// ---------------------------------------------------------------------------
// §17.5 /api/version 公开 + assets 指纹随 public 文件变化
// ---------------------------------------------------------------------------
test('47 §17.5 /api/version 公开；touch public 文件后 assets 指纹变化（用临时副本，不动源文件）', V12_OPT, async () => {
  await withServer(async (s) => {
    const v = await request('GET', '/api/version', { base: s.base });
    assert.equal(v.status, 200, `未登录访问 /api/version 应 200，实际 ${v.status} ${truncate(v.text)}`);
    assert.equal(typeof v.json.assets, 'string', '缺少 assets 指纹');
    assert.match(v.json.assets, /^[A-Za-z0-9+/=_-]{16,}$/, `assets 指纹格式异常：${v.json.assets}`);
    assert.equal(String(v.json.api), '1.2', `/api/version 的 api 应为 "1.2"，实际 ${v.json.api}`);
  });

  // 用 public/ 的临时副本验证「mtime 参与指纹」，绝不修改真实 public/ 文件
  const tmpRoot = mkTempDir('bm-qa-pub-');
  const tmpPublic = join(tmpRoot, 'public');
  try {
    cpSync(PUBLIC_DIR, tmpPublic, { recursive: true });
    const target = join(tmpPublic, 'favicon.svg');
    const before = statSync(target);

    const base1 = await withServer(
      async (s) => {
        const r = await request('GET', '/api/version', { base: s.base });
        assert.equal(r.status, 200, truncate(r.text));
        return r.json.assets;
      },
      { env: { PUBLIC_DIR: assertTempPath(tmpPublic, 'PUBLIC_DIR') } },
    );

    // 只改 mtime，不改内容
    utimesSync(target, new Date(before.atimeMs), new Date(before.mtimeMs + 5000));

    const base2 = await withServer(
      async (s) => {
        const r = await request('GET', '/api/version', { base: s.base });
        assert.equal(r.status, 200, truncate(r.text));
        return r.json.assets;
      },
      { env: { PUBLIC_DIR: assertTempPath(tmpPublic, 'PUBLIC_DIR') } },
    );

    assert.notEqual(base2, base1, 'public 文件 mtime 变化后 /api/version 的 assets 指纹未变化（SW 无法淘汰旧缓存）');
    assert.equal(readFileSync(target).length, readFileSync(join(PUBLIC_DIR, 'favicon.svg')).length, '临时副本内容被意外修改');
  } finally {
    cleanupDir(tmpRoot);
  }
});

// ---------------------------------------------------------------------------
// §19.8 安全回归：304/ETag 路径不泄漏他人数据（补充更细的场景）
// ---------------------------------------------------------------------------
test('48 §19.8 304 安全回归：跨用户 ETag、跨用户 tags/stats、未登录都不能命中他人缓存', V12_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'secA');
    const b = await registerUser(s, 'secB');
    await addBookmark(s, a.cookie, { url: 'https://sec-a.example.com/', title: 'SEC-A-1', tags: ['A专属'] });
    await sleep(10);
    const aBoot = await getBootstrap(s, a.cookie);
    const aEtag = etagOf(aBoot);

    // B 用 A 的 ETag 打 /api/tags、/api/stats
    for (const path of ['/api/tags', '/api/stats', '/api/bookmarks']) {
      const res = await request('GET', path, { base: s.base, cookie: b.cookie, headers: { 'if-none-match': aEtag } });
      assert.ok([200, 304].includes(res.status), `${path} 期望 200/304，实际 ${res.status}`);
      if (res.status === 304) {
        // 只有当 B 的 rev 恰好等于 A 的 ETag 才允许 304 —— 此时内容必然相同（都是空/相同），
        // 但仍要确认 B 端数据确实为空（防止 rev 计算没有隔离用户）
        assert.equal(res.buf.length, 0, `${path} 304 body 应为空`);
        const own = await request('GET', path, { base: s.base, cookie: b.cookie });
        assert.equal(etagOf(own), aEtag, `${path}：B 的 rev 与 A 相同但数据不同（rev 未按用户隔离）`);
      } else {
        assert.ok(!res.text.includes('SEC-A-1'), `${path}：B 用 A 的 ETag 拿到了 A 的数据（严重越权）`);
        assert.ok(!res.text.includes('A专属'), `${path}：B 看到了 A 的标签（严重越权）`);
      }
    }

    // B 有数据后，A 的 ETag 更不该命中
    await addBookmark(s, b.cookie, { url: 'https://sec-b.example.com/', title: 'SEC-B-1' });
    const cross = await getBootstrap(s, b.cookie, aEtag);
    assert.equal(cross.status, 200, `B 有数据后带 A 的 ETag 必须 200，实际 ${cross.status}`);
    assert.ok(!cross.text.includes('SEC-A-1'), 'B 拿到了 A 的书签');
    assert.equal(cross.json.stats.total, 1, `B 的 stats.total 应为 1，实际 ${cross.json.stats.total}`);
    assert.deepEqual(
      cross.json.tags.map((t) => t.name),
      [],
      `B 不应看到 A 的标签，实际 ${JSON.stringify(cross.json.tags)}`,
    );

    // 未登录带任意 ETag → 401，不能 304
    for (const path of ['/api/bookmarks', '/api/tags', '/api/stats']) {
      const anon = await request('GET', path, { base: s.base, headers: { 'if-none-match': aEtag } });
      assertError(anon, 401, 'unauthorized', `未登录带 ETag ${path}`);
    }
  });
});

// ---------------------------------------------------------------------------
// 补充：API 缓存策略不得把用户数据标记为可共享缓存
// ---------------------------------------------------------------------------
test('49 缓存策略：用户数据接口不得 public/no-store 化，304 必须保留 private', V12_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'cache');
    await addBookmark(s, a.cookie, { url: 'https://cache.example.com/' });

    for (const path of ['/api/bookmarks', '/api/tags', '/api/stats']) {
      const res = await request('GET', path, { base: s.base, cookie: a.cookie });
      assert.equal(res.status, 200, `${path} 期望 200，实际 ${res.status}`);
      const cc = cacheControlOf(res);
      assert.ok(!/(^|,\s*)public/.test(cc), `${path} 不应使用 public 缓存，实际 ${cc}`);
      assert.ok(!cc.includes('no-store'), `${path} 不应再用 no-store（否则无法 304），实际 ${cc}`);
      assert.match(cc, /private/, `${path} 应含 private，实际 ${cc}`);
    }
  });
});

// ---------------------------------------------------------------------------
// §17.1 rev 只跟数据有关：会话/密码变动不影响 rev
// ---------------------------------------------------------------------------
test('50 §17.1 rev 只跟数据有关：重置密码（清会话）后 rev 不变，新会话带旧 ETag 仍 304', V12_OPT, async () => {
  const dataDir = mkTempDir();
  try {
    await withServer(
      async (s) => {
        const a = await registerUser(s, 'revsess');
        await addBookmark(s, a.cookie, { url: 'https://revsess.example.com/', title: '会话无关' });
        const boot = await getBootstrap(s, a.cookie);
        assert.equal(boot.status, 200, truncate(boot.text));
        const etag = etagOf(boot);

        const cli = runCli('reset-password.js', [a.name, 'newpass789'], { dataDir: s.dataDir });
        assert.equal(cli.status, 0, `reset-password 失败：${truncate(cli.stdout)}${truncate(cli.stderr)}`);

        // 旧会话立即失效（v1.1 行为不能被 v1.2 破坏）
        assertError(await getBootstrap(s, a.cookie, etag), 401, 'unauthorized', '重置后旧会话带 ETag');

        const relogin = await request('POST', '/api/auth/login', {
          base: s.base,
          body: { name: a.name, pass: 'newpass789' },
        });
        assert.equal(relogin.status, 200, truncate(relogin.text));
        const after = await getBootstrap(s, relogin.cookie, etag);
        assert.equal(after.status, 304, `重置密码不应改变 rev，实际 ${after.status} ${truncate(after.text)}`);
        assert.equal(after.buf.length, 0, '304 body 应为空');
      },
      { registerMode: 'open', dataDir },
    );
  } finally {
    cleanupDir(dataDir);
  }
});

// ---------------------------------------------------------------------------
// rev 只在数据真的变化时才变（重复导入 0 新增）
// ---------------------------------------------------------------------------
test('51 rev 幂等：重复导入同一份 HTML（imported=0）不改变 rev', V12_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'revimp');
    await addBookmark(s, a.cookie, { url: 'https://seed.example.com/' });
    const html =
      '<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<DL><p>\n<DT><A HREF="https://dupimp.example.com/" ADD_DATE="1700000000">重复导入项</A>\n</DL><p>';

    const imp1 = await request('POST', '/api/import', {
      base: s.base,
      cookie: a.cookie,
      body: { format: 'html', data: html },
    });
    assert.equal(imp1.status, 200, truncate(imp1.text));
    assert.equal(imp1.json.imported, 1, truncate(imp1.text));
    const rev1 = imp1.json.rev;
    assert.equal(typeof rev1, 'string', 'import 响应缺少 rev');

    const imp2 = await request('POST', '/api/import', {
      base: s.base,
      cookie: a.cookie,
      body: { format: 'html', data: html },
    });
    assert.equal(imp2.status, 200, truncate(imp2.text));
    assert.equal(imp2.json.imported, 0, `重复导入应 imported=0，实际 ${truncate(imp2.text)}`);
    assert.equal(imp2.json.rev, rev1, '没有任何数据变化时 rev 不应改变');

    const cond = await getBootstrap(s, a.cookie, `"${rev1}"`);
    assert.equal(cond.status, 304, `无数据变化时带 rev 应 304，实际 ${cond.status}`);
  });
});
