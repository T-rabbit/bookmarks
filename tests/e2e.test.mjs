// 端到端接口测试（SPEC 第 8 节 1–10 条 + 若干加固用例）
// 运行：cd /root/bookmarks && node --test tests/
// 约定：每个用例独立起 server.js 子进程（127.0.0.1:8099）+ 独立临时 DATA_DIR。
import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BACKEND_READY,
  request,
  withServer,
  register,
  login,
  addBookmark,
  listBookmarks,
  normalize,
  assertError,
  truncate,
  sleep,
} from './lib/harness.mjs';

const NEED = { skip: BACKEND_READY ? false : 'server.js 未就绪（后端尚未提交），用例待运行' };

const PASS_A = 'passwordA1';
const PASS_B = 'passwordB1';

function uid(tag) {
  return `${tag}${Math.floor(Math.random() * 1e6)}`;
}

test('01 未登录：/api/bookmarks 与 /api/auth/me 返回 401，/ 引导登录', NEED, async () => {
  await withServer(async (s) => {
    for (const p of ['/api/bookmarks', '/api/auth/me', '/api/stats', '/api/tags']) {
      const r = await request('GET', p, { base: s.base });
      assertError(r, 401, 'unauthorized', `GET ${p}`);
    }
    const post = await request('POST', '/api/bookmarks', {
      base: s.base,
      body: { url: 'https://example.com' },
    });
    assertError(post, 401, 'unauthorized', 'POST /api/bookmarks 未登录');

    // 未登录访问 /：SPEC 要求“跳转登录页”
    const home = await request('GET', '/', { base: s.base, headers: { accept: 'text/html' } });
    const loc = home.headers.get('location') || '';
    const isRedirect = [301, 302, 303, 307, 308].includes(home.status);
    const redirectedToLogin = isRedirect && /\/login/.test(loc);
    const servedLogin = home.status === 200 && /(login|登录|注册)/.test(home.text);
    assert.ok(
      redirectedToLogin || servedLogin,
      `未登录访问 / 既没有跳转 /login 也没有下发登录页：HTTP ${home.status} location=${loc} body=${truncate(home.text, 200)}`,
    );
  });
});

test('02【隔离】A 的 3 条书签对 B 不可见；B 越权 PUT/DELETE/visit 均 404 且 A 数据一字不变', NEED, async () => {
  await withServer(async (s) => {
    const a = await register(s, uid('alice'), PASS_A);
    const b = await register(s, uid('bob'), PASS_B);

    for (const u of ['https://a-one.example.com/', 'https://a-two.example.com/', 'https://a-three.example.com/']) {
      await addBookmark(s, a.cookie, { url: u, title: `A ${u}`, tags: ['私有'] });
      await sleep(3);
    }
    const aBefore = await listBookmarks(s, a.cookie);
    assert.equal(aBefore.length, 3, 'A 应有 3 条');

    // B 的列表必须为空
    const bList = await listBookmarks(s, b.cookie);
    assert.deepEqual(bList, [], `B 看到了别人的书签：${truncate(JSON.stringify(bList))}`);

    const target = aBefore[0];
    const attempts = [
      ['PUT', `/api/bookmarks/${target.id}`, { title: 'PWNED-BY-B' }],
      ['PUT', `/api/bookmarks/${target.id}`, { is_favorite: true }],
      ['DELETE', `/api/bookmarks/${target.id}`, undefined],
      ['POST', `/api/bookmarks/${target.id}/visit`, undefined],
    ];
    for (const [method, path, body] of attempts) {
      const r = await request(method, path, { base: s.base, cookie: b.cookie, body });
      assertError(r, 404, null, `B 越权 ${method} ${path}`);
    }

    // A 的数据必须原封不动（且 B 的越权没有产生副作用）
    const aAfter = await listBookmarks(s, a.cookie);
    assert.deepEqual(aAfter, aBefore, 'B 越权操作后 A 的数据发生变化');
    assert.equal(aAfter[0].clickCount, 0, 'B 的 visit 不应给 A 的书签计数');
    assert.equal(aAfter[0].title, target.title, 'B 的 PUT 不应改到 A 的标题');
    assert.equal(aAfter[0].isFavorite, false, 'B 的 PUT 不应改到 A 的收藏');

    // 查询参数 / 请求体里塞 user id 也不能越权
    const byQuery = await request('GET', `/api/bookmarks?user_id=${a.user.id}&userId=${a.user.id}`, {
      base: s.base,
      cookie: b.cookie,
    });
    assert.equal(byQuery.status, 200);
    assert.deepEqual(byQuery.json.items, [], 'B 通过 query 参数看到了 A 的数据');

    const created = await request('POST', '/api/bookmarks', {
      base: s.base,
      cookie: b.cookie,
      body: { url: 'https://b-owned.example.com/', title: 'B 的书签', user_id: a.user.id, userId: a.user.id },
    });
    assert.equal(created.status, 201, truncate(created.text));
    const aFinal = await listBookmarks(s, a.cookie);
    assert.equal(aFinal.length, 3, 'B 建书签时伪造 user_id 导致 A 的列表变化');
    const bFinal = await listBookmarks(s, b.cookie);
    assert.equal(bFinal.length, 1, 'B 建的书签应归属 B 自己');
  });
});

test('03 URL 唯一性：同用户重复 → 409，不同用户同 URL 均可成功', NEED, async () => {
  await withServer(async (s) => {
    const a = await register(s, uid('alice'), PASS_A);
    const b = await register(s, uid('bob'), PASS_B);
    const url = 'https://dup.example.com/';

    const first = await request('POST', '/api/bookmarks', { base: s.base, cookie: a.cookie, body: { url } });
    assert.equal(first.status, 201, truncate(first.text));
    const again = await request('POST', '/api/bookmarks', { base: s.base, cookie: a.cookie, body: { url } });
    assertError(again, 409, null, 'A 重复添加同一 URL');

    const bFirst = await request('POST', '/api/bookmarks', { base: s.base, cookie: b.cookie, body: { url } });
    assert.equal(bFirst.status, 201, `不同用户应能添加同 URL，实际 ${bFirst.status} ${truncate(bFirst.text)}`);
    assert.equal((await listBookmarks(s, a.cookie)).length, 1);
    assert.equal((await listBookmarks(s, b.cookie)).length, 1);
  });
});

test('04 visit 计数 / 排序 / 标签计数 / 收藏', NEED, async () => {
  await withServer(async (s) => {
    const a = await register(s, uid('alice'), PASS_A);
    const b1 = await addBookmark(s, a.cookie, { url: 'https://one.example.com/', title: '一', tags: ['工具', '阅读'] });
    await sleep(4);
    const b2 = await addBookmark(s, a.cookie, { url: 'https://two.example.com/', title: '二', tags: ['工具'] });
    await sleep(4);
    const b3 = await addBookmark(s, a.cookie, { url: 'https://three.example.com/', title: '三', tags: ['新闻'] });

    const items = await listBookmarks(s, a.cookie);
    assert.deepEqual(
      items.map((i) => i.id),
      [b3.id, b2.id, b1.id],
      'GET /api/bookmarks 应按 createdAt DESC',
    );

    // visit 两次
    const v1 = await request('POST', `/api/bookmarks/${b1.id}/visit`, { base: s.base, cookie: a.cookie });
    assert.equal(v1.status, 200, truncate(v1.text));
    assert.equal(v1.json.item.clickCount, 1, 'visit 后 clickCount 应为 1');
    assert.ok(Number.isFinite(v1.json.item.lastClickedAt), 'visit 后 lastClickedAt 应更新');
    const v2 = await request('POST', `/api/bookmarks/${b1.id}/visit`, { base: s.base, cookie: a.cookie });
    assert.equal(v2.json.item.clickCount, 2, '第二次 visit 后 clickCount 应为 2');

    // 标签计数
    const tagsRes = await request('GET', '/api/tags', { base: s.base, cookie: a.cookie });
    assert.equal(tagsRes.status, 200, truncate(tagsRes.text));
    const counts = Object.fromEntries(tagsRes.json.tags.map((t) => [t.name, t.count]));
    assert.equal(counts['工具'], 2, `标签计数错误：${truncate(JSON.stringify(tagsRes.json.tags))}`);
    assert.equal(counts['阅读'], 1);
    assert.equal(counts['新闻'], 1);
    const ordered = tagsRes.json.tags.map((t) => t.count);
    assert.deepEqual(ordered, [...ordered].sort((x, y) => y - x), '标签应按 count 降序');

    // 收藏
    const fav = await request('PUT', `/api/bookmarks/${b2.id}`, {
      base: s.base,
      cookie: a.cookie,
      body: { is_favorite: true },
    });
    assert.equal(fav.status, 200, truncate(fav.text));
    assert.equal(fav.json.item.isFavorite, true, '收藏后 isFavorite 应为 true');
    const afterFav = await listBookmarks(s, a.cookie);
    assert.equal(afterFav.find((i) => i.id === b2.id).isFavorite, true, '列表里的收藏状态未持久化');

    // tags 数组去重（'A' 与 'a' 视为重复）
    const dedupe = await request('PUT', `/api/bookmarks/${b3.id}`, {
      base: s.base,
      cookie: a.cookie,
      body: { tags: ['A', 'a', 'b'] },
    });
    assert.equal(dedupe.status, 200, truncate(dedupe.text));
    const tagArr = dedupe.json.item.tags;
    const lower = tagArr.map((t) => String(t).toLowerCase());
    assert.equal(new Set(lower).size, lower.length, `tags 未去重：${JSON.stringify(tagArr)}`);
  });
});

test('05 导入 Chrome HTML（嵌套文件夹/实体转义/伪协议/重复）导入与跳过计数正确', NEED, async () => {
  await withServer(async (s) => {
    const a = await register(s, uid('alice'), PASS_A);
    const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
    <DT><H3 ADD_DATE="1700000000" LAST_MODIFIED="1700000100" PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>
    <DL><p>
        <DT><A HREF="https://example.com/" ADD_DATE="1700000001" ICON="data:image/png;base64,AAA">Example</A>
        <DT><H3 ADD_DATE="1700000002">嵌套文件夹</H3>
        <DL><p>
            <DT><A HREF="https://news.ycombinator.com/" ADD_DATE="1700000003">Hacker News</A>
            <DT><A HREF="https://developer.mozilla.org/zh-CN/" ADD_DATE="1700000004" TAGS="文档,前端">Tom &amp; Jerry &lt;文档&gt;</A>
            <DD>这是描述 &amp; 更多
            <DT><A HREF="javascript:alert(1)" ADD_DATE="1700000005">伪协议</A>
            <DT><A HREF="place:sort=8&amp;maxResults=10" ADD_DATE="1700000006">place 伪协议</A>
        </DL><p>
    </DL><p>
    <DT><A HREF="https://example.com/" ADD_DATE="1700000007">重复 URL</A>
</DL><p>`;

    const imp = await request('POST', '/api/import', {
      base: s.base,
      cookie: a.cookie,
      body: { format: 'html', data: html },
    });
    assert.equal(imp.status, 200, truncate(imp.text));
    assert.equal(imp.json.imported, 3, `imported 应为 3：${truncate(imp.text)}`);
    assert.equal(imp.json.skipped, 3, `skipped 应为 3（javascript/place/重复）：${truncate(imp.text)}`);

    const items = await listBookmarks(s, a.cookie);
    assert.equal(items.length, 3, `导入后应有 3 条，实际 ${items.length}`);
    const mdn = items.find((i) => i.url.includes('developer.mozilla.org'));
    assert.ok(mdn, '缺少 MDN 书签');
    assert.equal(mdn.title, 'Tom & Jerry <文档>', `HTML 实体未解码：${mdn.title}`);
    assert.deepEqual((mdn.tags || []).map(String).sort(), ['前端', '文档'].sort(), `TAGS 未解析：${JSON.stringify(mdn.tags)}`);

    // 重复导入：全部 skipped
    const imp2 = await request('POST', '/api/import', {
      base: s.base,
      cookie: a.cookie,
      body: { format: 'html', data: html },
    });
    assert.equal(imp2.status, 200, truncate(imp2.text));
    assert.equal(imp2.json.imported, 0, `重复导入 imported 应为 0：${truncate(imp2.text)}`);
    assert.equal(imp2.json.skipped, 6, `重复导入 skipped 应为 6：${truncate(imp2.text)}`);
    assert.equal((await listBookmarks(s, a.cookie)).length, 3, '重复导入不应新增数据');
  });
});

test('06 导出 HTML/JSON 再导入给新用户 → 数据一致', NEED, async () => {
  await withServer(async (s) => {
    const a = await register(s, uid('alice'), PASS_A);
    await addBookmark(s, a.cookie, {
      url: 'https://a.example.com/',
      title: '标题 A & <b>',
      description: '描述 "引号" & 符号',
      tags: ['工具', '阅读'],
    });
    await addBookmark(s, a.cookie, { url: 'https://b.example.com/', title: '标题 B', tags: ['新闻'] });
    await addBookmark(s, a.cookie, { url: 'https://c.example.com/', title: '标题 C', is_favorite: true });
    const aItems = await listBookmarks(s, a.cookie);

    const expHtml = await request('GET', '/api/export?format=html', { base: s.base, cookie: a.cookie });
    assert.equal(expHtml.status, 200, truncate(expHtml.text));
    assert.match(
      String(expHtml.headers.get('content-disposition') || ''),
      /attachment/i,
      `导出缺少 Content-Disposition: attachment（${expHtml.headers.get('content-disposition')}）`,
    );
    assert.match(String(expHtml.headers.get('content-type') || ''), /text\/html/i, 'HTML 导出 Content-Type 应为 text/html');

    const c = await register(s, uid('carol'), 'passwordC1');
    const impC = await request('POST', '/api/import', {
      base: s.base,
      cookie: c.cookie,
      body: { format: 'html', data: expHtml.text },
    });
    assert.equal(impC.status, 200, truncate(impC.text));
    assert.equal(impC.json.imported, 3, `HTML 往返 imported 应为 3：${truncate(impC.text)}`);
    const cItems = await listBookmarks(s, c.cookie);
    assert.deepEqual(
      cItems.map((i) => i.url).sort(),
      aItems.map((i) => i.url).sort(),
      'HTML 往返后 URL 集合不一致',
    );
    assert.deepEqual(
      cItems.map((i) => i.title).sort(),
      aItems.map((i) => i.title).sort(),
      'HTML 往返后标题集合不一致（实体转义/反转义有误）',
    );

    // JSON 往返
    const expJson = await request('GET', '/api/export?format=json', { base: s.base, cookie: a.cookie });
    assert.equal(expJson.status, 200, truncate(expJson.text));
    assert.match(String(expJson.headers.get('content-disposition') || ''), /attachment/i, 'JSON 导出缺少 Content-Disposition');
    assert.ok(
      !/"(user_?id|userId|pass_?hash|passHash)"\s*:/.test(expJson.text),
      'JSON 导出里出现了 user_id / pass_hash 等敏感字段',
    );
    const d = await register(s, uid('dave'), 'passwordD1');
    const impD = await request('POST', '/api/import', {
      base: s.base,
      cookie: d.cookie,
      body: { format: 'json', data: expJson.text },
    });
    assert.equal(impD.status, 200, truncate(impD.text));
    assert.equal(impD.json.imported, 3, `JSON 往返 imported 应为 3：${truncate(impD.text)}`);
    const dItems = await listBookmarks(s, d.cookie);
    assert.deepEqual(
      dItems.map(normalize).sort((x, y) => x.url.localeCompare(y.url)),
      aItems.map(normalize).sort((x, y) => x.url.localeCompare(y.url)),
      'JSON 往返后数据不一致',
    );
  });
});

test('07 XSS：title 原样存取（API 不做 HTML 拼接/转义）', NEED, async () => {
  await withServer(async (s) => {
    const a = await register(s, uid('alice'), PASS_A);
    const payload = '<img src=x onerror=alert(1)>';
    const created = await addBookmark(s, a.cookie, { url: 'https://xss.example.com/', title: payload });
    assert.equal(created.title, payload, '创建响应里的 title 被改写（API 不应转义）');

    const items = await listBookmarks(s, a.cookie);
    const got = items.find((i) => i.id === created.id);
    assert.equal(got.title, payload, `GET /api/bookmarks 返回的 title 不是原样字符串：${got.title}`);

    // 导出 HTML 时必须是转义后的（否则导出的文件本身可执行脚本）
    const exp = await request('GET', '/api/export?format=html', { base: s.base, cookie: a.cookie });
    assert.equal(exp.status, 200);
    assert.ok(
      exp.text.includes('&lt;img'),
      `HTML 导出未转义 < >（应出现 &lt;img）：${truncate(exp.text, 600)}`,
    );
    assert.ok(
      !/<a[^>]*>\s*<img src=x onerror=alert\(1\)>/i.test(exp.text),
      'HTML 导出把恶意 title 原样拼进了 <A> 标签内',
    );

    // 前端渲染必须以 textContent 为主：由 tests/xss-static.test.mjs 扫描 public/ 静态审查
  });
});

test('08 参数校验：非数字 id / 超长 / file:// / 非法 JSON → 4xx 不 500', NEED, async () => {
  await withServer(async (s) => {
    const a = await register(s, uid('alice'), PASS_A);

    assertError(await request('PUT', '/api/bookmarks/abc', { base: s.base, cookie: a.cookie, body: { title: 'x' } }), 400, null, 'PUT /api/bookmarks/abc');

    const notFound = await request('PUT', '/api/bookmarks/9999999', { base: s.base, cookie: a.cookie, body: { title: 'x' } });
    assertError(notFound, 404, null, 'PUT 不存在的数字 id');

    const longUrl = `https://example.com/${'a'.repeat(2100)}`;
    assertError(
      await request('POST', '/api/bookmarks', { base: s.base, cookie: a.cookie, body: { url: longUrl } }),
      400,
      null,
      '超长 url(>2048)',
    );

    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,<script>alert(1)</script>']) {
      assertError(
        await request('POST', '/api/bookmarks', { base: s.base, cookie: a.cookie, body: { url } }),
        400,
        null,
        `非法协议 ${url}`,
      );
    }

    const badJson = await request('POST', '/api/bookmarks', {
      base: s.base,
      cookie: a.cookie,
      raw: '{"url": "https://example.com/", ',
      headers: { 'content-type': 'application/json' },
    });
    assertError(badJson, 400, null, '非法 JSON 请求体');

    const noUrl = await request('POST', '/api/bookmarks', { base: s.base, cookie: a.cookie, body: { title: '无 url' } });
    assertError(noUrl, 400, null, '缺少 url');

    // 自动补 https://
    const auto = await request('POST', '/api/bookmarks', {
      base: s.base,
      cookie: a.cookie,
      body: { url: 'auto-scheme.example.com' },
    });
    assert.equal(auto.status, 201, truncate(auto.text));
    assert.match(auto.json.item.url, /^https:\/\/auto-scheme\.example\.com/, `未自动补 https://：${auto.json.item.url}`);

    // 非数字 id 的 DELETE 不能 500，也不能误删
    const delBad = await request('DELETE', '/api/bookmarks/abc', { base: s.base, cookie: a.cookie });
    assert.ok([400, 404].includes(delBad.status), `DELETE /api/bookmarks/abc 期望 400/404，实际 ${delBad.status}`);

    // 超长 title / description：不能 500（400 或按上限截断均可）
    const t = await request('POST', '/api/bookmarks', {
      base: s.base,
      cookie: a.cookie,
      body: { url: 'https://long-title.example.com/', title: 'x'.repeat(400) },
    });
    assert.notEqual(t.status, 500, `超长 title 触发 500：${truncate(t.text)}`);
    assert.ok([201, 400].includes(t.status), `超长 title 期望 201/400，实际 ${t.status}`);

    // 所有响应都不允许出现 5xx
    for (const r of [badJson, noUrl, delBad, t]) {
      assert.ok(r.status < 500, `出现 5xx：${r.status} ${truncate(r.text)}`);
    }
  });
});

test('09 favicon SSRF 防护：内网/环回/云元数据地址一律 404', NEED, async () => {
  await withServer(async (s) => {
    const a = await register(s, uid('alice'), PASS_A);
    const blocked = [
      'http://127.0.0.1:7888/',
      'http://localhost/',
      'http://127.0.0.1/',
      'http://10.0.0.5/favicon.ico',
      'http://172.16.3.4/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/',
      'http://0.0.0.0:7888/',
      'file:///etc/passwd',
      'http://2130706433/', // 127.0.0.1 的十进制写法
    ];
    for (const u of blocked) {
      const r = await request('GET', `/api/favicon?u=${encodeURIComponent(u)}`, { base: s.base, cookie: a.cookie });
      assert.ok(
        r.status === 404 || r.status === 400,
        `favicon 未拦截 ${u}：HTTP ${r.status}，返回 ${r.buf.length}B`,
      );
      assert.ok(r.buf.length < 4096, `favicon 对 ${u} 返回了可疑的大响应体（${r.buf.length}B）`);
    }

    // 正常公网地址：200 + 图片 Content-Type。
    // 先探测候选站点是否真有 favicon（example.com 本身没有 /favicon.ico，404 是正确行为，
    // 不能拿它当正例），一个可达的都没有时记为环境跳过。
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
        /* 该站点不可达，换下一个 */
      }
    }
    if (!target) {
      console.log('   [环境跳过] 外网无可用 favicon 源，favicon 正例未验证（内网拦截用例已通过）');
      return;
    }
    const ok = await request('GET', `/api/favicon?u=${encodeURIComponent(target)}`, {
      base: s.base,
      cookie: a.cookie,
    });
    assert.equal(ok.status, 200, `${target} 有 /favicon.ico，但代理返回 ${ok.status} ${truncate(ok.text, 200)}`);
    const ct = String(ok.headers.get('content-type') || '');
    assert.match(ct, /^image\//i, `favicon 200 但 Content-Type 不是图片：${ct}`);
    assert.ok(ok.buf.length > 0, 'favicon 200 但响应体为空');

    // 二次请求应命中磁盘缓存（data/favicons/<sha256(host)>.bin），且内容一致
    const again = await request('GET', `/api/favicon?u=${encodeURIComponent(target)}`, {
      base: s.base,
      cookie: a.cookie,
    });
    assert.equal(again.status, 200, `favicon 第二次请求失败：${again.status}`);
    assert.equal(again.buf.length, ok.buf.length, 'favicon 两次响应字节数不一致（缓存异常）');
  });
});

test('10 登录限速：同 IP 连续错密码 → 429；窗口过后正确密码仍可登录', NEED, async () => {
  await withServer(async (s) => {
    const u = uid('ratelimit');
    await register(s, u, PASS_A);
    // 先确认正常登录可用
    const okLogin = await login(s, u, PASS_A);
    assert.equal(okLogin.res.status, 200, truncate(okLogin.res.text));

    const statuses = [];
    for (let i = 1; i <= 11; i++) {
      const r = await request('POST', '/api/auth/login', {
        base: s.base,
        body: { name: u, pass: `wrong-pass-${i}` },
      });
      statuses.push(r.status);
      if (r.status === 429) break;
    }
    assert.ok(
      statuses.includes(429),
      `连续错误密码 11 次没有出现 429（状态序列 ${statuses.join(',')}）；SPEC 第 5 节要求同 IP 10 次/分钟失败后 429`,
    );
    const first429 = statuses.indexOf(429) + 1;
    assert.ok(first429 >= 10, `429 出现过早（第 ${first429} 次），限速阈值与 SPEC 的 10 次/分钟不符`);

    // 限速窗口过后正确密码必须还能登录（避免把站长永久锁死）
    let finalStatus = 0;
    let waited = 0;
    for (let attempt = 0; attempt < 14; attempt++) {
      const r = await request('POST', '/api/auth/login', { base: s.base, body: { name: u, pass: PASS_A } });
      finalStatus = r.status;
      if (r.status === 200) break;
      await sleep(5000);
      waited += 5;
    }
    assert.equal(
      finalStatus,
      200,
      `限速窗口内正确密码一直 429（已等待 ${waited}s），登录被永久锁死；SPEC 第 8.10 条要求正确密码仍能登录`,
    );
  });
});

test('11 会话 Cookie 属性与登出', NEED, async () => {
  await withServer(async (s) => {
    const name = uid('sess');
    const reg = await request('POST', '/api/auth/register', { base: s.base, body: { name, pass: PASS_A } });
    assert.equal(reg.status, 200, truncate(reg.text));
    const setCookie = reg.setCookies.join('\n');
    assert.match(setCookie, /HttpOnly/i, `Set-Cookie 缺少 HttpOnly：${setCookie}`);
    assert.match(setCookie, /Path=\//i, `Set-Cookie 缺少 Path=/：${setCookie}`);
    assert.match(setCookie, /SameSite=Lax/i, `Set-Cookie 缺少 SameSite=Lax：${setCookie}`);
    assert.match(setCookie, /Max-Age=2592000/i, `Set-Cookie 缺少 Max-Age=2592000：${setCookie}`);

    const me = await request('GET', '/api/auth/me', { base: s.base, cookie: reg.cookie });
    assert.equal(me.status, 200, truncate(me.text));
    assert.equal(me.json.user.name, name);
    assert.equal(typeof me.json.user.isOwner, 'boolean', 'user.isOwner 缺失');

    // HTTPS（经反代 X-Forwarded-Proto）应带 Secure
    const secure = await request('POST', '/api/auth/login', {
      base: s.base,
      body: { name, pass: PASS_A },
      headers: { 'x-forwarded-proto': 'https' },
    });
    if (secure.status === 200) {
      assert.match(secure.setCookies.join('\n'), /Secure/i, 'HTTPS 请求下 Set-Cookie 缺少 Secure');
    }

    const out = await request('POST', '/api/auth/logout', { base: s.base, cookie: reg.cookie });
    assert.equal(out.status, 204, `登出应返回 204，实际 ${out.status} ${truncate(out.text)}`);
    const after = await request('GET', '/api/auth/me', { base: s.base, cookie: reg.cookie });
    assertError(after, 401, 'unauthorized', '登出后 /api/auth/me');
  });
});

test('12 注册/登录校验与统计接口的用户维度', NEED, async () => {
  await withServer(async (s) => {
    const name = uid('owner');
    const first = await register(s, name, PASS_A);
    assert.equal(first.user.isOwner, true, '第一个注册用户应为 isOwner:true');

    // 重复用户名
    assertError(
      await request('POST', '/api/auth/register', { base: s.base, body: { name, pass: PASS_A } }),
      409,
      null,
      '重复用户名注册',
    );
    // 短密码 / 短用户名
    assertError(
      await request('POST', '/api/auth/register', { base: s.base, body: { name: uid('u'), pass: '123' } }),
      400,
      null,
      '密码 <8 位',
    );
    assertError(
      await request('POST', '/api/auth/register', { base: s.base, body: { name: 'ab', pass: PASS_A } }),
      400,
      null,
      '用户名 <3 位',
    );

    const second = await register(s, uid('second'), PASS_B);
    assert.equal(second.user.isOwner, false, '第二个注册用户不应是 isOwner');

    // 统计接口不应泄露别人的书签数
    await addBookmark(s, first.cookie, { url: 'https://only-a.example.com/' });
    const stA = await request('GET', '/api/stats', { base: s.base, cookie: first.cookie });
    const stB = await request('GET', '/api/stats', { base: s.base, cookie: second.cookie });
    assert.equal(stA.status, 200, truncate(stA.text));
    assert.equal(stB.status, 200, truncate(stB.text));
    assert.equal(stA.json.total, 1, `A 的 total 应为 1，实际 ${stA.json.total}`);
    assert.equal(stB.json.total, 0, `B 的 total 泄漏了别人的数据：${stB.json.total}`);
    assert.equal(stB.json.clicks, 0, `B 的 clicks 泄漏了别人的数据：${stB.json.clicks}`);
    assert.equal(typeof stA.json.users, 'number', 'stats.users 缺失');
  });
});

test('14 容量限制：>20MB 请求体 → 413；单次导入 >5000 条 → 400', NEED, async () => {
  await withServer(async (s) => {
    const a = await register(s, uid('bulk'), PASS_A);

    // 413：用「声明 content-length 21MB、实际只发 1KB」的方式触发，
    // 服务端应在读取前就按 content-length 拒绝 —— 确定性好，不受并行测试负载影响
    // （早期用 fetch 真发 21MB 时，服务端提前 close 会让客户端报 "fetch failed"，属测试侧抖动）
    const declaredSize = 21 * 1024 * 1024;
    const huge = await new Promise((resolve) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: s.port,
          path: '/api/import',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: a.cookie,
            'content-length': String(declaredSize),
          },
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (d) => (body += d));
          res.on('end', () => resolve({ status: res.statusCode, body }));
          res.on('error', (err) => resolve({ error: err.message }));
        },
      );
      req.on('error', (err) => resolve({ error: err.message }));
      req.write('{"format":"html","data":"'); // 只发一小段，服务端不应等收完
      setTimeout(() => {
        try {
          req.destroy();
        } catch {}
      }, 3000);
    });
    assert.ok(!huge.error, `21MB 声明请求未拿到响应（${huge.error}）`);
    assert.equal(huge.status, 413, `>20MB 请求体期望 413，实际 ${huge.status} ${truncate(huge.body)}`);
    assert.equal(JSON.parse(huge.body).error.code, 'payload_too_large');

    const tooMany = Array.from({ length: 5001 }, (_, i) => ({ url: `https://bulk${i}.example.com/` }));
    const r2 = await request('POST', '/api/import', {
      base: s.base,
      cookie: a.cookie,
      body: { format: 'json', data: JSON.stringify({ bookmarks: tooMany }) },
    });
    assertError(r2, 400, 'too_many_items', '导入 5001 条');

    const exactly = tooMany.slice(0, 5000);
    const r3 = await request('POST', '/api/import', {
      base: s.base,
      cookie: a.cookie,
      body: { format: 'json', data: JSON.stringify({ bookmarks: exactly }) },
    });
    assert.equal(r3.status, 200, truncate(r3.text));
    assert.equal(r3.json.imported, 5000, `恰好 5000 条应全部导入：${truncate(r3.text)}`);
  });
});

test('15 静态资源越权与路径穿越：public 外文件一律 404', NEED, async () => {
  await withServer(async (s) => {
    const paths = [
      '/../server.js',
      '/%2e%2e/server.js',
      '/..%2fserver.js',
      '/data/app.db',
      '/%2e%2e%2f%2e%2e%2fetc/passwd',
      '/.env',
      '/public/../server.js',
      '/src/db.js',
    ];
    for (const p of paths) {
      const r = await request('GET', p, { base: s.base, headers: { accept: '*/*' } });
      assert.equal(r.status, 404, `${p} 期望 404，实际 ${r.status}（${truncate(r.text, 120)}）`);
      assert.ok(
        !r.text.includes('createApp') && !r.text.includes('SQLite') && !r.text.includes('root:'),
        `${p} 泄漏了 public 之外的文件内容`,
      );
    }
    // 未登录也能拿静态资源（这是规格允许的），但不能拿到 API 数据
    const css = await request('GET', '/style.css', { base: s.base, headers: { accept: 'text/css' } });
    assert.ok([200, 404].includes(css.status), `静态资源返回异常：${css.status}`);
    assertError(await request('GET', '/api/unknown', { base: s.base }), 404, 'not_found', '不存在的 API');
    assertError(await request('OPTIONS', '/api/bookmarks', { base: s.base }), 405, 'method_not_allowed', 'OPTIONS');
  });
});
