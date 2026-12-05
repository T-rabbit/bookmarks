#!/usr/bin/env node
// 真实页面冒烟：检查 / 与 /login 返回 200（或登录页重定向），且页面引用的本地资源全部 200。
// 用法：node tests/smoke-pages.mjs [baseUrl]   （默认 http://127.0.0.1:8090）
//       QA_COOKIE="bm_session=..." 可带会话，用来检查登录后的主页面及其引用资源。
const base = (process.argv[2] || process.env.QA_BASE || 'http://127.0.0.1:8090').replace(/\/$/, '');
const COOKIE = process.env.QA_COOKIE || '';
const headers = COOKIE ? { cookie: COOKIE } : {};

const results = [];

function parseRefs(html, pagePath) {
  const refs = new Set();
  const re = /(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(html))) {
    const v = m[1].trim();
    if (!v) continue;
    if (/^(https?:)?\/\//i.test(v) || /^(data|javascript|mailto|tel):/i.test(v) || v.startsWith('#')) continue;
    if (v.startsWith('/')) refs.add(v);
    else {
      const dir = pagePath.replace(/[^/]*$/, '');
      refs.add(new URL(v, `http://x${dir}`).pathname);
    }
  }
  return [...refs];
}

async function checkPage(path) {
  const t0 = Date.now();
  let res;
  try {
    res = await fetch(base + path, { redirect: 'manual', headers: { accept: 'text/html', ...headers } });
  } catch (e) {
    results.push({ kind: 'page', path, status: `ERR ${e.message}`, ok: false, ms: Date.now() - t0 });
    return;
  }
  const text = await res.text();
  const ok = res.status === 200 || [301, 302, 303, 307, 308].includes(res.status);
  results.push({
    kind: 'page',
    path,
    status: res.status,
    location: res.headers.get('location') || '',
    ok,
    ms: Date.now() - t0,
    bytes: text.length,
  });
  if (res.status !== 200 || !/text\/html/i.test(res.headers.get('content-type') || '')) return;
  for (const ref of parseRefs(text, path)) {
    const t1 = Date.now();
    try {
      const r = await fetch(base + ref, { redirect: 'manual', headers });
      const body = Buffer.from(await r.arrayBuffer());
      const ct = r.headers.get('content-type') || '';
      const good = r.status === 200 && body.length > 0;
      results.push({ kind: 'asset', path: ref, status: r.status, ct, bytes: body.length, ok: good, ms: Date.now() - t1 });
    } catch (e) {
      results.push({ kind: 'asset', path: ref, status: `ERR ${e.message}`, ok: false, ms: Date.now() - t1 });
    }
  }
}

await checkPage('/');
await checkPage('/login');

const pad = (s, n) => String(s).padEnd(n);
console.log(`\n页面冒烟 @ ${base}\n`);
console.log(`${pad('类型', 7)}${pad('路径', 34)}${pad('状态', 8)}${pad('字节', 9)}结果`);
console.log('-'.repeat(78));
for (const r of results) {
  console.log(
    `${pad(r.kind, 7)}${pad(r.path, 34)}${pad(r.status, 8)}${pad(r.bytes ?? '-', 9)}${r.ok ? 'PASS' : 'FAIL'}`,
  );
}
const bad = results.filter((r) => !r.ok);
console.log(`\n合计 ${results.length} 项，失败 ${bad.length} 项`);
if (bad.length) {
  console.log('失败明细：');
  for (const b of bad) console.log(`  ✗ ${b.path} → ${b.status}${b.ct ? ` (${b.ct})` : ''}`);
}
process.exitCode = bad.length ? 1 : 0;
