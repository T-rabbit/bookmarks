// src/http.js — HTTP 输出工具：JSON/HTML/静态文件、请求体读取、统一安全响应头
import fs from 'node:fs';
import path from 'node:path';

/** 请求体上限（SPEC：导入请求体 ≤ 20MB） */
export const MAX_BODY_BYTES = 20 * 1024 * 1024;

/** HTML 页面基础 CSP（SPEC §6 安全要求） */
export const CSP_HTML = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'";

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
});

/** 业务错误：路由/校验层统一抛这个，由 server.js 转成 {"error":{code,message}} */
export class HttpError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.headers = headers; // 少数错误需要额外响应头（如 favicon 失败缓存 1 小时）
  }
}

/** 比较 If-None-Match 与当前 ETag（支持 W/ 前缀、逗号列表、*） */
export function etagMatches(ifNoneMatch, etag) {
  if (typeof ifNoneMatch !== 'string' || !ifNoneMatch) return false;
  const normalize = (value) => value.trim().replace(/^W\//, '');
  const target = normalize(etag);
  return ifNoneMatch.split(',').some((part) => {
    const value = normalize(part);
    return value === '*' || value === target;
  });
}

/** 304 Not Modified：无 body，只回缓存校验相关头 */
export function sendNotModified(req, res, extraHeaders = {}) {
  if (res.writableEnded) return;
  res.writeHead(304, { 'Cache-Control': 'no-cache', ...extraHeaders });
  res.end();
}

/** 所有响应都带的基础安全头 */
export function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
}

/** 发送 JSON（自动 no-store，避免缓存用户数据） */
export function sendJson(req, res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(body);
}

/** 无响应体的状态码（204 / 302 等） */
export function sendEmpty(req, res, status, extraHeaders = {}) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'Cache-Control': 'no-store', ...extraHeaders });
  res.end();
}

/** 发送二进制/文本（favicon、导出文件、静态资源） */
export function sendBuffer(req, res, status, buffer, contentType, extraHeaders = {}) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': buffer.length,
    'Cache-Control': 'no-cache',
    ...extraHeaders,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(buffer);
}

/** 发送 HTML（自动加 CSP） */
export function sendHtml(req, res, status, html, extraHeaders = {}) {
  sendBuffer(req, res, status, Buffer.from(html, 'utf8'), 'text/html; charset=utf-8', {
    'Content-Security-Policy': CSP_HTML,
    ...extraHeaders,
  });
}

/**
 * 读取请求体（有大小上限）。
 * 超限抛 413，读取失败抛 400；绝不把超大请求体缓存进内存。
 */
export function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      // 先丢弃超大请求体再回 413：否则客户端还在写就收到关闭/RST，fetch 会报 "fetch failed"
      req.resume();
      reject(new HttpError(413, 'payload_too_large', '请求体超过 20MB 限制'));
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        chunks.length = 0;
        reject(new HttpError(413, 'payload_too_large', '请求体超过 20MB 限制'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', () => {
      if (settled) return;
      settled = true;
      reject(new HttpError(400, 'bad_request', '读取请求体失败'));
    });
    req.on('aborted', () => {
      if (settled) return;
      settled = true;
      reject(new HttpError(400, 'bad_request', '请求被中断'));
    });
  });
}

/** 读取并解析 JSON 对象请求体 */
export async function readJsonBody(req, limit = MAX_BODY_BYTES) {
  const raw = await readBody(req, limit);
  if (raw.length === 0) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_json', '请求体不是合法的 JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid_json', '请求体必须是 JSON 对象');
  }
  return parsed;
}

/** 取客户端 IP（经反向代理时优先 X-Forwarded-For 的第一个地址） */
export function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

/** 静态文件发送：正确 Content-Type、no-cache + ETag/Last-Modified，支持 304 条件请求 */
export function sendStaticFile(req, res, filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    console.error('[bookmarks] 静态文件读取失败:', err.message);
    throw new HttpError(500, 'internal_error', '静态文件读取失败');
  }
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  // 内容指纹用「大小 + mtime」：发版/touch 即变化，且无需先读文件
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const lastModifiedMs = Math.floor(stat.mtimeMs / 1000) * 1000;
  const headers = {
    ETag: etag,
    'Last-Modified': new Date(lastModifiedMs).toUTCString(),
    'Cache-Control': 'no-cache',
  };
  if (contentType.startsWith('text/html')) headers['Content-Security-Policy'] = CSP_HTML;

  // If-None-Match 优先；没有该头时才看 If-Modified-Since（RFC 9110）
  const ifNoneMatch = req.headers['if-none-match'];
  let notModified = etagMatches(ifNoneMatch, etag);
  if (!notModified && !ifNoneMatch && typeof req.headers['if-modified-since'] === 'string') {
    const since = Date.parse(req.headers['if-modified-since']);
    if (Number.isFinite(since) && lastModifiedMs <= since) notModified = true;
  }
  if (notModified) {
    sendNotModified(req, res, headers);
    return;
  }

  let data;
  try {
    data = fs.readFileSync(filePath);
  } catch (err) {
    console.error('[bookmarks] 静态文件读取失败:', err.message);
    throw new HttpError(500, 'internal_error', '静态文件读取失败');
  }
  sendBuffer(req, res, 200, data, contentType, headers);
}
