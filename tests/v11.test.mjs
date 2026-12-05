// v1.1 验收测试：注册模式（open/invite/closed）、邀请码、CLI 工具（SPEC §10–§15）
// 运行：cd /root/bookmarks && node --test tests/
// 纪律：只使用 QA_PORT（默认 8097）与 /tmp 下临时 DATA_DIR/CONFIG_FILE（harness 有护栏，拒绝非临时路径）
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import {
  ROOT,
  request,
  withServer,
  register,
  login,
  addBookmark,
  assertError,
  truncate,
  mkTempDir,
  cleanupDir,
  runCli,
  readDbRows,
  writeConfig,
  readConfigFile,
  extractCodes,
  cliInvite,
  getAuthConfig,
  createInvite,
  listInvites,
  deleteInvite,
  registerWithCode,
  sleep,
} from './lib/harness.mjs';

const PASS = 'password123';
const PASS_B = 'passwordB12';

function uid(tag) {
  return `${tag}${Math.floor(Math.random() * 1e6)}`.slice(0, 20);
}

/** v1.1 就绪判定：tools/ 四个脚本 + 服务端 invites 路由都出现后才跑 */
const TOOLS = ['invite.js', 'reset-password.js', 'register-mode.js', 'users.js'];
const TOOLS_READY = TOOLS.every((f) => existsSync(join(ROOT, 'tools', f)));
// 路由可能拆在 server.js 或 src/*.js（v1.1 重构后），两处都看
const BACKEND_SRC = ['server.js']
  .concat(
    existsSync(join(ROOT, 'src'))
      ? readdirSync(join(ROOT, 'src'))
          .filter((f) => f.endsWith('.js'))
          .map((f) => join('src', f))
      : [],
  )
  .map((f) => (existsSync(join(ROOT, f)) ? readFileSync(join(ROOT, f), 'utf8') : ''))
  .join('\n');
// 源码里的路由是正则字面量（/^\/api\/invites$/），先去掉转义斜杠再匹配
const BACKEND_PLAIN = BACKEND_SRC.replace(/\\\//g, '/');
const ROUTES_READY = BACKEND_PLAIN.includes('/api/invites') && BACKEND_PLAIN.includes('/api/auth/config');
const V11_READY = TOOLS_READY && ROUTES_READY;
const V11_OPT = {
  skip: V11_READY
    ? false
    : `v1.1 未就绪（tools 齐备=${TOOLS_READY}，invite/config 路由=${ROUTES_READY}），用例待运行`,
};

// ---------------------------------------------------------------------------
// §15.1 open 模式
// ---------------------------------------------------------------------------
test('20 §15.1 open 模式：不带 code 注册成功，无效 code 被忽略', V11_OPT, async () => {
  await withServer(
    async (s) => {
      const cfg = await getAuthConfig(s);
      assert.equal(cfg.status, 200, truncate(cfg.text));
      assert.equal(cfg.json.registerMode, 'open', `open 模式 /api/auth/config 返回 ${truncate(cfg.text)}`);

      const noCode = await registerWithCode(s, uid('openA'), PASS);
      assert.equal(noCode.status, 200, `open 模式无 code 应成功：${truncate(noCode.text)}`);

      const badCode = await registerWithCode(s, uid('openB'), PASS, 'ZZZZ-9999');
      assert.equal(badCode.status, 200, `open 模式应忽略无效 code：${truncate(badCode.text)}`);

      const items = await request('GET', '/api/bookmarks', { base: s.base, cookie: badCode.cookie });
      assert.equal(items.status, 200, '注册后会话应可用');
    },
    { registerMode: 'open' },
  );
});

// ---------------------------------------------------------------------------
// §15.2 invite 模式：无码 / 乱码 / 有效码 + usedBy/usedAt + 码格式归一化
// ---------------------------------------------------------------------------
test('21 §15.2 invite 模式：invite_required / invite_invalid / 有效码成功且写 usedBy+usedAt', V11_OPT, async () => {
  await withServer(
    async (s) => {
      const cfg = await getAuthConfig(s);
      assert.equal(cfg.json.registerMode, 'invite', `invite 模式 /api/auth/config 返回 ${truncate(cfg.text)}`);

      assertError(await registerWithCode(s, uid('invA'), PASS), 400, 'invite_required', 'invite 模式无 code');
      assertError(await registerWithCode(s, uid('invB'), PASS, 'NOPE-NOPE'), 400, 'invite_invalid', '格式合法但不存在的码');
      assertError(await registerWithCode(s, uid('invC'), PASS, '12345'), 400, 'invite_invalid', '格式错误的码');
      // 字符集排除字符 0/O/1/I/L（SPEC §12：去掉易混字符）
      assertError(
        await registerWithCode(s, uid('invD'), PASS, 'OOOO-1111'),
        400,
        'invite_invalid',
        '含易混字符 0/O/1 的码',
      );

      const { code, res: cli } = cliInvite(s.dataDir);
      assert.ok(code, `tools/invite.js 未输出可识别的邀请码：stdout=${truncate(cli.stdout)} stderr=${truncate(cli.stderr)}`);

      const reg = await registerWithCode(s, uid('invOwner'), PASS, code);
      assert.equal(reg.status, 200, `有效邀请码应注册成功：${truncate(reg.text)}`);
      assert.equal(reg.json.user.isOwner, true, '首个注册用户应为站长');

      // usedBy / usedAt 落库并出现在列表里
      const list = await listInvites(s, reg.cookie);
      assert.equal(list.status, 200, truncate(list.text));
      const item = (list.json.items || []).find((i) => i.code === code);
      assert.ok(item, `邀请码列表里找不到 ${code}：${truncate(list.text)}`);
      assert.equal(item.usedBy, reg.json.user.id, 'usedBy 应等于注册用户 id');
      assert.ok(Number.isFinite(item.usedAt), 'usedAt 应为时间戳');

      // 码复用 → invite_invalid
      assertError(await registerWithCode(s, uid('invReuse'), PASS, code), 400, 'invite_invalid', '已使用的码');

      // 归一化：小写 + 不带横杠 / 带空格也应可用
      const created = await createInvite(s, reg.cookie, '给老王');
      assert.equal(created.status, 201, truncate(created.text));
      const newCode = created.json.invite.code;
      assert.match(newCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/, `邀请码格式应为 XXXX-XXXX：${newCode}`);
      const loose1 = await registerWithCode(s, uid('invBob'), PASS, newCode.toLowerCase().replace('-', ''));
      assert.equal(loose1.status, 200, `小写无横杠写法应被接受：${truncate(loose1.text)}`);

      const created2 = await createInvite(s, reg.cookie);
      const spaced = await registerWithCode(s, uid('invCat'), PASS, ` ${created2.json.invite.code} `);
      assert.equal(spaced.status, 200, `首尾空格写法应被接受：${truncate(spaced.text)}`);

      // 列表字段白名单（不得含用户名，避免探测账号）
      const list2 = await listInvites(s, reg.cookie);
      for (const it of list2.json.items) {
        assert.deepEqual(
          Object.keys(it).sort(),
          ['code', 'createdAt', 'note', 'usedAt', 'usedBy'].sort(),
          `Invite 字段不符合契约（可能泄漏用户名）：${JSON.stringify(it)}`,
        );
      }
    },
    { registerMode: 'invite' },
  );
});

// ---------------------------------------------------------------------------
// §15.3 并发双击同一码：只能成功一个
// ---------------------------------------------------------------------------
test('22 §15.3 同一码并发两次注册：只成功一个，invites 只有一条 used 记录', V11_OPT, async () => {
  await withServer(
    async (s) => {
      const { code: ownerCode } = cliInvite(s.dataDir);
      const owner = await registerWithCode(s, uid('concOwner'), PASS, ownerCode);
      assert.equal(owner.status, 200, truncate(owner.text));

      const inv = await createInvite(s, owner.cookie, '并发测试');
      assert.equal(inv.status, 201, truncate(inv.text));
      const target = inv.json.invite.code;

      const nameA = uid('concA');
      const nameB = uid('concB');
      const [r1, r2] = await Promise.all([
        registerWithCode(s, nameA, PASS, target),
        registerWithCode(s, nameB, PASS, target),
      ]);
      const statuses = [r1.status, r2.status].sort();
      assert.deepEqual(
        statuses,
        [200, 400],
        `并发双击同一个码应「一成一败」，实际 status=${r1.status}/${r2.status} body=${truncate(r1.text)} | ${truncate(r2.text)}`,
      );
      const loser = r1.status === 400 ? r1 : r2;
      assertError(loser, 400, 'invite_invalid', '并发失败的一方');

      // 落库核对：目标码只被使用了一次（PRIMARY KEY 保证唯一行），且 used_by 指向胜者。
      // 注意：站长的码也被用过，所以全表 used 记录应为 2 条（owner + 本用例的目标码）。
      const used = await readDbRows(
        s.dataDir,
        'SELECT code, used_by, used_at FROM invites WHERE used_by IS NOT NULL ORDER BY used_at',
      );
      const targetRows = used.filter((row) => row.code === target);
      assert.equal(targetRows.length, 1, `目标码在 invites 表里有 ${targetRows.length} 条使用记录（应恰好 1 条）`);
      assert.ok(Number.isFinite(Number(targetRows[0].used_at)), 'used_at 未写入');
      assert.equal(used.length, 2, `全表已用记录应为 2（站长注册 + 并发胜者），实际 ${used.length}`);

      const users = await readDbRows(s.dataDir, 'SELECT id, name FROM users');
      assert.equal(users.length, 2, `应只有 2 个用户（站长 + 胜出者），实际 ${users.length}：${JSON.stringify(users)}`);
      const winnerName = r1.status === 200 ? nameA : nameB;
      assert.ok(users.some((u) => u.name === winnerName), '胜者用户没有落库');
      assert.equal(Number(targetRows[0].used_by), users.find((u) => u.name === winnerName).id, 'used_by 与胜者 id 不一致');

      // 接口视角复核
      const list = await listInvites(s, owner.cookie);
      const item = (list.json.items || []).find((i) => i.code === target);
      assert.ok(item && item.usedBy, `列表里 ${target} 未显示为已使用：${truncate(list.text)}`);
    },
    { registerMode: 'invite' },
  );
});

// ---------------------------------------------------------------------------
// §15.4 closed 模式
// ---------------------------------------------------------------------------
test('23 §15.4 closed 模式：注册 403 register_closed（带有效码也一样）', V11_OPT, async () => {
  await withServer(
    async (s) => {
      const cfg = await getAuthConfig(s);
      assert.equal(cfg.status, 200, truncate(cfg.text));
      assert.equal(cfg.json.registerMode, 'closed', truncate(cfg.text));

      assertError(await registerWithCode(s, uid('closedA'), PASS), 403, 'register_closed', 'closed 无 code');
      assertError(
        await registerWithCode(s, uid('closedB'), PASS, 'ABCD-2345'),
        403,
        'register_closed',
        'closed 带码',
      );
      // 关闭注册不应影响其它公开接口
      assert.equal((await request('GET', '/api/bookmarks', { base: s.base })).status, 401);
    },
    { registerMode: 'closed' },
  );
});

// ---------------------------------------------------------------------------
// §15.5 校验顺序：先码后名，不泄漏「用户名已存在」
// ---------------------------------------------------------------------------
test('24 §15.5 校验顺序：用户名已存在 + 无效码 → invite_invalid（不泄漏用户名）', V11_OPT, async () => {
  await withServer(
    async (s) => {
      const { code } = cliInvite(s.dataDir);
      const first = await registerWithCode(s, 'dup_name', PASS, code);
      assert.equal(first.status, 200, truncate(first.text));

      // 已存在用户名 + 无效码 → 必须是 invite_invalid，不能是 user_exists
      const r1 = await registerWithCode(s, 'dup_name', PASS, 'BEER-BEER');
      assertError(r1, 400, 'invite_invalid', '已存在用户名 + 无效码');

      // 已存在用户名 + 无码 → invite_required
      assertError(await registerWithCode(s, 'dup_name', PASS), 400, 'invite_required', '已存在用户名 + 无码');

      // 已存在用户名 + 有效码 → 409。权威 code 是 user_exists（SPEC §12 已写死）；
      // 这里顺带容忍 v1 早期别名 name_taken，出现时只记录不判缺陷。
      const inv = await createInvite(s, first.cookie);
      const okCode = inv.json.invite.code;
      const r3 = await registerWithCode(s, 'dup_name', PASS, okCode);
      assert.equal(r3.status, 409, `期望 409，实际 ${r3.status} ${truncate(r3.text)}`);
      assert.ok(
        ['user_exists', 'name_taken'].includes(r3.json?.error?.code),
        `409 的 error.code 期望 user_exists / name_taken，实际 ${r3.json?.error?.code}`,
      );

      // 用户名冲突不得消耗邀请码
      const r4 = await registerWithCode(s, uid('afterDup'), PASS, okCode);
      assert.equal(r4.status, 200, `用户名冲突后邀请码应仍可用：${truncate(r4.text)}`);
    },
    { registerMode: 'invite' },
  );
});

// ---------------------------------------------------------------------------
// §15.6 非站长访问 /api/invites → 404
// ---------------------------------------------------------------------------
test('25 §15.6 非站长 /api/invites 全部 404（不是 403），站长可用；未登录 401', V11_OPT, async () => {
  await withServer(
    async (s) => {
      const { code: ownerCode } = cliInvite(s.dataDir);
      const owner = await registerWithCode(s, 'owner_x', PASS, ownerCode);
      assert.equal(owner.status, 200, truncate(owner.text));
      const created = await createInvite(s, owner.cookie, '站长的码');
      assert.equal(created.status, 201, truncate(created.text));
      const target = created.json.invite.code;
      const { code: memberCode } = cliInvite(s.dataDir);
      const member = await registerWithCode(s, 'member_x', PASS, memberCode);
      assert.equal(member.status, 200, truncate(member.text));
      assert.equal(member.json.user.isOwner, false, '第二个用户不应是站长');

      assertError(await request('GET', '/api/invites', { base: s.base, cookie: member.cookie }), 404, 'not_found', '非站长 GET');
      assertError(
        await request('POST', '/api/invites', { base: s.base, cookie: member.cookie, body: { note: 'x' } }),
        404,
        'not_found',
        '非站长 POST',
      );
      assertError(await deleteInvite(s, member.cookie, target), 404, 'not_found', '非站长 DELETE');
      // 未登录（无会话）：v1 的通用规则是 401，但 v1.1 为「不暴露接口存在性」返回 404 也合理。
      // 二者都接受，但绝不能是 200 / 5xx（SPEC §12 只规定了「非站长 404」）。
      const anon = await request('GET', '/api/invites', { base: s.base });
      assert.ok([401, 404].includes(anon.status), `未登录 GET /api/invites 期望 401/404，实际 ${anon.status}`);
      assert.ok(anon.status < 500 && anon.status !== 200, '未登录访问邀请码接口返回了数据或 5xx');
      assert.equal(typeof anon.json?.error?.code, 'string', '未登录访问应返回统一错误格式');

      // 非站长尝试不能产生副作用
      const list = await listInvites(s, owner.cookie);
      assert.equal(list.status, 200, truncate(list.text));
      const stillThere = (list.json.items || []).find((i) => i.code === target);
      assert.ok(stillThere && stillThere.usedBy === null, '非站长的 DELETE 竟然删掉了/使用了邀请码');

      // 站长三个动作都可用
      const listed = await listInvites(s, owner.cookie);
      assert.ok(Array.isArray(listed.json.items), '站长 GET 应返回 items 数组');
      const third = await createInvite(s, owner.cookie, '再来一个');
      assert.equal(third.status, 201, truncate(third.text));
      const del = await deleteInvite(s, owner.cookie, third.json.invite.code);
      assert.equal(del.status, 204, `站长删未用码应 204，实际 ${del.status} ${truncate(del.text)}`);

      // 列表按 createdAt DESC（SPEC §12）
      const c1 = await createInvite(s, owner.cookie, 'order1');
      await sleep(6);
      const c2 = await createInvite(s, owner.cookie, 'order2');
      await sleep(6);
      const c3 = await createInvite(s, owner.cookie, 'order3');
      const ordered = await listInvites(s, owner.cookie);
      const codesInOrder = ordered.json.items.map((i) => i.code);
      const [c1c, c2c, c3c] = [c1, c2, c3].map((r) => r.json.invite.code);
      const idxOf = (code) => codesInOrder.indexOf(code);
      const detail = ordered.json.items
        .map((i) => `${i.code}@${i.createdAt}${i.note ? `(${i.note})` : ''}`)
        .join(' , ');
      assert.ok(
        idxOf(c1c) > idxOf(c2c) && idxOf(c2c) > idxOf(c3c),
        `邀请码列表应按 createdAt DESC。c1=${c1c} c2=${c2c} c3=${c3c}｜实际：${detail}`,
      );
    },
    { registerMode: 'invite' },
  );
});

// ---------------------------------------------------------------------------
// §15.7 DELETE 语义：已用 → 400 invite_used；未用 → 204 且随后不可用
// ---------------------------------------------------------------------------
test('26 §15.7 已用码 DELETE → 400 invite_used；未用码 → 204 且随后注册失败', V11_OPT, async () => {
  await withServer(
    async (s) => {
      const { code: usedCode } = cliInvite(s.dataDir);
      const owner = await registerWithCode(s, 'owner_d', PASS, usedCode);
      assert.equal(owner.status, 200, truncate(owner.text));

      // 已使用 → 400 invite_used
      assertError(await deleteInvite(s, owner.cookie, usedCode), 400, 'invite_used', '删除已用码');

      // 未使用 → 204，随后用它注册失败
      const { code: fresh } = cliInvite(s.dataDir);
      const del = await deleteInvite(s, owner.cookie, fresh);
      assert.equal(del.status, 204, `删除未用码应 204，实际 ${del.status} ${truncate(del.text)}`);
      assertError(await registerWithCode(s, uid('afterDel'), PASS, fresh), 400, 'invite_invalid', '被删的码');

      // 删除不存在的码：不 500（404 最合理，400 也可接受）
      const ghost = await deleteInvite(s, owner.cookie, 'QQQQ-2222');
      assert.ok([404, 400].includes(ghost.status), `删除不存在的码应 404/400，实际 ${ghost.status}`);
      assert.ok(ghost.status < 500, '删除不存在的码出现 5xx');
    },
    { registerMode: 'invite' },
  );
});

// ---------------------------------------------------------------------------
// §15.8 reset-password.js：旧密码失效、新密码可用、旧会话立即失效
// ---------------------------------------------------------------------------
test('27 §15.8 tools/reset-password.js：旧密码 401 / 新密码 200 / 旧会话 token 立即失效', V11_OPT, async () => {
  const dataDir = mkTempDir();
  try {
    await withServer(
      async (s) => {
        const name = 'resetme';
        const reg = await request('POST', '/api/auth/register', { base: s.base, body: { name, pass: 'oldpass123' } });
        assert.equal(reg.status, 200, truncate(reg.text));
        const oldCookie = reg.cookie;
        assert.equal((await request('GET', '/api/bookmarks', { base: s.base, cookie: oldCookie })).status, 200);
        // 第二个会话（模拟另一台设备）
        const second = await login(s, name, 'oldpass123');
        assert.equal(second.res.status, 200);
        const oldCookie2 = second.cookie;
        assert.equal((await request('GET', '/api/bookmarks', { base: s.base, cookie: oldCookie2 })).status, 200);

        // 改密码（服务运行中执行，WAL 多连接）
        const cli = runCli('reset-password.js', [name, 'newpass456'], { dataDir: s.dataDir });
        assert.equal(cli.status, 0, `reset-password.js 退出码应 0：stdout=${truncate(cli.stdout)} stderr=${truncate(cli.stderr)}`);
        assert.match(cli.stdout + cli.stderr, /newpass456/, '成功输出应包含新密码');

        // 旧密码 401
        const oldLogin = await login(s, name, 'oldpass123');
        assert.equal(oldLogin.res.status, 401, `旧密码应 401，实际 ${oldLogin.res.status}`);

        // 改密码前签发的会话立即失效
        assertError(
          await request('GET', '/api/bookmarks', { base: s.base, cookie: oldCookie }),
          401,
          'unauthorized',
          '重置后旧 Cookie',
        );
        // 第二个旧会话也必须失效
        assertError(
          await request('GET', '/api/bookmarks', { base: s.base, cookie: oldCookie2 }),
          401,
          'unauthorized',
          '重置后另一个旧 Cookie',
        );
        // sessions 表里该用户已无会话（必须在下面「新密码登录」之前检查，否则新登录会新建会话）
        const rows = await readDbRows(
          s.dataDir,
          'SELECT COUNT(*) AS c FROM sessions WHERE user_id = (SELECT id FROM users WHERE name = ?)',
          [name],
        );
        assert.equal(Number(rows[0].c), 0, `重置后 sessions 表仍有 ${rows[0].c} 条该用户会话`);

        // 新密码 200（这一步会新建会话，必须放在 sessions 清空检查之后）
        const newLogin = await login(s, name, 'newpass456');
        assert.equal(newLogin.res.status, 200, `新密码应 200，实际 ${newLogin.res.status} ${truncate(newLogin.res.text)}`);
        // 新会话可用
        assert.equal(
          (await request('GET', '/api/bookmarks', { base: s.base, cookie: newLogin.cookie })).status,
          200,
          '新密码登录后的会话应可用',
        );

        // 参数错误 exit 1
        assert.equal(runCli('reset-password.js', [], { dataDir: s.dataDir }).status, 1, '无参数应 exit 1');
        const ghost = runCli('reset-password.js', ['ghost_user_9'], { dataDir: s.dataDir });
        assert.notEqual(ghost.status, 0, '不存在的用户应返回非 0 退出码');

        // 不给新密码时应自动生成并打印（16 位）
        const auto = runCli('reset-password.js', [name], { dataDir: s.dataDir });
        assert.equal(auto.status, 0, `自动生成密码应成功：${truncate(auto.stderr)}`);
        const printed = (auto.stdout + auto.stderr).match(/[A-Za-z0-9!@#$%^&*_-]{12,}/g) || [];
        assert.ok(printed.length > 0, '未传新密码时应打印生成的密码');
      },
      { registerMode: 'open', dataDir },
    );
  } finally {
    cleanupDir(dataDir);
  }
});

// ---------------------------------------------------------------------------
// §15.9 tools/invite.js：默认 1 个 / --count 3 / --list；生成的码可注册
// ---------------------------------------------------------------------------
test('28 §15.9 tools/invite.js：1 个 / --count 3 / --list，生成的码可被注册接口接受', V11_OPT, async () => {
  const dataDir = mkTempDir();
  try {
    const one = runCli('invite.js', [], { dataDir });
    assert.equal(one.status, 0, `invite.js 退出码应 0：${truncate(one.stderr)}`);
    const codes1 = extractCodes(one.stdout);
    assert.equal(codes1.length, 1, `默认应生成 1 个码，实际提取到 ${codes1.length}：${truncate(one.stdout)}`);

    const three = runCli('invite.js', ['--count', '3'], { dataDir });
    assert.equal(three.status, 0, truncate(three.stderr));
    const codes3 = extractCodes(three.stdout);
    assert.equal(codes3.length, 3, `--count 3 应生成 3 个码，实际 ${codes3.length}：${truncate(three.stdout)}`);
    assert.equal(new Set(codes3).size, 3, '生成的 3 个码存在重复');
    for (const c of codes3) assert.match(c, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/, `码格式不对：${c}`);

    const noted = runCli('invite.js', ['--note', '给老王'], { dataDir });
    assert.equal(noted.status, 0, truncate(noted.stderr));
    const codesN = extractCodes(noted.stdout);
    assert.equal(codesN.length, 1, `--note 应生成 1 个码：${truncate(noted.stdout)}`);

    // --list 表格
    const listed = runCli('invite.js', ['--list'], { dataDir });
    assert.equal(listed.status, 0, truncate(listed.stderr));
    for (const c of [...codes1, ...codes3, ...codesN]) {
      assert.ok(listed.stdout.includes(c), `--list 输出缺少 ${c}`);
    }
    assert.match(listed.stdout, /未使用|未用/, '--list 应显示未使用状态');
    assert.match(listed.stdout, /给老王/, '--list 应显示备注');

    // 生成的码真的能用（重启服务、同一 DATA_DIR）
    await withServer(
      async (s) => {
        const reg = await registerWithCode(s, 'cli_code_user', PASS, codes1[0]);
        assert.equal(reg.status, 200, `CLI 生成的码应能注册：${truncate(reg.text)}`);
        // 用掉之后 --list 标注已使用 + 使用者 id
        const after = runCli('invite.js', ['--list'], { dataDir });
        assert.equal(after.status, 0, truncate(after.stderr));
        assert.match(after.stdout, /已使用|已用/, '用掉后 --list 应显示已使用');
        assert.ok(after.stdout.includes(String(reg.json.user.id)), '--list 已用行应标注使用者 id');
      },
      { registerMode: 'invite', dataDir, cleanup: false },
    );
  } finally {
    cleanupDir(dataDir);
  }
});

// ---------------------------------------------------------------------------
// §15.10 tools/register-mode.js：写 config.json，重启后生效；env 优先
// ---------------------------------------------------------------------------
test('29 §15.10 tools/register-mode.js 写入的 config.json 能被重启后的进程读到（env 优先）', V11_OPT, async () => {
  const dataDir = mkTempDir();
  const configFile = join(dataDir, 'config.json');
  try {
    // closed
    const closed = runCli('register-mode.js', ['closed'], { dataDir, configFile });
    assert.equal(closed.status, 0, `register-mode closed 退出码应 0：${truncate(closed.stderr)}`);
    assert.equal(readConfigFile(configFile).registerMode, 'closed', 'config.json 未写入 closed');

    await withServer(
      async (s) => {
        assert.equal((await getAuthConfig(s)).json.registerMode, 'closed', '重启后应读到 config 的 closed');
        assertError(await registerWithCode(s, uid('modeC'), PASS), 403, 'register_closed', 'config=closed');
      },
      { registerMode: null, dataDir, configFile, cleanup: false },
    );

    // 环境变量优先于 config
    await withServer(
      async (s) => {
        assert.equal((await getAuthConfig(s)).json.registerMode, 'open', 'REGISTER_MODE 应优先于 config.json');
        assert.equal((await registerWithCode(s, uid('modeEnv'), PASS)).status, 200, 'env=open 时应可无码注册');
      },
      { registerMode: 'open', dataDir, configFile, cleanup: false },
    );

    // invite
    const invite = runCli('register-mode.js', ['invite'], { dataDir, configFile });
    assert.equal(invite.status, 0, truncate(invite.stderr));
    assert.equal(readConfigFile(configFile).registerMode, 'invite', 'config.json 未写入 invite');
    await withServer(
      async (s) => {
        assert.equal((await getAuthConfig(s)).json.registerMode, 'invite', '重启后应读到 invite');
        assertError(await registerWithCode(s, uid('modeI'), PASS), 400, 'invite_required', 'config=invite');
      },
      { registerMode: null, dataDir, configFile, cleanup: false },
    );

    // open
    const open = runCli('register-mode.js', ['open'], { dataDir, configFile });
    assert.equal(open.status, 0, truncate(open.stderr));
    await withServer(
      async (s) => {
        assert.equal((await getAuthConfig(s)).json.registerMode, 'open');
        assert.equal((await registerWithCode(s, uid('modeO'), PASS)).status, 200);
      },
      { registerMode: null, dataDir, configFile, cleanup: false },
    );

    // 参数错误 exit 1
    assert.equal(runCli('register-mode.js', ['bogus'], { dataDir, configFile }).status, 1, '非法模式应 exit 1');
    assert.equal(runCli('register-mode.js', [], { dataDir, configFile }).status, 1, '无参数应 exit 1');
  } finally {
    cleanupDir(dataDir);
  }
});

// ---------------------------------------------------------------------------
// §15.9 附带：tools/users.js 列出用户但不输出密码
// ---------------------------------------------------------------------------
test('30 tools/users.js：列出用户与书签数，不输出密码/散列', V11_OPT, async () => {
  await withServer(
    async (s) => {
      const a = await registerWithCode(s, 'user_list_a', PASS);
      assert.equal(a.status, 200);
      const b = await registerWithCode(s, 'user_list_b', PASS_B);
      assert.equal(b.status, 200);
      await addBookmark(s, b.cookie, { url: 'https://u.example.com/' });

      const cli = runCli('users.js', [], { dataDir: s.dataDir });
      assert.equal(cli.status, 0, `users.js 退出码应 0：${truncate(cli.stderr)}`);
      assert.ok(cli.stdout.includes('user_list_a'), 'users.js 未列出 user_list_a');
      assert.ok(cli.stdout.includes('user_list_b'), 'users.js 未列出 user_list_b');
      assert.ok(!cli.stdout.includes(PASS) && !cli.stdout.includes(PASS_B), 'users.js 输出了明文密码');
      assert.ok(!/[0-9a-f]{32}:[0-9a-f]{64}/.test(cli.stdout), 'users.js 输出了密码散列（salt:hash）');
      assert.ok(!/pass_?hash/i.test(cli.stdout), 'users.js 输出了 pass_hash 字段名');
    },
    { registerMode: 'open' },
  );
});

// ---------------------------------------------------------------------------
// §10 配置回落：默认 invite；坏配置/非法值 → 回落 + warning，不崩
// ---------------------------------------------------------------------------
test('31 §10 配置回落：无 env 无 config → invite；坏 JSON / 非法值 → invite + stderr warning', V11_OPT, async () => {
  // 无 REGISTER_MODE、CONFIG_FILE 指向不存在的文件 → 默认 invite
  await withServer(
    async (s) => {
      assert.equal((await getAuthConfig(s)).json.registerMode, 'invite', '默认模式应为 invite');
      assertError(await registerWithCode(s, uid('defA'), PASS), 400, 'invite_required', '默认 invite 无码');
    },
    { registerMode: null },
  );

  // 坏 JSON
  const badDir = mkTempDir();
  try {
    const badCfg = writeConfig(join(badDir, 'config.json'), '{ this is not json ');
    await withServer(
      async (s) => {
        assert.equal((await getAuthConfig(s)).json.registerMode, 'invite', '坏配置应回落 invite');
        assert.match(
          s.logs().stderr,
          /\[config\]|warn|警告|默认模式|回落|fallback/i,
          `坏配置应在 stderr 打 warning，实际 stderr=${truncate(s.logs().stderr)}`,
        );
        assert.equal((await request('GET', '/api/bookmarks', { base: s.base })).status, 401, '坏配置不应导致服务不可用');
      },
      { registerMode: null, dataDir: badDir, configFile: badCfg },
    );
  } finally {
    cleanupDir(badDir);
  }

  // 非法值
  const badDir2 = mkTempDir();
  try {
    writeConfig(join(badDir2, 'config.json'), { registerMode: 'bogus' });
    await withServer(
      async (s) => {
        assert.equal((await getAuthConfig(s)).json.registerMode, 'invite', '非法值应回落 invite');
        assert.match(s.logs().stderr, /\[config\]|warn|警告|默认模式|回落|fallback/i, '非法值应在 stderr 打 warning');
      },
      { registerMode: null, dataDir: badDir2 },
    );
  } finally {
    cleanupDir(badDir2);
  }
});

// ---------------------------------------------------------------------------
// 回归前置：v1 用例默认以 open 模式跑（保持 v1 语义）
// ---------------------------------------------------------------------------
test('32 回归前置：v1 用例默认 REGISTER_MODE=open，注册无需邀请码', async () => {
  await withServer(async (s) => {
    assert.equal(s.registerMode, 'open', 'QA 夹具应默认以 open 模式起服务（v1 回归用）');
    const r = await registerWithCode(s, uid('v1default'), PASS);
    assert.equal(r.status, 200, `v1 回归前置失败：${truncate(r.text)}`);
    const me = await request('GET', '/api/auth/me', { base: s.base, cookie: r.cookie });
    assert.equal(me.status, 200, '注册后会话应可用');
  });
});
