// src/static.js — public/ 静态托管：/ → index.html，/login → login.html（缺失回退 index.html）
import fs from 'node:fs';
import path from 'node:path';

import { HttpError, sendBuffer, sendHtml, sendStaticFile } from './http.js';

const PLACEHOLDER_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>书签站</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
         font-family: system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
         background: #0f1115; color: #e6e8ee; }
  main { max-width: 32rem; padding: 2.5rem; text-align: center; }
  h1 { font-size: 1.5rem; margin: 0 0 .75rem; }
  p { line-height: 1.7; color: #a9b0c0; margin: .5rem 0; }
  code { background: #1b1f28; padding: .15rem .4rem; border-radius: .25rem; }
</style>
</head>
<body>
<main>
  <h1>书签站</h1>
  <p>前端页面还没就绪，后端 API 已经在运行。</p>
  <p>可以先用 <code>GET /api/auth/me</code> 自检；页面部署后会出现在这里。</p>
</main>
</body>
</html>
`;

/** 路径 → public/ 下的候选文件（按顺序尝试） */
function staticCandidates(pathname) {
  if (pathname === '/') return ['index.html'];
  if (pathname === '/login') return ['login.html', 'index.html'];
  const relative = pathname.replace(/^\/+/, '');
  if (!relative) return [];
  if (relative.split('/').some((segment) => segment.startsWith('.'))) return []; // 不暴露隐藏文件
  return [relative];
}

/** 把 public/ 下的相对路径解析为绝对路径，越界（../）返回 null */
function resolveInside(root, relative) {
  const resolved = path.resolve(root, relative);
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (resolved !== root && !resolved.startsWith(prefix)) return null;
  return resolved;
}

/** 静态资源处理：未登录访问主页面 → 302 /login；文件缺失 → 占位页（绝不 500） */
export function handleStatic(ctx) {
  const { req, res, pathname, user, app } = ctx;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new HttpError(405, 'method_not_allowed', '不支持的请求方法');
  }

  if (!user && (pathname === '/' || pathname === '/index.html')) {
    res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  for (const candidate of staticCandidates(pathname)) {
    const filePath = resolveInside(app.cfg.publicDir, candidate);
    if (!filePath) continue;
    try {
      if (fs.statSync(filePath).isFile()) {
        sendStaticFile(req, res, filePath);
        return;
      }
    } catch {
      /* 文件不存在，继续试下一个候选 */
    }
  }

  if (pathname === '/' || pathname === '/login') {
    sendHtml(req, res, 200, PLACEHOLDER_HTML);
    return;
  }
  sendBuffer(req, res, 404, Buffer.from('404 Not Found', 'utf8'), 'text/plain; charset=utf-8');
}
