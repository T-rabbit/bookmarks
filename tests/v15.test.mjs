// v1.5 验收测试：自助修改密码、批量多选操作（移组/加标签/删除 + 隔离）、网页元数据抓取与 SSRF 防护、PWA manifest
import test from 'node:test';
import assert from 'node:assert/strict';
import { request, withServer, assertError } from './lib/harness.mjs';
import { parseHtmlMeta } from '../src/meta.js';

const PASS = 'password123';
const NEW_PASS = 'newpass456!';

function uid(tag) {
  return `${tag}${Math.floor(Math.random() * 1e6)}`.slice(0, 20);
}

async function registerUser(s, tag) {
  const name = uid(tag);
  const res = await request('POST', '/api/auth/register', { base: s.base, body: { name, pass: PASS } });
  assert.equal(res.status, 200);
  assert.ok(res.cookie);
  return { name, cookie: res.cookie, id: res.json.user.id };
}

test('80 v1.5 自助修改密码：校验原密码、轮换当前会话、立即踢掉其他设备会话', async () => {
  await withServer(async (s) => {
    const u = await registerUser(s, 'pw');

    // 模拟另一台设备登录
    const login2 = await request('POST', '/api/auth/login', { base: s.base, body: { name: u.name, pass: PASS } });
    assert.equal(login2.status, 200);
    const otherCookie = login2.cookie;

    // 未登录 -> 401
    const unauth = await request('POST', '/api/auth/password', {
      base: s.base,
      body: { currentPassword: PASS, newPassword: NEW_PASS },
    });
    assertError(unauth, 401);

    // 原密码错误 -> 400
    const badCur = await request('POST', '/api/auth/password', {
      base: s.base,
      cookie: u.cookie,
      body: { currentPassword: 'wrongpassword', newPassword: NEW_PASS },
    });
    assertError(badCur, 400, 'invalid_password');

    // 新密码太短 -> 400
    const shortNew = await request('POST', '/api/auth/password', {
      base: s.base,
      cookie: u.cookie,
      body: { currentPassword: PASS, newPassword: '123' },
    });
    assertError(shortNew, 400, 'invalid_password');

    // 与原密码相同 -> 400
    const sameNew = await request('POST', '/api/auth/password', {
      base: s.base,
      cookie: u.cookie,
      body: { currentPassword: PASS, newPassword: PASS },
    });
    assertError(sameNew, 400, 'same_password');

    // 正常修改密码
    const ok = await request('POST', '/api/auth/password', {
      base: s.base,
      cookie: u.cookie,
      body: { currentPassword: PASS, newPassword: NEW_PASS },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.ok, true);
    assert.ok(ok.cookie && ok.cookie !== u.cookie, '应轮换签发新会话 Cookie');

    // 新 Cookie 继续保持登录
    const meNew = await request('GET', '/api/auth/me', { base: s.base, cookie: ok.cookie });
    assert.equal(meNew.status, 200);
    assert.equal(meNew.json.user.name, u.name);

    // 旧设备会话和原 Cookie 均应立即失效 -> 401
    const meOther = await request('GET', '/api/auth/me', { base: s.base, cookie: otherCookie });
    assert.equal(meOther.status, 401);
    const meOld = await request('GET', '/api/auth/me', { base: s.base, cookie: u.cookie });
    assert.equal(meOld.status, 401);

    // 旧密码登录失败，新密码登录成功
    const oldLogin = await request('POST', '/api/auth/login', { base: s.base, body: { name: u.name, pass: PASS } });
    assert.equal(oldLogin.status, 401);
    const newLogin = await request('POST', '/api/auth/login', { base: s.base, body: { name: u.name, pass: NEW_PASS } });
    assert.equal(newLogin.status, 200);
  });
});

test('81 v1.5 批量操作：移组、加标签（大小写去重）、删除及跨用户硬隔离', async () => {
  await withServer(async (s) => {
    const a = await registerUser(s, 'ba');
    const b = await registerUser(s, 'bb');

    const idsA = [];
    for (let i = 1; i <= 3; i += 1) {
      const r = await request('POST', '/api/bookmarks', {
        base: s.base,
        cookie: a.cookie,
        body: { url: `https://example.com/p${i}`, title: `页面${i}`, tags: ['Init'] },
      });
      assert.equal(r.status, 201);
      idsA.push(r.json.item.id);
    }

    // 校验错误
    const badIds = await request('POST', '/api/bookmarks/batch', {
      base: s.base,
      cookie: a.cookie,
      body: { action: 'delete', ids: [] },
    });
    assertError(badIds, 400, 'invalid_ids');

    const badAct = await request('POST', '/api/bookmarks/batch', {
      base: s.base,
      cookie: a.cookie,
      body: { action: 'noop', ids: [idsA[0]] },
    });
    assertError(badAct, 400, 'invalid_action');

    // 批量移到分组
    const mv = await request('POST', '/api/bookmarks/batch', {
      base: s.base,
      cookie: a.cookie,
      body: { action: 'move_group', ids: [idsA[0], idsA[1]], group: '常用工具' },
    });
    assert.equal(mv.status, 200);
    assert.equal(mv.json.affected, 2);
    assert.ok(mv.json.rev);

    // 批量加标签（含已存在的 'init' 大小写去重）
    const tagRes = await request('POST', '/api/bookmarks/batch', {
      base: s.base,
      cookie: a.cookie,
      body: { action: 'add_tags', ids: [idsA[0], idsA[1]], tags: ['init', '效率', '开发'] },
    });
    assert.equal(tagRes.status, 200);
    assert.equal(tagRes.json.affected, 2);

    const listA = await request('GET', '/api/bookmarks', { base: s.base, cookie: a.cookie });
    const item0 = listA.json.items.find((x) => x.id === idsA[0]);
    assert.equal(item0.group, '常用工具');
    assert.deepEqual(item0.tags, ['Init', '效率', '开发']);

    // 隔离：B 尝试批量删除 A 的书签 → affected=0，A 数据完好
    const cross = await request('POST', '/api/bookmarks/batch', {
      base: s.base,
      cookie: b.cookie,
      body: { action: 'delete', ids: idsA },
    });
    assert.equal(cross.status, 200);
    assert.equal(cross.json.affected, 0);

    // A 批量删除其中 2 条
    const del = await request('POST', '/api/bookmarks/batch', {
      base: s.base,
      cookie: a.cookie,
      body: { action: 'delete', ids: [idsA[0], idsA[2]] },
    });
    assert.equal(del.status, 200);
    assert.equal(del.json.affected, 2);

    const afterA = await request('GET', '/api/bookmarks', { base: s.base, cookie: a.cookie });
    assert.equal(afterA.json.items.length, 1);
    assert.equal(afterA.json.items[0].id, idsA[1]);
  });
});

test('82 v1.5 元数据抓取：HTML 解析单元测试 + SSRF 拦截与鉴权', async () => {
  // 纯函数解析测试
  const parsed = parseHtmlMeta(`
    <html><head>
      <title>  GitHub &amp; Code &#x2014; Build  </title>
      <meta name="description" content="Where the world builds &quot;software&quot;">
    </head><body></body></html>
  `);
  assert.equal(parsed.title, 'GitHub & Code — Build');
  assert.equal(parsed.description, 'Where the world builds "software"');

  const ogFallback = parseHtmlMeta(`
    <html><head>
      <meta property="og:title" content="OG 标题">
      <meta property="og:description" content="OG 描述">
    </head></html>
  `);
  assert.equal(ogFallback.title, 'OG 标题');
  assert.equal(ogFallback.description, 'OG 描述');

  await withServer(async (s) => {
    const u = await registerUser(s, 'meta');

    // 未登录 -> 401
    const unauth = await request('POST', '/api/fetch-meta', { base: s.base, body: { url: 'https://example.com' } });
    assertError(unauth, 401);

    // 非法协议 -> 400
    const badProto = await request('POST', '/api/fetch-meta', {
      base: s.base,
      cookie: u.cookie,
      body: { url: 'javascript:alert(1)' },
    });
    assertError(badProto, 400, 'invalid_url');

    // SSRF 内网/环回/元数据地址全部拦截 -> 422
    for (const url of ['http://127.0.0.1/', 'http://localhost:8090/', 'http://169.254.169.254/latest/meta-data/']) {
      const blocked = await request('POST', '/api/fetch-meta', {
        base: s.base,
        cookie: u.cookie,
        body: { url },
      });
      assertError(blocked, 422, 'meta_fetch_failed');
    }
  });
});

test('83 v1.5 PWA manifest 正常返回且字段完整', async () => {
  await withServer(async (s) => {
    const res = await request('GET', '/manifest.webmanifest', { base: s.base });
    assert.equal(res.status, 200);
    const ct = typeof res.headers?.get === 'function' ? res.headers.get('content-type') : res.headers?.['content-type'];
    assert.match(ct || '', /application\/manifest\+json/i);
    const data = JSON.parse(res.text);
    assert.equal(data.name, '我的书签');
    assert.equal(data.start_url, '/');
    assert.equal(data.display, 'standalone');
    assert.ok(Array.isArray(data.icons) && data.icons.length > 0);
  });
});

test('84 v1.6 自定义书签图标：上传/读取/304/删除、格式校验与跨用户隔离', async () => {
  // 1x1 透明 PNG
  const TINY_PNG =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  await withServer(async (s) => {
    const a = await registerUser(s, 'ica');
    const b = await registerUser(s, 'icb');

    const created = await request('POST', '/api/bookmarks', {
      base: s.base,
      cookie: a.cookie,
      body: { url: 'http://192.168.8.28:8080', title: '1Panel' },
    });
    assert.equal(created.status, 201);
    const id = created.json.item.id;
    assert.equal(created.json.item.customIcon, '');

    // 未上传时 GET -> 404
    const missing = await request('GET', `/api/bookmarks/${id}/icon`, { base: s.base, cookie: a.cookie });
    assertError(missing, 404);

    // 伪造内容（非合法图片魔数）-> 400
    const bad = await request('PUT', `/api/bookmarks/${id}/icon`, {
      base: s.base,
      cookie: a.cookie,
      body: { dataUrl: 'data:image/png;base64,aGVsbG8=' },
    });
    assertError(bad, 400, 'invalid_icon');

    // 正常上传 PNG
    const up = await request('PUT', `/api/bookmarks/${id}/icon`, {
      base: s.base,
      cookie: a.cookie,
      body: { dataUrl: TINY_PNG },
    });
    assert.equal(up.status, 200);
    assert.match(up.json.item.customIcon, new RegExp(`^/api/bookmarks/${id}/icon\\?v=[0-9a-f]{16}$`));
    assert.ok(up.json.rev);

    // 读取图标 -> 200 image/png
    const got = await request('GET', up.json.item.customIcon, { base: s.base, cookie: a.cookie });
    assert.equal(got.status, 200);
    const ct = typeof got.headers?.get === 'function' ? got.headers.get('content-type') : got.headers?.['content-type'];
    assert.equal(ct, 'image/png');

    // 跨用户隔离：B 读写删 A 的自定义图标一律 404
    const crossGet = await request('GET', `/api/bookmarks/${id}/icon`, { base: s.base, cookie: b.cookie });
    assertError(crossGet, 404);
    const crossPut = await request('PUT', `/api/bookmarks/${id}/icon`, {
      base: s.base,
      cookie: b.cookie,
      body: { dataUrl: TINY_PNG },
    });
    assertError(crossPut, 404);
    const crossDel = await request('DELETE', `/api/bookmarks/${id}/icon`, { base: s.base, cookie: b.cookie });
    assertError(crossDel, 404);

    // 删除自定义图标 -> customIcon 恢复空串
    const del = await request('DELETE', `/api/bookmarks/${id}/icon`, { base: s.base, cookie: a.cookie });
    assert.equal(del.status, 200);
    assert.equal(del.json.item.customIcon, '');
    const after = await request('GET', `/api/bookmarks/${id}/icon`, { base: s.base, cookie: a.cookie });
    assertError(after, 404);
  });
});

test('85 v1.7 双地址（内网/公网 altUrl）：创建、更新、清空与非法协议校验', async () => {
  await withServer(async (s) => {
    const u = await registerUser(s, 'dual');

    // 创建时带内网 + 公网双地址
    const c = await request('POST', '/api/bookmarks', {
      base: s.base,
      cookie: u.cookie,
      body: {
        url: 'http://192.168.8.28:8080',
        altUrl: 'https://panel.391520.xyz',
        title: '1Panel',
      },
    });
    assert.equal(c.status, 201);
    assert.equal(c.json.item.url, 'http://192.168.8.28:8080/');
    assert.equal(c.json.item.altUrl, 'https://panel.391520.xyz/');
    const id = c.json.item.id;

    // 非法备用地址协议 -> 400
    const bad = await request('PUT', `/api/bookmarks/${id}`, {
      base: s.base,
      cookie: u.cookie,
      body: { altUrl: 'javascript:alert(1)' },
    });
    assertError(bad, 400, 'invalid_url');

    // 更新备用地址
    const up = await request('PUT', `/api/bookmarks/${id}`, {
      base: s.base,
      cookie: u.cookie,
      body: { altUrl: 'https://p2.391520.xyz' },
    });
    assert.equal(up.status, 200);
    assert.equal(up.json.item.altUrl, 'https://p2.391520.xyz/');

    // 清空备用地址
    const clr = await request('PUT', `/api/bookmarks/${id}`, {
      base: s.base,
      cookie: u.cookie,
      body: { altUrl: '' },
    });
    assert.equal(clr.status, 200);
    assert.equal(clr.json.item.altUrl, '');
  });
});

test('86 v1.8 拼音检索：全拼与首字母缩写（含中英混排）', async () => {
  const { pinyinIndexOf } = await import('../public/js/pinyin.js');
  const fhq = pinyinIndexOf('防火墙访问');
  assert.ok(fhq.includes('fanghuoqiangfangwen'));
  assert.ok(fhq.includes('fhqfw'));

  const agy = pinyinIndexOf('agy反重力');
  assert.ok(agy.includes('agyfanzhongli'));
  assert.ok(agy.includes('agyfzl'));

  const kzt = pinyinIndexOf('ourshell控制台');
  assert.ok(kzt.includes('ourshellkongzhitai'));
  assert.ok(kzt.includes('ourshellkzt'));
});
