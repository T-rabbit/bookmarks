// src/favicon.js — favicon 抓取与按 host 缓存
// 安全要点：只允许 http/https，禁止内网/环回/链路本地地址（含 DNS 解析结果），
// 3 秒超时、最多 3 次跳转、512KB 上限；缓存 30 天。
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { HttpError } from './http.js';
import { parseAttributes } from './htmlutil.js';

const TIMEOUT_MS = 3000;
const MAX_REDIRECTS = 3;
const MAX_BYTES = 512 * 1024;
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const USER_AGENT = 'BookmarksFaviconFetcher/1.0 (+https://nav.391520.xyz)';

function notFound() {
  return new HttpError(404, 'favicon_not_found', '未找到网站图标');
}

/** 判断 IP 是否属于内网/环回/链路本地/保留段 */
function isBlockedAddress(address) {
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // 组播/保留/广播
    return false;
  }
  if (net.isIPv6(address)) {
    const lower = address.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (/^fe[89ab]/.test(lower)) return true; // fe80::/10 链路本地
    if (/^f[cd]/.test(lower)) return true; // fc00::/7 唯一本地
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isBlockedAddress(mapped[1]);
    return false;
  }
  return true; // 无法识别一律拒绝
}

/** 校验主机名：字面量黑名单 + DNS 解析结果全部必须为公网地址 */
export async function assertPublicHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) throw notFound();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa')
  ) {
    throw notFound();
  }
  if (net.isIP(host)) {
    if (isBlockedAddress(host)) throw notFound();
    return;
  }
  let records;
  try {
    records = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch {
    throw notFound();
  }
  if (!records.length) throw notFound();
  for (const record of records) {
    if (isBlockedAddress(record.address)) throw notFound();
  }
}

/** 带大小上限地读取响应体 */
async function readBodyCapped(res) {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BYTES) {
    try {
      await res.body?.cancel();
    } catch {
      /* 忽略 */
    }
    throw notFound();
  }
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BYTES) {
      try {
        await reader.cancel();
      } catch {
        /* 忽略 */
      }
      throw notFound();
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/** 手动跟随跳转（每跳都重新校验目标主机），最多 3 次 */
export async function fetchFollowing(startUrl, accept, timeoutMs = TIMEOUT_MS) {
  let current = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const parsed = new URL(current);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw notFound();
    await assertPublicHostname(parsed.hostname);
    let res;
    try {
      res = await fetch(parsed, {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'user-agent': USER_AGENT, accept, 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' },
      });
    } catch {
      throw notFound();
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      try {
        await res.body?.cancel();
      } catch {
        /* 忽略 */
      }
      if (!location) throw notFound();
      current = new URL(location, parsed).href;
      continue;
    }
    return res;
  }
  throw notFound(); // 跳转次数超限
}

function looksLikeImage(buffer, contentType) {
  if (/^image\//i.test(contentType || '')) return true;
  if (buffer.length < 4) return false;
  if (buffer[0] === 0 && buffer[1] === 0 && buffer[2] === 1 && buffer[3] === 0) return true; // ICO
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return true; // PNG
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) return true; // GIF
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return true; // JPEG
  const head = buffer.subarray(0, 256).toString('utf8').trimStart().toLowerCase();
  return head.startsWith('<svg') || head.startsWith('<?xml');
}

function guessContentType(buffer, contentType) {
  const header = String(contentType || '').split(';')[0].trim();
  if (/^image\//i.test(header)) return header;
  if (buffer.length >= 4) {
    if (buffer[0] === 0x89 && buffer[1] === 0x50) return 'image/png';
    if (buffer[0] === 0x47 && buffer[1] === 0x49) return 'image/gif';
    if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
    if (buffer[0] === 0 && buffer[1] === 0 && buffer[2] === 1) return 'image/x-icon';
  }
  const head = buffer.subarray(0, 256).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<svg') || head.startsWith('<?xml')) return 'image/svg+xml';
  return 'application/octet-stream';
}

/** 从首页 HTML 里找 <link rel="icon|shortcut icon"> */
function extractIconHref(html, baseUrl) {
  const linkRe = /<link\b[^>]*>/gi;
  let match;
  while ((match = linkRe.exec(html)) !== null) {
    const attrs = parseAttributes(match[0]);
    const rel = String(attrs.REL || '').toLowerCase().split(/\s+/);
    if (!rel.includes('icon')) continue;
    if (!attrs.HREF) continue;
    try {
      return new URL(attrs.HREF, baseUrl).href;
    } catch {
      /* 试下一个 */
    }
  }
  return null;
}

function readCache(binPath, metaPath) {
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const buffer = fs.readFileSync(binPath);
    if (buffer.length === 0 || typeof meta.contentType !== 'string') return null;
    return { buffer, contentType: meta.contentType, fetchedAt: Number(meta.fetchedAt) || 0 };
  } catch {
    return null;
  }
}

/** 抓取图标：先 /favicon.ico，失败再解析首页 <link rel="icon"> */
async function download(parsed) {
  const origin = `https://${parsed.host}/`;

  let res = await fetchFollowing(new URL('/favicon.ico', origin).href, 'image/*,*/*;q=0.5');
  let buffer = Buffer.alloc(0);
  if (res.ok) buffer = await readBodyCapped(res);
  else {
    try {
      await res.body?.cancel();
    } catch {
      /* 忽略 */
    }
  }
  if (buffer.length && looksLikeImage(buffer, res.headers.get('content-type'))) {
    return { buffer, contentType: guessContentType(buffer, res.headers.get('content-type')) };
  }

  res = await fetchFollowing(origin, 'text/html,application/xhtml+xml');
  if (!res.ok) {
    try {
      await res.body?.cancel();
    } catch {
      /* 忽略 */
    }
    throw notFound();
  }
  const htmlBuffer = await readBodyCapped(res);
  const iconHref = extractIconHref(htmlBuffer.toString('utf8'), origin);
  if (!iconHref) throw notFound();

  const iconUrl = new URL(iconHref);
  if (iconUrl.protocol !== 'http:' && iconUrl.protocol !== 'https:') throw notFound();
  res = await fetchFollowing(iconHref, 'image/*,*/*;q=0.5');
  if (!res.ok) {
    try {
      await res.body?.cancel();
    } catch {
      /* 忽略 */
    }
    throw notFound();
  }
  buffer = await readBodyCapped(res);
  if (!buffer.length || !looksLikeImage(buffer, res.headers.get('content-type'))) throw notFound();
  return { buffer, contentType: guessContentType(buffer, res.headers.get('content-type')) };
}

/**
 * 取 favicon：命中 30 天缓存直接返回；抓取失败时回退旧缓存，再失败抛 404。
 * 返回 { buffer, contentType }。
 */
export async function fetchFavicon(targetUrl, dataDir) {
  let parsed;
  try {
    parsed = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  } catch {
    throw new HttpError(400, 'invalid_url', '网址格式不正确');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'invalid_url', '只支持 http/https 网址');
  }
  await assertPublicHostname(parsed.hostname);

  const host = parsed.hostname.toLowerCase();
  const cacheDir = path.join(path.resolve(dataDir), 'favicons');
  const key = crypto.createHash('sha256').update(host).digest('hex');
  const binPath = path.join(cacheDir, `${key}.bin`);
  const metaPath = path.join(cacheDir, `${key}.json`);

  const cached = readCache(binPath, metaPath);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return { buffer: cached.buffer, contentType: cached.contentType };
  }

  let fresh;
  try {
    fresh = await download(parsed);
  } catch (err) {
    if (cached) return { buffer: cached.buffer, contentType: cached.contentType };
    throw err instanceof HttpError ? err : notFound();
  }

  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(binPath, fresh.buffer);
    fs.writeFileSync(metaPath, JSON.stringify({ host, contentType: fresh.contentType, fetchedAt: Date.now() }));
  } catch (err) {
    console.error('[bookmarks] favicon 缓存写入失败:', err.message);
  }
  return fresh;
}
