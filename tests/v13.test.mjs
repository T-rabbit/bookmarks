// v1.3 验收测试：分组（一对多）— CRUD/排序/rev、重命名与删除、隔离红线、旧库迁移、导入导出往返
// 运行：cd /root/bookmarks && node --test tests/
// 纪律：QA 端口分段、DATA_DIR/CONFIG_FILE 必须在 /tmp（harness 护栏）、绝不碰 8090 与 /root/bookmarks/data。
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
import { LEGACY_TEMPLATE_PATH, ensureLegacyTemplate } from './lib/legacy-db.mjs';

const PASS = 'password123';

function uid(tag) {
  return `${tag}${Math.floor(Math.random() * 1e6)}`.slice(0, 20);
}

// v1.3 就绪判定：后端出现 group_name / /api/groups 路由 / 相关错误码
const BACKEND_FILES = ['server.js'].concat(
  readdirSync(join(ROOT, 'src'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => join('src', f)),
);
const BACKEND_SRC = BACKEND_FILES.map((f) => (existsSync(join(ROOT, f)) ? readFileSync(join(ROOT, f), 'utf8') : '')).join('\n');
const ROUTE_SRC = ['server.js', 'src/api.js']
  .map((f) => (existsSync(join(ROOT, f)) ? readFileSync(join(ROOT, f), 'utf8').replace(/\\\//g, '/') : ''))
  .join('\n');
const V13_READY =
  /group_name/.test(BACKEND_SRC) && ROUTE_SRC.includes('/api/groups') && /group_exists|invalid_group/.test(BACKEND_SRC);
const V13_OPT = { skip: V13_READY ? false : 'v1.3 未就绪（缺 group_name / /api/groups / group_exists），用例待运行' };

// ---------- 小工具 ----------

async function registerUser(s, tag) {
  const name = uid(tag);
  const res = await request('POST', '/api/auth/register', { base: s.base, body: { name, pass: PASS } });
  assert.equal(res.status, 200, `注册 ${name} 失败：${truncate(res.text)}`);
  return { name, cookie: res.cookie, user: res.json.user };
}

async function getBoot(s, cookie, etag) {
  const headers = etag ? { 'if-none-match': etag } : {};
  return request('GET', '/api/bookmarks', { base: s.base, cookie, headers });
}

async function addBm(s, cookie, data) {
  const res = await request('POST', '/api/bookmarks', { base: s.base, cookie, body: data });
  assert.equal(res.status, 201, `新增书签失败：${res.status} ${truncate(res.text)}`);
  return res.json.item;
}

const groupMap = (boot) => Object.fromEntries((boot.json.groups || []).map((g) => [g.name, g.count]));
const ungroupedCount = (boot) => (boot.json.items || []).filter((i) => i.group === '').length;
const groupOf = (items, url) => items.find((i) => i.url === url)?.group;

const encodeGroup = (name) => encodeURIComponent(name);

async function renameGroup(s, cookie, from, to) {
  return request('PUT', `/api/groups/${encodeGroup(from)}`, {
    base: s.base,
    cookie,
    body: { name: to },
  });
}

async function removeGroup(s, cookie, name) {
  return request('DELETE', `/api/groups/${encodeGroup(name)}`, { base: s.base, cookie });
}

const etagOf = (res) => res.headers.get('etag');

// ---------------------------------------------------------------------------
// §24.1 分组 CRUD + bootstrap.groups 排序 + rev
// ---------------------------------------------------------------------------
test('60 §24.1 建/移动/清空分组：groups 计数与排序正确（不含未分组），rev 随 group 变化', V13_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'grp');
    await addBm(s, a.cookie, { url: 'https://w1.example.com/', title: 'W1', group: 'Work' });
    await addBm(s, a.cookie, { url: 'https://w2.example.com/', title: 'W2', group: 'Work' });
    await addBm(s, a.cookie, { url: 'https://al1.example.com/', title: 'A1', group: 'Alpha' });
    await addBm(s, a.cookie, { url: 'https://be1.example.com/', title: 'B1', group: 'Beta' });
    await addBm(s, a.cookie, { url: 'https://none.example.com/', title: 'N1' });

    const boot = await getBoot(s, a.cookie);
    assert.equal(boot.status, 200, truncate(boot.text));
    assert.ok(Array.isArray(boot.json.groups), `bootstrap 缺少 groups 数组：${truncate(boot.text)}`);

    // 排序：count 降序，同数按名称升序；不含未分组（''）
    assert.deepEqual(
      boot.json.groups,
      [
        { name: 'Work', count: 2 },
        { name: 'Alpha', count: 1 },
        { name: 'Beta', count: 1 },
      ],
      `groups 排序/计数不符：${JSON.stringify(boot.json.groups)}`,
    );
    assert.ok(!groupMap(boot)[''], 'groups 数组不应包含未分组');
    // items 带 group 字段
    assert.equal(groupOf(boot.json.items, 'https://w1.example.com/'), 'Work');
    assert.equal(groupOf(boot.json.items, 'https://none.example.com/'), '');
    assert.equal(ungroupedCount(boot), 1, '未分组计数应为 1');

    // group 变更 → rev 变化（旧 ETag 200）
    const etag1 = etagOf(boot);
    const bm = boot.json.items.find((i) => i.url === 'https://al1.example.com/');
    await sleep(10);
    const moved = await request('PUT', `/api/bookmarks/${bm.id}`, {
      base: s.base,
      cookie: a.cookie,
      body: { group: 'Work' },
    });
    assert.equal(moved.status, 200, truncate(moved.text));
    assert.equal(moved.json.item.group, 'Work', 'PUT group 未生效');
    const afterMove = await getBoot(s, a.cookie, etag1);
    assert.equal(afterMove.status, 200, 'group 变化后旧 ETag 应 200（rev 必须变化）');
    assert.notEqual(etagOf(afterMove), etag1, 'group 变化没有改变 rev');
    assert.deepEqual(groupMap(afterMove)['Work'], 3, '移动后 Work 计数应为 3');

    // 清空分组（group: ''）
    await sleep(10);
    const cleared = await request('PUT', `/api/bookmarks/${bm.id}`, {
      base: s.base,
      cookie: a.cookie,
      body: { group: '' },
    });
    assert.equal(cleared.status, 200, truncate(cleared.text));
    assert.equal(cleared.json.item.group, '', 'group 清空未生效');
    const afterClear = await getBoot(s, a.cookie);
    assert.equal(ungroupedCount(afterClear), 2, '清空后未分组应为 2');
    assert.equal(groupMap(afterClear)['Work'], 2, '清空后 Work 计数应回到 2');
  });
});

// ---------------------------------------------------------------------------
// §24.3 重命名
// ---------------------------------------------------------------------------
test('61 §24.3 重命名分组：moved 正确、重名 409 group_exists、空/超长 400、不存在 404、中文名 URL 编码', V13_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'rn');
    await addBm(s, a.cookie, { url: 'https://r1.example.com/', group: 'Work' });
    await addBm(s, a.cookie, { url: 'https://r2.example.com/', group: 'Work' });
    await addBm(s, a.cookie, { url: 'https://r3.example.com/', group: 'Alpha' });

    const before = await getBoot(s, a.cookie);
    const etagBefore = etagOf(before);

    // 正常重命名：Work(2) → Office
    const rn = await renameGroup(s, a.cookie, 'Work', 'Office');
    assert.equal(rn.status, 200, `重命名应 200，实际 ${rn.status} ${truncate(rn.text)}`);
    assert.equal(rn.json.moved, 2, `moved 应为 2，实际 ${rn.json.moved}`);
    assert.equal(typeof rn.json.rev, 'string', '重命名响应缺少 rev');
    assert.equal(etagOf(rn), `"${rn.json.rev}"`, '重命名 ETag 与 body.rev 不一致');

    const after = await getBoot(s, a.cookie);
    assert.deepEqual(groupMap(after), { Office: 2, Alpha: 1 }, `重命名后 groups 不符：${JSON.stringify(after.json.groups)}`);
    assert.notEqual(etagOf(after), etagBefore, '重命名后 rev 未变化');
    assert.equal(groupOf(after.json.items, 'https://r1.example.com/'), 'Office', '书签没有跟着改名');
    assert.equal(groupOf(after.json.items, 'https://r2.example.com/'), 'Office', '书签没有跟着改名');

    // 重名 → 409 group_exists，且数据不变
    const conflictRes = await renameGroup(s, a.cookie, 'Office', 'Alpha');
    assert.equal(conflictRes.status, 409, `重名应 409，实际 ${conflictRes.status} ${truncate(conflictRes.text)}`);
    assert.equal(conflictRes.json?.error?.code, 'group_exists', `错误码应为 group_exists，实际 ${conflictRes.json?.error?.code}`);
    const afterConflict = await getBoot(s, a.cookie);
    assert.deepEqual(groupMap(afterConflict), { Office: 2, Alpha: 1 }, '重名失败后数据被改动');

    // 空名 / 超长 → 400
    assertError(await renameGroup(s, a.cookie, 'Office', ''), 400, null, '重命名为空');
    assertError(await renameGroup(s, a.cookie, 'Office', '   '), 400, null, '重命名为纯空格');
    // SPEC 对「重命名超长」只要求 400；错误码可能是 invalid_group，也可能复用 invalid_name，不锁死
    assertError(await renameGroup(s, a.cookie, 'Office', 'x'.repeat(33)), 400, null, '重命名为超长 33');

    // 不存在 → 404
    assertError(await renameGroup(s, a.cookie, 'NoSuchGroup', 'Whatever'), 404, 'not_found', '重命名不存在的分组');

    // 中文分组名（URL 编码）
    await addBm(s, a.cookie, { url: 'https://cn1.example.com/', group: '中文分组' });
    const cn = await renameGroup(s, a.cookie, '中文分组', '新中文名');
    assert.equal(cn.status, 200, `中文分组重命名应 200，实际 ${cn.status} ${truncate(cn.text)}`);
    assert.equal(cn.json.moved, 1, `中文分组 moved 应为 1，实际 ${cn.json.moved}`);
    const afterCn = await getBoot(s, a.cookie);
    assert.equal(groupMap(afterCn)['新中文名'], 1, '中文分组重命名后 groups 不符');
    assert.ok(!('中文分组' in groupMap(afterCn)), '旧中文分组名仍存在');
  });
});

// ---------------------------------------------------------------------------
// §24.4 删除分组
// ---------------------------------------------------------------------------
test('62 §24.4 删除分组：moved 与未分组计数正确、书签变未分组、不存在 404、rev 变化', V13_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'del');
    await addBm(s, a.cookie, { url: 'https://d1.example.com/', group: 'Temp' });
    await addBm(s, a.cookie, { url: 'https://d2.example.com/', group: 'Temp' });
    await addBm(s, a.cookie, { url: 'https://d3.example.com/', group: 'Keep' });

    const before = await getBoot(s, a.cookie);
    assert.equal(ungroupedCount(before), 0, '删除前未分组应为 0');
    const etagBefore = etagOf(before);

    const del = await removeGroup(s, a.cookie, 'Temp');
    assert.equal(del.status, 200, `删除分组应 200，实际 ${del.status} ${truncate(del.text)}`);
    assert.equal(del.json.moved, 2, `moved 应为 2，实际 ${del.json.moved}`);
    assert.equal(etagOf(del), `"${del.json.rev}"`, 'DELETE 分组的 ETag 与 body.rev 不一致');

    const after = await getBoot(s, a.cookie);
    assert.deepEqual(groupMap(after), { Keep: 1 }, `删除后 groups 不符：${JSON.stringify(after.json.groups)}`);
    assert.equal(ungroupedCount(after), 2, `未分组计数应为 2，实际 ${ungroupedCount(after)}`);
    assert.equal(groupOf(after.json.items, 'https://d1.example.com/'), '', '书签没有变为未分组');
    assert.equal(groupOf(after.json.items, 'https://d2.example.com/'), '', '书签没有变为未分组');
    assert.equal(groupOf(after.json.items, 'https://d3.example.com/'), 'Keep', '其它分组被误改');
    assert.notEqual(etagOf(after), etagBefore, '删除分组后 rev 未变化');

    // 不存在 → 404
    assertError(await removeGroup(s, a.cookie, 'Temp'), 404, 'not_found', '重复删除同一分组');
    assertError(await removeGroup(s, a.cookie, '中文不存在'), 404, 'not_found', '删除不存在的分组');

    // 中文分组删除（URL 编码）
    await addBm(s, a.cookie, { url: 'https://cn2.example.com/', group: '待删中文' });
    const cnDel = await removeGroup(s, a.cookie, '待删中文');
    assert.equal(cnDel.status, 200, `中文分组删除应 200，实际 ${cnDel.status} ${truncate(cnDel.text)}`);
    assert.equal(cnDel.json.moved, 1);
  });
});

// ---------------------------------------------------------------------------
// §24.5 隔离红线
// ---------------------------------------------------------------------------
test('63 §24.5 隔离：B 对 A 的分组 PUT/DELETE 一律 404，A 数据一字不变；A/B 同名分组互不影响', V13_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'isoA');
    const b = await registerUser(s, 'isoB');

    await addBm(s, a.cookie, { url: 'https://a-secret.example.com/', title: 'A-SECRET', group: 'Shared' });
    await addBm(s, a.cookie, { url: 'https://a-only.example.com/', title: 'A-ONLY', group: 'A私有组' });
    await addBm(s, b.cookie, { url: 'https://b-only.example.com/', title: 'B-ONLY', group: 'Shared' });

    const aBefore = await getBoot(s, a.cookie);
    const bBefore = await getBoot(s, b.cookie);

    // B 对 A 的独有分组做 PUT/DELETE → 404
    assertError(await renameGroup(s, b.cookie, 'A私有组', 'Hacked'), 404, 'not_found', 'B 重命名 A 的分组');
    assertError(await removeGroup(s, b.cookie, 'A私有组'), 404, 'not_found', 'B 删除 A 的分组');

    // 同名分组 'Shared'：B 的 PUT/DELETE 只能作用于 B 自己的
    const bRename = await renameGroup(s, b.cookie, 'Shared', 'B改名');
    assert.equal(bRename.status, 200, `B 重命名自己的同名分组应 200，实际 ${bRename.status}`);
    assert.equal(bRename.json.moved, 1, 'B 只应移动自己的 1 条书签');
    const bDel = await removeGroup(s, b.cookie, 'B改名');
    assert.equal(bDel.status, 200, `B 删除自己的分组应 200，实际 ${bDel.status}`);
    assert.equal(bDel.json.moved, 1);

    // A 的数据必须一字不变
    const aAfter = await getBoot(s, a.cookie);
    assert.deepEqual(aAfter.json.groups, aBefore.json.groups, 'A 的 groups 被 B 的操作影响');
    assert.deepEqual(aAfter.json.items, aBefore.json.items, 'A 的书签被 B 的操作影响');
    assert.equal(etagOf(aAfter), etagOf(aBefore), 'A 的 rev 被 B 的操作影响');
    assert.equal(groupMap(aAfter)['Shared'], 1, 'A 的 Shared 分组计数变化');
    assert.equal(groupMap(aAfter)['A私有组'], 1, 'A 的私有分组消失');

    // B 的 groups 不含 A 的独有分组
    const bAfter = await getBoot(s, b.cookie);
    assert.ok(!('A私有组' in groupMap(bAfter)), `B 的 groups 泄漏了 A 的分组：${JSON.stringify(bAfter.json.groups)}`);
    assert.ok(!JSON.stringify(bAfter.json.items).includes('A-SECRET'), 'B 看到了 A 的书签');

    // 未登录访问分组接口 → 401
    assertError(await request('PUT', `/api/groups/${encodeGroup('Shared')}`, { base: s.base, body: { name: 'x' } }), 401, 'unauthorized', '未登录重命名');
  });
});

// ---------------------------------------------------------------------------
// §24.8 校验
// ---------------------------------------------------------------------------
test('64 §24.8 校验：group 超 32 → 400 不 500；纯空格 → 未分组；非字符串 400；trim 生效', V13_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'valid');

    // 超长 33 → 400 invalid_group
    const tooLong = await request('POST', '/api/bookmarks', {
      base: s.base,
      cookie: a.cookie,
      body: { url: 'https://long.example.com/', group: 'x'.repeat(33) },
    });
    assertError(tooLong, 400, 'invalid_group', 'POST group 33 字符');
    // PUT 同样 400
    const bm = await addBm(s, a.cookie, { url: 'https://ok.example.com/', group: 'Ok' });
    assertError(
      await request('PUT', `/api/bookmarks/${bm.id}`, {
        base: s.base,
        cookie: a.cookie,
        body: { group: 'x'.repeat(33) },
      }),
      400,
      'invalid_group',
      'PUT group 33 字符',
    );

    // 恰好 32 字符 → 允许
    const ok32 = await addBm(s, a.cookie, { url: 'https://g32.example.com/', group: 'y'.repeat(32) });
    assert.equal(ok32.group, 'y'.repeat(32), '32 字符分组应被接受');

    // 纯空格 / 空串 → 未分组
    const spaces = await addBm(s, a.cookie, { url: 'https://spaces.example.com/', group: '   ' });
    assert.equal(spaces.group, '', `纯空格分组应视为未分组，实际 ${JSON.stringify(spaces.group)}`);

    // trim
    const trimmed = await addBm(s, a.cookie, { url: 'https://trim.example.com/', group: '  Work  ' });
    assert.equal(trimmed.group, 'Work', `group 应被 trim，实际 ${JSON.stringify(trimmed.group)}`);

    // 非字符串 → 400（不 500）
    const numGroup = await request('POST', '/api/bookmarks', {
      base: s.base,
      cookie: a.cookie,
      body: { url: 'https://num.example.com/', group: 123 },
    });
    assert.ok([400].includes(numGroup.status), `非字符串 group 期望 400，实际 ${numGroup.status}`);
    assert.ok(numGroup.status < 500, '非字符串 group 出现 5xx');

    // 中文 + emoji 允许
    const cjk = await addBm(s, a.cookie, { url: 'https://cjk.example.com/', group: '工作 😀' });
    assert.equal(cjk.group, '工作 😀', '中文/emoji 分组应被接受');

    const boot = await getBoot(s, a.cookie);
    assert.equal(groupMap(boot)['Work'], 1, 'trim 后的分组未出现在 groups 里');
    assert.equal(ungroupedCount(boot), 1, '未分组计数应只含 spaces 那条（' + JSON.stringify(boot.json.items.map((i) => [i.url, i.group])) + '）');
  });
});

// ---------------------------------------------------------------------------
// §24.6 旧库迁移（v1.2 结构 → 自动加列，数据/会话/邀请码保留）
// 旧库模板由 tests/lib/legacy-db.mjs 生成在 /tmp/qa-v13-legacy-v12-template（保留给 Lead 复现），
// 本用例只对它的副本做迁移，模板本身不被修改。
// ---------------------------------------------------------------------------
test('65 §24.6 旧库迁移：v1.2 库（无 group_name）启动后自动加列，书签/会话/邀请码全部保留', V13_OPT, async () => {
  const templateInfo = ensureLegacyTemplate();
  const dataDir = mkTempDir();
  try {
    // 用模板副本跑迁移，模板本身保留在 /tmp 供复现
    cpSync(LEGACY_TEMPLATE_PATH, dataDir, { recursive: true });
    const seeded = JSON.parse(readFileSync(join(dataDir, 'legacy-info.json'), 'utf8'));
    console.log(`   [迁移用例] 旧库模板：${LEGACY_TEMPLATE_PATH}（用户 ${templateInfo.name}，书签 id ${templateInfo.bookmarkIds.join(',')}）`);
    const cookie = `bm_session=${seeded.token}`;

    const s1 = await startServer({ dataDir, registerMode: 'open', cleanup: false });
    try {
      // 旧会话仍可用
      const me = await request('GET', '/api/auth/me', { base: s1.base, cookie });
      assert.equal(me.status, 200, `旧会话应仍可用，实际 ${me.status} ${truncate(me.text)}`);
      assert.equal(me.json.user.name, 'legacy_user');

      // 旧书签保留且 group 为 ''
      const boot = await getBoot(s1, cookie);
      assert.equal(boot.status, 200, truncate(boot.text));
      assert.equal(boot.json.items.length, 2, `旧书签数量不对：${boot.json.items.length}`);
      for (const item of boot.json.items) {
        assert.equal(item.group, '', `迁移后旧书签 group 应为空串，实际 ${JSON.stringify(item.group)}`);
      }
      const byUrl = Object.fromEntries(boot.json.items.map((i) => [i.url, i]));
      assert.equal(byUrl['https://legacy1.example.com/'].clickCount, 7, '旧 click_count 丢失');
      assert.equal(byUrl['https://legacy1.example.com/'].isFavorite, true, '旧 is_favorite 丢失');
      assert.deepEqual(byUrl['https://legacy1.example.com/'].tags, ['旧标签'], '旧 tags 丢失');
      assert.ok(Number.isFinite(byUrl['https://legacy1.example.com/'].lastClickedAt), '旧 last_clicked_at 丢失');

      // 邀请码保留
      const invites = await request('GET', '/api/invites', { base: s1.base, cookie });
      assert.equal(invites.status, 200, truncate(invites.text));
      const codes = (invites.json.items || []).map((i) => i.code);
      assert.ok(codes.includes('LEGA-CY22') && codes.includes('LEGA-CY33'), `邀请码丢失：${JSON.stringify(codes)}`);
      const used = invites.json.items.find((i) => i.code === 'LEGA-CY33');
      assert.equal(used.usedBy, seeded.userId, '邀请码 used_by 丢失');

      // 列已添加（PRAGMA）
      const cols = await readDbRows(dataDir, 'PRAGMA table_info(bookmarks)');
      assert.ok(cols.some((c) => c.name === 'group_name'), '启动后没有新增 group_name 列');

      // 新数据可带 group
      const created = await addBm(s1, cookie, { url: 'https://after-migrate.example.com/', group: '迁移后新组' });
      assert.equal(created.group, '迁移后新组');
      const groups = await getBoot(s1, cookie);
      assert.equal(groupMap(groups)['迁移后新组'], 1, '迁移后新建分组不可用');
    } finally {
      await s1.stop();
    }

    // 再启动一次：迁移必须幂等，数据仍在
    const s2 = await startServer({ dataDir, registerMode: 'open', cleanup: false });
    try {
      const boot2 = await getBoot(s2, `bm_session=${seeded.token}`);
      assert.equal(boot2.status, 200, `二次启动后旧会话应仍可用：${truncate(boot2.text)}`);
      assert.equal(boot2.json.items.length, 3, `二次启动后书签数不对：${boot2.json.items.length}`);
      assert.equal(groupMap(boot2)['迁移后新组'], 1, '二次启动后分组丢失');
    } finally {
      await s2.stop();
    }

    // 原始行未被破坏
    const rows = await readDbRows(dataDir, 'SELECT id, url, click_count FROM bookmarks ORDER BY id');
    assert.equal(Number(rows[0].id), seeded.bookmarkIds[0], '旧书签 id 被改变');
    assert.equal(Number(rows[1].id), seeded.bookmarkIds[1], '旧书签 id 被改变');
    assert.equal(Number(rows[0].click_count), 7, '旧书签 click_count 被改写');
  } finally {
    cleanupDir(dataDir);
  }
});

// ---------------------------------------------------------------------------
// §24.7 导入 / 导出往返（HTML 文件夹 + JSON group + 嵌套取最内层）
// ---------------------------------------------------------------------------
test('66 §24.7 分组导入导出往返：HTML 含 <H3> 文件夹、JSON 带 group、嵌套取最内层、旧 HTML 全未分组', V13_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'io');
    await addBm(s, a.cookie, {
      url: 'https://io-w1.example.com/',
      title: 'IO-W1',
      description: '工作书签',
      tags: ['工作标签'],
      group: 'Work',
    });
    await addBm(s, a.cookie, { url: 'https://io-w2.example.com/', title: 'IO-W2', group: 'Work' });
    await addBm(s, a.cookie, { url: 'https://io-c1.example.com/', title: 'IO-C1', group: '中文组' });
    await addBm(s, a.cookie, { url: 'https://io-u1.example.com/', title: 'IO-U1' });

    const exp = await request('GET', '/api/export?format=html', { base: s.base, cookie: a.cookie });
    assert.equal(exp.status, 200, truncate(exp.text));
    assert.match(exp.text, /<H3[^>]*>\s*Work\s*<\/H3>/i, `导出的 HTML 缺少 <H3>Work</H3> 文件夹：${truncate(exp.text, 800)}`);
    assert.match(exp.text, /<H3[^>]*>\s*中文组\s*<\/H3>/i, '导出的 HTML 缺少中文分组文件夹');

    // 新用户导入 HTML → group 一致
    const c = await registerUser(s, 'ioC');
    const imp = await request('POST', '/api/import', {
      base: s.base,
      cookie: c.cookie,
      body: { format: 'html', data: exp.text },
    });
    assert.equal(imp.status, 200, truncate(imp.text));
    assert.equal(imp.json.imported, 4, `HTML 往返应导入 4 条，实际 ${truncate(imp.text)}`);
    const cBoot = await getBoot(s, c.cookie);
    const cGroups = Object.fromEntries(cBoot.json.items.map((i) => [i.url, i.group]));
    assert.equal(cGroups['https://io-w1.example.com/'], 'Work', 'HTML 往返后 Work 分组丢失');
    assert.equal(cGroups['https://io-w2.example.com/'], 'Work', 'HTML 往返后 Work 分组丢失');
    assert.equal(cGroups['https://io-c1.example.com/'], '中文组', 'HTML 往返后中文分组丢失');
    assert.equal(cGroups['https://io-u1.example.com/'], '', 'HTML 往返后未分组书签被错误归类');
    const cW1 = cBoot.json.items.find((i) => i.url === 'https://io-w1.example.com/');
    assert.deepEqual(cW1.tags, ['工作标签'], 'HTML 往返后标签丢失');
    assert.equal(cW1.title, 'IO-W1', 'HTML 往返后标题丢失');

    // JSON 导出带 group；导入后 group 一致
    const expJson = await request('GET', '/api/export?format=json', { base: s.base, cookie: a.cookie });
    assert.equal(expJson.status, 200, truncate(expJson.text));
    const parsed = JSON.parse(expJson.text);
    assert.ok(Array.isArray(parsed.bookmarks), 'JSON 导出缺少 bookmarks 数组');
    for (const item of parsed.bookmarks) {
      assert.ok('group' in item, `JSON 导出缺少 group 字段：${JSON.stringify(item)}`);
    }
    assert.equal(parsed.bookmarks.find((i) => i.url === 'https://io-w1.example.com/').group, 'Work', 'JSON 导出的 group 不对');

    const d = await registerUser(s, 'ioD');
    const impJson = await request('POST', '/api/import', {
      base: s.base,
      cookie: d.cookie,
      body: { format: 'json', data: expJson.text },
    });
    assert.equal(impJson.status, 200, truncate(impJson.text));
    assert.equal(impJson.json.imported, 4, `JSON 往返应导入 4 条，实际 ${truncate(impJson.text)}`);
    const dBoot = await getBoot(s, d.cookie);
    const dGroups = Object.fromEntries(dBoot.json.items.map((i) => [i.url, i.group]));
    assert.deepEqual(dGroups, cGroups, 'JSON 往返后分组与 HTML 往返不一致');

    // Chrome 嵌套文件夹：取最内层 H3
    const nested = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
  <DT><H3>Outer</H3>
  <DL><p>
    <DT><A HREF="https://nested.example.com/" ADD_DATE="1700000000">嵌套书签</A>
    <DT><H3>Inner</H3>
    <DL><p>
      <DT><A HREF="https://deep.example.com/" ADD_DATE="1700000001">最内层书签</A>
    </DL><p>
    <DT><A HREF="https://sibling.example.com/" ADD_DATE="1700000002">外层书签</A>
  </DL><p>
  <DT><A HREF="https://root.example.com/" ADD_DATE="1700000003">根书签</A>
</DL><p>`;
    const e = await registerUser(s, 'ioE');
    const impNested = await request('POST', '/api/import', {
      base: s.base,
      cookie: e.cookie,
      body: { format: 'html', data: nested },
    });
    assert.equal(impNested.status, 200, truncate(impNested.text));
    assert.equal(impNested.json.imported, 4, `嵌套 HTML 应导入 4 条，实际 ${truncate(impNested.text)}`);
    const eBoot = await getBoot(s, e.cookie);
    const eGroups = Object.fromEntries(eBoot.json.items.map((i) => [i.url, i.group]));
    assert.equal(eGroups['https://deep.example.com/'], 'Inner', `最内层书签应归 Inner，实际 ${JSON.stringify(eGroups)}`);
    assert.equal(eGroups['https://nested.example.com/'], 'Outer', 'Outer 内书签应归 Outer');
    assert.equal(eGroups['https://sibling.example.com/'], 'Outer', '回到外层后的书签应归 Outer');
    assert.equal(eGroups['https://root.example.com/'], '', '根层书签应为未分组');

    // 旧版无 H3 的 HTML → 全部未分组
    const legacyHtml = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
  <DT><A HREF="https://old1.example.com/" ADD_DATE="1700000000">旧一</A>
  <DT><A HREF="https://old2.example.com/" ADD_DATE="1700000001">旧二</A>
</DL><p>`;
    const f = await registerUser(s, 'ioF');
    const impLegacy = await request('POST', '/api/import', {
      base: s.base,
      cookie: f.cookie,
      body: { format: 'html', data: legacyHtml },
    });
    assert.equal(impLegacy.status, 200, truncate(impLegacy.text));
    assert.equal(impLegacy.json.imported, 2);
    const fBoot = await getBoot(s, f.cookie);
    assert.ok(fBoot.json.items.every((i) => i.group === ''), '无分组旧 HTML 导入后应全部未分组');
    assert.deepEqual(fBoot.json.groups, [], `无分组旧 HTML 导入后 groups 应为空数组，实际 ${JSON.stringify(fBoot.json.groups)}`);

    // 超长分组名（>32）导入 → 按未分组导入，不报错
    const tooLongGroup = '超级长'.repeat(12); // 36 字符
    const longHtml = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
  <DT><H3>${tooLongGroup}</H3>
  <DL><p>
    <DT><A HREF="https://toolong.example.com/" ADD_DATE="1700000000">超长分组书签</A>
  </DL><p>
</DL><p>`;
    const g = await registerUser(s, 'ioG');
    const impLong = await request('POST', '/api/import', {
      base: s.base,
      cookie: g.cookie,
      body: { format: 'html', data: longHtml },
    });
    assert.equal(impLong.status, 200, `超长分组名不应导致导入失败：${truncate(impLong.text)}`);
    assert.equal(impLong.json.imported, 1, truncate(impLong.text));
    const gBoot = await getBoot(s, g.cookie);
    assert.equal(gBoot.json.items[0].group, '', '超长分组名应降级为未分组');
  });
});

// ---------------------------------------------------------------------------
// §24.9 前沿：assets 指纹不因数据变化而变；group 变更后 304 语义
// ---------------------------------------------------------------------------
test('67 §24.9 /api/version 的 assets 不随数据变化；group 变更后旧 ETag → 200、新 ETag → 304', V13_OPT, async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'front');
    const v1 = await request('GET', '/api/version', { base: s.base });
    assert.equal(v1.status, 200, truncate(v1.text));
    const assets1 = v1.json.assets;

    await addBm(s, a.cookie, { url: 'https://front1.example.com/', group: 'Front' });
    await addBm(s, a.cookie, { url: 'https://front2.example.com/' });
    const boot = await getBoot(s, a.cookie);
    const etag = etagOf(boot);

    const v2 = await request('GET', '/api/version', { base: s.base });
    assert.equal(v2.json.assets, assets1, '/api/version 的 assets 不应因用户数据变化而变化');

    // group 重命名 → 旧 ETag 200、新 ETag 304
    const rn = await renameGroup(s, a.cookie, 'Front', 'Front2');
    assert.equal(rn.status, 200, truncate(rn.text));
    const stale = await getBoot(s, a.cookie, etag);
    assert.equal(stale.status, 200, 'group 重命名后旧 ETag 应 200');
    const fresh = await getBoot(s, a.cookie, etagOf(stale));
    assert.equal(fresh.status, 304, `用最新 ETag 应 304，实际 ${fresh.status}`);
    assert.equal(fresh.buf.length, 0, '304 body 应为空');

    // DELETE 分组后同样：旧 ETag 200
    const etag2 = etagOf(stale);
    const del = await removeGroup(s, a.cookie, 'Front2');
    assert.equal(del.status, 200, truncate(del.text));
    const stale2 = await getBoot(s, a.cookie, etag2);
    assert.equal(stale2.status, 200, '删除分组后旧 ETag 应 200');

    assert.equal((await request('GET', '/api/version', { base: s.base })).json.assets, assets1, '数据操作不应影响 assets 指纹');
  });
});
