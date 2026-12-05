#!/usr/bin/env node
// server.js — 书签站 HTTP 入口：配置装配、请求分发、静态托管、统一错误处理
// 环境变量：PORT(8090) / HOST(127.0.0.1) / DATA_DIR(/root/bookmarks/data) / PUBLIC_DIR
//           REGISTER_MODE(open|invite|closed) / CONFIG_FILE(默认 /root/bookmarks/config.json)
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createStore } from './src/db.js';
import { HttpError, clientIp, securityHeaders, sendJson } from './src/http.js';
import { SESSION_COOKIE, createLoginLimiter, parseCookies } from './src/auth.js';
import { DEFAULT_CONFIG_FILE, resolveRegisterMode } from './src/config.js';
import { matchRoute } from './src/api.js';
import { handleStatic } from './src/static.js';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));

async function route(req, res, app) {
  let parsedUrl;
  try {
    parsedUrl = new URL(req.url || '/', 'http://localhost');
  } catch {
    throw new HttpError(400, 'invalid_request', '请求地址不合法');
  }
  let pathname;
  try {
    pathname = decodeURIComponent(parsedUrl.pathname);
  } catch {
    throw new HttpError(400, 'invalid_request', '请求地址不合法');
  }

  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE] || '';
  const user = token ? app.store.getSessionUser(token) : null;
  const ctx = { app, req, res, url: parsedUrl, pathname, token, user, ip: clientIp(req), params: [] };

  const matched = matchRoute(req.method, pathname);
  if (matched) {
    ctx.params = matched.params;
    await matched.handler(ctx);
    return;
  }
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    throw new HttpError(404, 'not_found', '接口不存在');
  }
  handleStatic(ctx);
}

function handleRequest(req, res, app) {
  securityHeaders(res);
  route(req, res, app)
    .then(() => {
      if (!req.readableEnded) req.resume(); // 未读完的请求体直接丢弃
    })
    .catch((err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) {
        // 413 不强制关闭连接：readBody 已 resume 丢弃超大 body，让客户端完整读到错误响应
        sendJson(req, res, err.status, { error: { code: err.code, message: err.message } }, err.headers || {});
        return;
      }
      console.error('[bookmarks] 未捕获异常:', err);
      sendJson(req, res, 500, { error: { code: 'internal_error', message: '服务器内部错误' } });
    });
}

function describeModeSource(cfg) {
  switch (cfg.registerModeSource) {
    case 'env':
      return '环境变量 REGISTER_MODE';
    case 'file':
      return `配置文件 ${cfg.configFile}`;
    case 'options':
      return '启动参数';
    default:
      return '默认值';
  }
}

/** 创建应用：解析注册模式、建库、启动会话清理定时器，返回 http server */
export function createApp(options = {}) {
  const env = options.env || process.env;
  const resolved = options.registerMode
    ? {
        mode: options.registerMode,
        source: 'options',
        configFile: options.configFile || env.CONFIG_FILE || DEFAULT_CONFIG_FILE,
      }
    : resolveRegisterMode({ env, warn: (message) => console.error(message) });

  const cfg = {
    host: '127.0.0.1',
    port: 8090,
    dataDir: path.join(ROOT_DIR, 'data'),
    publicDir: path.join(ROOT_DIR, 'public'),
    loginMaxFails: 10,
    loginWindowMs: 60 * 1000,
    ...options,
    configFile: options.configFile || env.CONFIG_FILE || DEFAULT_CONFIG_FILE,
    registerMode: resolved.mode,
    registerModeSource: resolved.source,
  };
  delete cfg.env;

  const store = createStore(cfg.dataDir);
  store.deleteExpiredSessions(); // 启动时先清理一次过期会话
  const limiter = createLoginLimiter({ max: cfg.loginMaxFails, windowMs: cfg.loginWindowMs });
  const app = { cfg, store, limiter };

  app.server = http.createServer((req, res) => handleRequest(req, res, app));
  app.server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  const cleanupTimer = setInterval(() => {
    try {
      store.deleteExpiredSessions();
    } catch (err) {
      console.error('[bookmarks] 会话清理失败:', err.message);
    }
  }, 10 * 60 * 1000);
  cleanupTimer.unref();

  app.close = () => {
    clearInterval(cleanupTimer);
    try {
      app.server.close();
    } catch {
      /* 已关闭 */
    }
    try {
      store.close();
    } catch (err) {
      console.error('[bookmarks] 关闭数据库失败:', err.message);
    }
  };
  return app;
}

function parsePort(raw) {
  const port = Number.parseInt(String(raw ?? ''), 10);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 8090;
}

/** 按环境变量启动服务 */
export function start(env = process.env) {
  const app = createApp({
    env,
    host: env.HOST || '127.0.0.1',
    port: parsePort(env.PORT),
    dataDir: env.DATA_DIR || path.join(ROOT_DIR, 'data'),
    publicDir: env.PUBLIC_DIR || path.join(ROOT_DIR, 'public'),
  });

  app.server.listen(app.cfg.port, app.cfg.host, () => {
    console.error(
      `[bookmarks] 已启动 http://${app.cfg.host}:${app.cfg.port}（数据目录 ${app.cfg.dataDir}，` +
        `注册模式 ${app.cfg.registerMode}，来源：${describeModeSource(app.cfg)}）`,
    );
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`[bookmarks] 收到 ${signal}，正在关闭…`);
    app.close();
    setTimeout(() => process.exit(0), 300).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return app;
}

// 仅作为入口脚本运行时才监听端口（便于测试 import）
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  start();
}
