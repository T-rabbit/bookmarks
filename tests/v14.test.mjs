// v1.4 验收测试：拖拽排序（服务端部分）— reorder 接口、新建/导入顺序、旧库迁移、导出顺序、隔离
// 运行：cd /root/bookmarks && node --test tests/
// 纪律：QA 端口分段、DATA_DIR/CONFIG_FILE 必须在 /tmp（harness 护栏）、绝不碰 8090 与 /root/bookmarks/data。
// 浏览器侧（鼠标/触屏拖拽、长按、自动滚动、Alt+↑↓）由 frontend-ui 在 Chromium 实测，不在本文件范围。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ROOT,
  request,
  withServer,
  startServer,
  assertError,
  truncate,
  mkTempDir,
  cleanupDir,
  readDbRows,
  sleep,
} from './lib/harness.mjs';
import { LEGACY_V13_TEMPLATE_PATH, ensureV13Template } from './lib/legacy-db.mjs';

const PASS = 'password123';

function uid(tag) {
  return `${tag}${Math.floor(Math.random() * 1e6)}`.slice(0, 20);
}

const BACKEND_FILES = ['server.js'].concat(
  readdirSync(join(ROOT, 'src'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => join('src', f)),
);
const BACKEND_SRC = BACKEND_FILES.map((f) => (existsSync(join(ROOT, f)) ? readFileSync(join(ROOT, f), 'utf8') : '')).join('\n');
const ROUTE_SRC = ['server.js', 'src/api.js']
  .map((f) => (existsSync(join(ROOT, f)) ? readFileSync(join(ROOT, f), 'utf8').replace(/\\\//g, '/') : ''))
  .join('\n');
const V14_READY = /sort_order/.test(BACKEND_SRC) && ROUTE_SRC.includes('/api/bookmarks/reorder') && /invalid_order/.test(BACKEND_SRC);
const V14_OPT = { skip: V14_READY ? false : 'v1.4 未就绪（缺 sort_order / /api/bookmarks/reorder / invalid_order），用例待运行' };

// ---------- 小工具 ----------

async function registerUser(s, tag) {
  const name = uid(tag);
  const res = await request('POST', '/api/auth/register', { base: s.base, body: { name, pass: PASS } });
  assert.equal(res.status, 200, `注册 ${name} 失败：${truncate(res.text)}`);
  return { name, cookie: res.cookie, user: res.json.user };
}

async function addBm(s, cookie, data) {
  const res = await request('POST', '/api/bookmarks', { base: s.base, cookie, body: data });
  assert.equal(res.status, 201, `新增书签失败：${res.status} ${truncate(res.text)}`);
  return res.json.item;
}

async function getBoot(s, cookie, etag) {
  return request('GET', '/api/bookmarks', { base: s.base, cookie, headers: etag ? { 'if-none-match': etag } : {} });
}

async function reorder(s, cookie, order) {
  return request('PUT', '/api/bookmarks/reorder', { base: s.base, cookie, body: { order } });
}

const ids = (boot) => boot.json.items.map((i) => i.id);
const etagOf = (res) => res.headers.get('etag');
const orderOf = (boot, id) => boot.json.items.find((i) => i.id === id)?.sortOrder;

/** 解析导出的 Netscape HTML：返回 [{url, group}]，group 取所在最内层 <H3> 文件夹名（根层为 ''） */
function parseExportTree(html) {
  const items = [];
  // 仅处理扁平导出：<DT><H3>name</H3><DL>…</DL> 与根层 <DT><A>
  const stack = [];
  let pendingName = '';
  const tokenRe = /<DL\b[^>]*>|<\/DL\s*>|<H3\b[^>]*>([\s\S]*?)<\/H3\s*>|<A\b([^>]*)>/gi;
  let m;
  while ((m = tokenRe.exec(html)) !== null) {
    const tok = m[0];
    if (/^<DL/i.test(tok)) {
      stack.push(pendingName);
      pendingName = '';
      continue;
    }
    if (/^<\/DL/i.test(tok)) {
      stack.pop();
      continue;
    }
    if (/^<H3/i.test(tok)) {
      pendingName = m[1].replace(/<[^>]*>/g, '').trim();
      continue;
    }
    if (/^<A/i.test(tok)) {
      const href = /HREF\s*=\s*"([^"]*)"/i.exec(m[2])?.[1];
      if (!href) continue;
      items.push({ url: href, group: stack.length ? stack[stack.length - 1] : '' });
    }
  }
  return items;
}

// ---------------------------------------------------------------------------
// §29.1 reorder 基础：下标即 sort_order、updated 正确、rev 变化
// ---------------------------------------------------------------------------
test('70 §29.1 reorder：sortOrder 与数组下标一致、updated 正确、旧 ETag → 200（rev 变化）', V14_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'reorder');
    const b1 = await addBm(s, a.cookie, { url: 'https://ord1.example.com/', title: 'O1' });
    const b2 = await addBm(s, a.cookie, { url: 'https://ord2.example.com/', title: 'O2' });
    const b3 = await addBm(s, a.cookie, { url: 'https://ord3.example.com/', title: 'O3' });

    const before = await getBoot(s, a.cookie);
    assert.equal(before.status, 200, truncate(before.text));
    for (const item of before.json.items) {
      assert.equal(typeof item.sortOrder, 'number', `Bookmark 输出缺少 sortOrder 字段：${JSON.stringify(item)}`);
    }
    const etagBefore = etagOf(before);

    const order = [b2.id, b1.id, b3.id];
    const res = await reorder(s, a.cookie, order);
    assert.equal(res.status, 200, `reorder 应 200，实际 ${res.status} ${truncate(res.text)}`);
    assert.equal(res.json.updated, 3, `updated 应为 3，实际 ${res.json.updated}`);
    assert.equal(typeof res.json.rev, 'string', 'reorder 响应缺少 rev');
    assert.equal(etagOf(res), `"${res.json.rev}"`, 'reorder 的 ETag 与 body.rev 不一致');

    const after = await getBoot(s, a.cookie);
    assert.deepEqual(ids(after), order, `重排后顺序不符：${JSON.stringify(ids(after))} 期望 ${JSON.stringify(order)}`);
    assert.deepEqual(
      after.json.items.map((i) => i.sortOrder),
      [0, 1, 2],
      `sortOrder 应等于数组下标，实际 ${JSON.stringify(after.json.items.map((i) => i.sortOrder))}`,
    );
    assert.notEqual(etagOf(after), etagBefore, '重排后 rev 未变化');
    assert.equal(etagOf(after), etagOf(res), 'reorder 返回的 rev 与随后 GET 的 ETag 不一致');

    // 旧 ETag → 200；最新 ETag → 304
    const stale = await getBoot(s, a.cookie, etagBefore);
    assert.equal(stale.status, 200, '重排后旧 ETag 应返回 200');
    const fresh = await getBoot(s, a.cookie, etagOf(after));
    assert.equal(fresh.status, 304, `用最新 ETag 应 304，实际 ${fresh.status}`);
    assert.equal(fresh.buf.length, 0, '304 body 应为空');
  });
});

// ---------------------------------------------------------------------------
// §29.1 校验 + 越权 id 静默忽略 + 隔离
// ---------------------------------------------------------------------------
test('71 §29.1 reorder 校验与忽略：失败一律 400 invalid_order；别人的 id/不存在 id 静默忽略且他人数据不变', V14_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'valA');
    const b = await registerUser(s, 'valB');
    const a1 = await addBm(s, a.cookie, { url: 'https://va1.example.com/' });
    const a2 = await addBm(s, a.cookie, { url: 'https://va2.example.com/' });
    const b1 = await addBm(s, b.cookie, { url: 'https://vb1.example.com/' });
    const b2 = await addBm(s, b.cookie, { url: 'https://vb2.example.com/' });

    // 未登录 → 401
    assertError(
      await request('PUT', '/api/bookmarks/reorder', { base: s.base, body: { order: [a1.id] } }),
      401,
      'unauthorized',
      '未登录 reorder',
    );

    // 非法 order → 400 invalid_order（不是 500）
    const bad = [
      ['缺少 order', {}],
      ['order 是字符串', { order: '12,13' }],
      ['order 是对象', { order: { 0: 1 } }],
      ['order 是 null', { order: null }],
      ['order 是数字', { order: 12 }],
      ['元素是字符串', { order: [a1.id, '2'] }],
      ['元素是负数', { order: [a1.id, -1] }],
      ['元素是 0（非正整数）', { order: [a1.id, 0] }],
      ['元素是小数', { order: [a1.id, 1.5] }],
      ['元素是 null', { order: [a1.id, null] }],
      ['长度 2001', { order: Array.from({ length: 2001 }, () => a1.id) }],
    ];
    for (const [label, body] of bad) {
      const r = await request('PUT', '/api/bookmarks/reorder', { base: s.base, cookie: a.cookie, body });
      assertError(r, 400, 'invalid_order', label);
      assert.ok(r.status < 500, `${label} 出现 5xx`);
    }

    // 边界：长度恰好 2000（全是自己的 id，允许重复）→ 200
    const okBoundary = await reorder(s, a.cookie, Array.from({ length: 2000 }, () => a2.id));
    assert.equal(okBoundary.status, 200, `长度 2000 应通过，实际 ${okBoundary.status} ${truncate(okBoundary.text, 200)}`);

    // 混入别人的 id / 不存在的 id → 静默忽略，updated 只算自己的且存在的
    const bBefore = await getBoot(s, b.cookie);
    const bEtagBefore = etagOf(bBefore);
    const mixed = await reorder(s, a.cookie, [a1.id, b1.id, b2.id, 9999999, a2.id]);
    assert.equal(mixed.status, 200, truncate(mixed.text));
    assert.equal(mixed.json.updated, 2, `updated 应只算自己的 2 条，实际 ${mixed.json.updated}`);

    const aAfter = await getBoot(s, a.cookie);
    const aOrder = ids(aAfter);
    assert.deepEqual(aOrder, [a1.id, a2.id], `A 的顺序应为 [a1,a2]，实际 ${JSON.stringify(aOrder)}`);
    assert.ok(orderOf(aAfter, a1.id) < orderOf(aAfter, a2.id), 'a1 应排在 a2 前面');

    // B 的数据一字不变（含 rev）
    const bAfter = await getBoot(s, b.cookie);
    assert.deepEqual(bAfter.json.items, bBefore.json.items, 'A 的 reorder 改动了 B 的数据');
    assert.equal(etagOf(bAfter), bEtagBefore, 'A 的 reorder 改动了 B 的 rev');

    // B 自己 reorder 不受 A 影响
    const bRes = await reorder(s, b.cookie, [b2.id, b1.id]);
    assert.equal(bRes.status, 200, truncate(bRes.text));
    assert.equal(bRes.json.updated, 2);
    assert.deepEqual(ids(await getBoot(s, b.cookie)), [b2.id, b1.id]);
    assert.deepEqual(ids(await getBoot(s, a.cookie)), [a1.id, a2.id], 'B 的 reorder 影响了 A 的顺序');
  });
});

// ---------------------------------------------------------------------------
// §29.2 新建书签落在最前；导入追加末尾且保持文件内顺序
// ---------------------------------------------------------------------------
test('72 §29.2 新建落最前（sortOrder 最小）、导入追加末尾并按文件内顺序递增（多组验证）', V14_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'flow');
    const b1 = await addBm(s, a.cookie, { url: 'https://flow1.example.com/' });
    const b2 = await addBm(s, a.cookie, { url: 'https://flow2.example.com/' });

    let boot = await getBoot(s, a.cookie);
    assert.deepEqual(ids(boot), [b2.id, b1.id], `新建书签应落在最前，实际 ${JSON.stringify(ids(boot))}`);
    assert.ok(orderOf(boot, b2.id) < orderOf(boot, b1.id), '新书签的 sortOrder 应更小');

    const b3 = await addBm(s, a.cookie, { url: 'https://flow3.example.com/' });
    boot = await getBoot(s, a.cookie);
    assert.deepEqual(ids(boot), [b3.id, b2.id, b1.id], '第三条新书签也应落在最前');
    assert.equal(orderOf(boot, b3.id), Math.min(...boot.json.items.map((i) => i.sortOrder)), '新书签不是最小 sortOrder');

    // 导入 3 条：应追加到末尾并保持文件内顺序
    const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
  <DT><A HREF="https://imp1.example.com/" ADD_DATE="1700000001">导入一</A>
  <DT><A HREF="https://imp2.example.com/" ADD_DATE="1700000002">导入二</A>
  <DT><A HREF="https://imp3.example.com/" ADD_DATE="1700000003">导入三</A>
</DL><p>`;
    const imp = await request('POST', '/api/import', {
      base: s.base,
      cookie: a.cookie,
      body: { format: 'html', data: html },
    });
    assert.equal(imp.status, 200, truncate(imp.text));
    assert.equal(imp.json.imported, 3, truncate(imp.text));

    boot = await getBoot(s, a.cookie);
    const urls = boot.json.items.map((i) => i.url);
    assert.deepEqual(
      urls,
      [
        'https://flow3.example.com/',
        'https://flow2.example.com/',
        'https://flow1.example.com/',
        'https://imp1.example.com/',
        'https://imp2.example.com/',
        'https://imp3.example.com/',
      ],
      `导入后顺序不符：${JSON.stringify(urls)}`,
    );
    const impOrder = ['imp1', 'imp2', 'imp3'].map(
      (k) => boot.json.items.find((i) => i.url.includes(`${k}.example.com`)).sortOrder,
    );
    assert.ok(impOrder[0] < impOrder[1] && impOrder[1] < impOrder[2], `导入项应按文件顺序递增：${JSON.stringify(impOrder)}`);
    assert.ok(
      Math.min(...impOrder) > Math.max(...[b1, b2, b3].map((x) => orderOf(boot, x.id))),
      '导入项应追加在已有书签之后',
    );

    // 再导入 2 条：继续追加
    const html2 = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
  <DT><A HREF="https://imp4.example.com/" ADD_DATE="1700000004">导入四</A>
  <DT><A HREF="https://imp5.example.com/" ADD_DATE="1700000005">导入五</A>
</DL><p>`;
    await request('POST', '/api/import', { base: s.base, cookie: a.cookie, body: { format: 'html', data: html2 } });
    boot = await getBoot(s, a.cookie);
    const tail = boot.json.items.slice(-2).map((i) => i.url);
    assert.deepEqual(tail, ['https://imp4.example.com/', 'https://imp5.example.com/'], `二次导入应追加到末尾：${JSON.stringify(tail)}`);

    // 新用户导入（空库）也应保持文件内顺序
    const c = await registerUser(s, 'flowC');
    await request('POST', '/api/import', { base: s.base, cookie: c.cookie, body: { format: 'html', data: html } });
    const cBoot = await getBoot(s, c.cookie);
    assert.deepEqual(
      cBoot.json.items.map((i) => i.url),
      ['https://imp1.example.com/', 'https://imp2.example.com/', 'https://imp3.example.com/'],
      '空库导入后顺序不符',
    );
  });
});

// ---------------------------------------------------------------------------
// §29.3 旧库迁移（v1.3 结构：有 group_name、无 sort_order）
// ---------------------------------------------------------------------------
test('73 §29.3 旧库迁移：v1.3 库（无 sort_order）启动后自动加列、旧数据 sortOrder=0、会话有效、二次启动幂等', V14_OPT, async () => {
  const templateInfo = ensureV13Template();
  const dataDir = mkTempDir();
  try {
    cpSync(LEGACY_V13_TEMPLATE_PATH, dataDir, { recursive: true });
    const seeded = JSON.parse(readFileSync(join(dataDir, 'legacy-info.json'), 'utf8'));
    console.log(`   [迁移用例] v1.3 旧库模板：${LEGACY_V13_TEMPLATE_PATH}（用户 ${templateInfo.name}，书签 ${templateInfo.bookmarkUrls.length} 条）`);
    const cookie = `bm_session=${seeded.token}`;

    const s1 = await startServer({ dataDir, registerMode: 'open', cleanup: false });
    try {
      const me = await request('GET', '/api/auth/me', { base: s1.base, cookie });
      assert.equal(me.status, 200, `旧会话应仍有效，实际 ${me.status} ${truncate(me.text)}`);

      const boot = await getBoot(s1, cookie);
      assert.equal(boot.status, 200, truncate(boot.text));
      assert.equal(boot.json.items.length, 3, `旧书签数量不对：${boot.json.items.length}`);
      for (const item of boot.json.items) {
        assert.equal(item.sortOrder, 0, `迁移后旧书签 sortOrder 应为 0，实际 ${JSON.stringify(item.sortOrder)}`);
      }
      // 旧分组保留
      assert.equal(boot.json.groups.find((g) => g.name === '工作')?.count, 2, `旧分组丢失：${JSON.stringify(boot.json.groups)}`);

      // 全部 sortOrder 相等时，按 createdAt DESC 兜底（§29.3 / §28.4）
      const createdAts = boot.json.items.map((i) => i.createdAt);
      assert.deepEqual(createdAts, [...createdAts].sort((x, y) => y - x), `sortOrder 全 0 时应按 createdAt DESC 兜底，实际 ${JSON.stringify(boot.json.items.map((i) => [i.url, i.createdAt]))}`);

      // 列已添加 + 索引
      const cols = await readDbRows(dataDir, 'PRAGMA table_info(bookmarks)');
      assert.ok(cols.some((c) => c.name === 'sort_order'), '启动后没有新增 sort_order 列');
      const idx = await readDbRows(dataDir, "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='bookmarks'");
      assert.ok(
        idx.some((row) => /sort_order/i.test(String(row.sql || ''))),
        `缺少 sort_order 索引：${JSON.stringify(idx)}`,
      );

      // 邀请码仍保留
      const invites = await request('GET', '/api/invites', { base: s1.base, cookie });
      assert.equal(invites.status, 200, truncate(invites.text));
      assert.equal((invites.json.items || []).length, 2, `邀请码数量不对：${truncate(invites.text)}`);

      // 迁移后可正常重排
      const migrated = await getBoot(s1, cookie);
      const order = migrated.json.items.map((i) => i.id).reverse();
      const res = await reorder(s1, cookie, order);
      assert.equal(res.status, 200, `迁移后 reorder 应可用：${truncate(res.text)}`);
      assert.equal(res.json.updated, 3);
      assert.deepEqual(ids(await getBoot(s1, cookie)), order, '迁移后重排未生效');
    } finally {
      await s1.stop();
    }

    // 二次启动：迁移幂等、顺序保留
    const expectedOrder = (await (async () => {
      const rows = await readDbRows(dataDir, 'SELECT id FROM bookmarks ORDER BY sort_order ASC, created_at DESC');
      return rows.map((r) => Number(r.id));
    })());
    const s2 = await startServer({ dataDir, registerMode: 'open', cleanup: false });
    try {
      const boot2 = await getBoot(s2, `bm_session=${seeded.token}`);
      assert.equal(boot2.status, 200, `二次启动后旧会话应仍有效：${truncate(boot2.text)}`);
      assert.deepEqual(ids(boot2), expectedOrder, '二次启动后顺序丢失');
      for (const item of boot2.json.items) {
        assert.ok(item.sortOrder >= 0, '二次启动后 sortOrder 异常');
      }
    } finally {
      await s2.stop();
    }

    // 原始行未被破坏
    const rows = await readDbRows(dataDir, 'SELECT id, url, click_count, group_name FROM bookmarks ORDER BY id');
    assert.equal(rows.length, 3, '迁移后行数不对');
    assert.equal(Number(rows[0].click_count), 7, '旧 click_count 被改写');
    assert.equal(rows[0].group_name, '工作', '旧 group_name 被改写');
    assert.equal(rows[2].group_name, '', '旧未分组书签被改写');
  } finally {
    cleanupDir(dataDir);
  }
});

// ---------------------------------------------------------------------------
// §29.4 导出顺序（HTML 分组内 / JSON 全局）+ 往返
// ---------------------------------------------------------------------------
test('74 §29.4 导出按 sortOrder：HTML 分组内顺序、JSON 全局顺序，往返后一致', V14_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'exportOrd');
    const w1 = await addBm(s, a.cookie, { url: 'https://eo-w1.example.com/', title: 'W1', group: 'Work' });
    const w2 = await addBm(s, a.cookie, { url: 'https://eo-w2.example.com/', title: 'W2', group: 'Work' });
    const u1 = await addBm(s, a.cookie, { url: 'https://eo-u1.example.com/', title: 'U1' });
    const u2 = await addBm(s, a.cookie, { url: 'https://eo-u2.example.com/', title: 'U2' });

    // 全局自定义顺序：w2, u2, w1, u1
    const wantOrder = [w2.id, u2.id, w1.id, u1.id];
    const res = await reorder(s, a.cookie, wantOrder);
    assert.equal(res.status, 200, truncate(res.text));
    const boot = await getBoot(s, a.cookie);
    assert.deepEqual(ids(boot), wantOrder, '前置重排失败');

    // JSON 导出：数组顺序 = 全局 sortOrder 顺序
    const expJson = await request('GET', '/api/export?format=json', { base: s.base, cookie: a.cookie });
    assert.equal(expJson.status, 200, truncate(expJson.text));
    const jsonItems = JSON.parse(expJson.text).bookmarks;
    assert.deepEqual(
      jsonItems.map((i) => i.url),
      ['https://eo-w2.example.com/', 'https://eo-u2.example.com/', 'https://eo-w1.example.com/', 'https://eo-u1.example.com/'],
      `JSON 导出顺序应按 sortOrder，实际 ${JSON.stringify(jsonItems.map((i) => i.url))}`,
    );
    for (const item of jsonItems) {
      assert.equal(typeof item.sortOrder, 'number', `JSON 导出缺少 sortOrder：${JSON.stringify(item)}`);
    }

    // HTML 导出：分组内按 sortOrder（Work: w2 → w1），未分组按 sortOrder（u2 → u1）
    const expHtml = await request('GET', '/api/export?format=html', { base: s.base, cookie: a.cookie });
    assert.equal(expHtml.status, 200, truncate(expHtml.text));
    const tree = parseExportTree(expHtml.text);
    const workOrder = tree.filter((i) => i.group === 'Work').map((i) => i.url);
    const ungroupedOrder = tree.filter((i) => i.group === '').map((i) => i.url);
    assert.deepEqual(workOrder, ['https://eo-w2.example.com/', 'https://eo-w1.example.com/'], `HTML 分组内顺序不符：${JSON.stringify(tree)}`);
    assert.deepEqual(ungroupedOrder, ['https://eo-u2.example.com/', 'https://eo-u1.example.com/'], `HTML 未分组顺序不符：${JSON.stringify(tree)}`);

    // HTML 往返：新用户导入后，分组内相对顺序一致
    const c = await registerUser(s, 'exportC');
    const impC = await request('POST', '/api/import', { base: s.base, cookie: c.cookie, body: { format: 'html', data: expHtml.text } });
    assert.equal(impC.status, 200, truncate(impC.text));
    assert.equal(impC.json.imported, 4, truncate(impC.text));
    const cBoot = await getBoot(s, c.cookie);
    const cWork = cBoot.json.items.filter((i) => i.group === 'Work').map((i) => i.url);
    const cUngrouped = cBoot.json.items.filter((i) => i.group === '').map((i) => i.url);
    assert.deepEqual(cWork, workOrder, 'HTML 往返后分组内顺序变了');
    assert.deepEqual(cUngrouped, ungroupedOrder, 'HTML 往返后未分组顺序变了');

    // JSON 往返：全局顺序一致
    const d = await registerUser(s, 'exportD');
    const impD = await request('POST', '/api/import', { base: s.base, cookie: d.cookie, body: { format: 'json', data: expJson.text } });
    assert.equal(impD.status, 200, truncate(impD.text));
    const dBoot = await getBoot(s, d.cookie);
    assert.deepEqual(
      dBoot.json.items.map((i) => i.url),
      jsonItems.map((i) => i.url),
      `JSON 往返后全局顺序不一致：${JSON.stringify(dBoot.json.items.map((i) => i.url))}`,
    );
  });
});

// ---------------------------------------------------------------------------
// §29.6 bootstrap 字段与其它接口不受 reorder 影响
// ---------------------------------------------------------------------------
test('75 §29.6 items 带 sortOrder；reorder 不影响 tags/groups/stats 内容', V14_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'meta');
    const x1 = await addBm(s, a.cookie, { url: 'https://meta1.example.com/', group: 'G1', tags: ['t1', 't2'] });
    const x2 = await addBm(s, a.cookie, { url: 'https://meta2.example.com/', group: 'G1', tags: ['t1'] });
    const x3 = await addBm(s, a.cookie, { url: 'https://meta3.example.com/', tags: ['t3'] });
    await request('POST', `/api/bookmarks/${x1.id}/visit`, { base: s.base, cookie: a.cookie });

    const before = await getBoot(s, a.cookie);
    const tagsBefore = await request('GET', '/api/tags', { base: s.base, cookie: a.cookie });
    const statsBefore = await request('GET', '/api/stats', { base: s.base, cookie: a.cookie });
    const tagsEtagBefore = etagOf(tagsBefore);

    const res = await reorder(s, a.cookie, [x3.id, x1.id, x2.id]);
    assert.equal(res.status, 200, truncate(res.text));

    const after = await getBoot(s, a.cookie);
    assert.deepEqual(ids(after), [x3.id, x1.id, x2.id]);
    after.json.items.forEach((item, index) => {
      assert.equal(item.sortOrder, index, `第 ${index} 项的 sortOrder 应为 ${index}，实际 ${item.sortOrder}`);
    });

    // groups / tags / stats 内容不变（只有顺序变了）
    assert.deepEqual(after.json.groups, before.json.groups, 'reorder 改动了 groups');
    const tagsAfter = await request('GET', '/api/tags', { base: s.base, cookie: a.cookie });
    const statsAfter = await request('GET', '/api/stats', { base: s.base, cookie: a.cookie });
    assert.deepEqual(tagsAfter.json, tagsBefore.json, 'reorder 改动了 tags');
    assert.deepEqual(statsAfter.json, statsBefore.json, 'reorder 改动了 stats');
    if (etagOf(tagsAfter) === tagsEtagBefore) {
      console.log('   [/api/tags ETag 在 reorder 后保持不变（符合内容不变）]');
    } else {
      console.log(`   [提示] /api/tags 的 ETag 在 reorder 后变化了（${tagsEtagBefore} → ${etagOf(tagsAfter)}），内容其实没变`);
    }

    // 每条书签的其它字段未因 reorder 改变
    const beforeById = new Map(before.json.items.map((i) => [i.id, i]));
    for (const item of after.json.items) {
      const old = beforeById.get(item.id);
      assert.equal(item.title, old.title, 'reorder 改动了 title');
      assert.equal(item.group, old.group, 'reorder 改动了 group');
      assert.deepEqual(item.tags, old.tags, 'reorder 改动了 tags');
      assert.equal(item.clickCount, old.clickCount, 'reorder 改动了 clickCount');
    }
  });
});
