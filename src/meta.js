// src/meta.js — 网页标题与描述抓取（复用了 favicon.js 的 SSRF 防护与跳转校验）
import { HttpError } from './http.js';
import { decodeEntities, parseAttributes, stripTags } from './htmlutil.js';
import { assertPublicHostname, fetchFollowing } from './favicon.js';

const META_TIMEOUT_MS = 5000;
const MAX_HTML_BYTES = 256 * 1024;
const MAX_TITLE_CHARS = 300;
const MAX_DESC_CHARS = 500;

function trimChars(str, max) {
  const clean = String(str ?? '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  return chars.length > max ? chars.slice(0, max).join('').trim() : clean;
}

/** 按响应头或 <meta charset> 选择解码器（兼容中文 GBK/GB18030 站点） */
function decodeHtml(buffer, contentType) {
  const ctMatch = /charset\s*=\s*["']?([A-Za-z0-9_-]+)/i.exec(String(contentType || ''));
  let charset = ctMatch ? ctMatch[1].toLowerCase() : '';
  if (!charset) {
    const latin = buffer.subarray(0, Math.min(buffer.length, 4096)).toString('latin1');
    const metaCharset =
      /<meta\b[^>]*\bcharset\s*=\s*["']?([A-Za-z0-9_-]+)/i.exec(latin) ||
      /<meta\b[^>]*content\s*=\s*["'][^"']*charset\s*=\s*([A-Za-z0-9_-]+)/i.exec(latin);
    if (metaCharset) charset = metaCharset[1].toLowerCase();
  }
  if (charset === 'gb2312' || charset === 'gbk' || charset === 'gb18030') {
    try {
      return new TextDecoder('gb18030', { fatal: false }).decode(buffer);
    } catch {
      /* fallback utf-8 */
    }
  }
  return buffer.toString('utf8');
}

/** 从 HTML 中提取 title 和 description */
export function parseHtmlMeta(html) {
  const headEnd = html.search(/<\/head\s*>/i);
  const head = headEnd >= 0 ? html.slice(0, headEnd + 7) : html.slice(0, 65536);

  let title = '';
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(head);
  if (titleMatch) title = stripTags(titleMatch[1]);

  let description = '';
  let ogTitle = '';
  let ogDesc = '';
  let twitterTitle = '';
  let twitterDesc = '';

  const metaRe = /<meta\b[^>]*>/gi;
  let match;
  while ((match = metaRe.exec(head)) !== null) {
    const attrs = parseAttributes(match[0]);
    const content = typeof attrs.CONTENT === 'string' ? decodeEntities(attrs.CONTENT).trim() : '';
    if (!content) continue;
    const name = String(attrs.NAME || '').toLowerCase().trim();
    const prop = String(attrs.PROPERTY || '').toLowerCase().trim();
    if (name === 'description' && !description) description = content;
    else if (prop === 'og:title' && !ogTitle) ogTitle = content;
    else if (prop === 'og:description' && !ogDesc) ogDesc = content;
    else if (name === 'twitter:title' && !twitterTitle) twitterTitle = content;
    else if (name === 'twitter:description' && !twitterDesc) twitterDesc = content;
  }

  return {
    title: trimChars(title || ogTitle || twitterTitle, MAX_TITLE_CHARS),
    description: trimChars(description || ogDesc || twitterDesc, MAX_DESC_CHARS),
  };
}

/** 读取最多 MAX_HTML_BYTES，遇到 </head> 提前结束，节省带宽与时间 */
async function readHeadCapped(res) {
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      const remaining = MAX_HTML_BYTES - total;
      if (buf.length >= remaining) {
        chunks.push(buf.subarray(0, remaining));
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        break;
      }
      chunks.push(buf);
      total += buf.length;
      // 粗检 </head> 提前收手
      if (total >= 512 && buf.toString('latin1').toLowerCase().includes('</head>')) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        break;
      }
    }
  } catch {
    /* 已读到的部分仍可尝试解析 */
  }
  return Buffer.concat(chunks);
}

/** 抓取网页标题与描述（带完整 SSRF 防护） */
export async function fetchPageMeta(targetUrl) {
  let parsed;
  try {
    parsed = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  } catch {
    throw new HttpError(400, 'invalid_url', '网址格式不正确');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'invalid_url', '只支持 http/https 网址');
  }

  try {
    await assertPublicHostname(parsed.hostname);
  } catch {
    throw new HttpError(422, 'meta_fetch_failed', '该地址不允许抓取');
  }

  let res;
  try {
    res = await fetchFollowing(
      parsed.href,
      'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
      META_TIMEOUT_MS,
    );
  } catch {
    throw new HttpError(422, 'meta_fetch_failed', '无法连接目标网站或请求超时');
  }

  if (!res.ok) {
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    throw new HttpError(422, 'meta_fetch_failed', `目标网站返回 HTTP ${res.status}`);
  }

  const contentType = String(res.headers.get('content-type') || '');
  if (contentType && !/text\/html|application\/xhtml\+xml|text\/plain/i.test(contentType)) {
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    throw new HttpError(422, 'meta_fetch_failed', '目标地址不是网页');
  }

  const buffer = await readHeadCapped(res);
  const html = decodeHtml(buffer, contentType);
  return parseHtmlMeta(html);
}
