/**
 * dom.js — DOM 小工具
 * 约定：任何用户数据只用 textContent / createTextNode 渲染，
 *      本文件不提供 innerHTML 相关 API（防 XSS）。
 */

import { faviconUrl } from './api.js';

/** 触屏设备（手机/平板）：主指针是手指 */
const COARSE_POINTER = '(pointer: coarse)';
export function isTouchDevice() {
  try {
    return window.matchMedia(COARSE_POINTER).matches;
  } catch {
    return false;
  }
}

/**
 * 聚焦文本输入框——**触屏设备上默认跳过**。
 * 原因：手机上把焦点塞进 input 会立刻弹出虚拟键盘，打开页面/弹窗就被键盘顶掉半个屏幕。
 * 桌面端（细指针）保持原来「打开就能直接打字」的行为。
 * @param {HTMLElement|null|undefined} node
 * @param {{force?: boolean}} [opts] force=true 时忽略触屏判断（用于用户主动操作后的聚焦）
 * @returns {boolean} 是否真的聚焦了
 */
export function focusInput(node, opts = {}) {
  if (!node || typeof node.focus !== 'function') return false;
  if (!opts.force && isTouchDevice()) return false;
  try {
    node.focus({ preventScroll: false });
  } catch {
    try {
      node.focus();
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * 创建元素
 * @param {string} tag
 * @param {Record<string, any>} [props]  class / text / dataset / style / onXxx / 其他属性
 * @param {...(Node|string|null|false|undefined|Array)} children
 */
export function el(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') {
      node.className = value;
    } else if (key === 'text') {
      node.textContent = String(value);
    } else if (key === 'dataset') {
      for (const [dk, dv] of Object.entries(value)) {
        if (dv !== null && dv !== undefined) node.dataset[dk] = String(dv);
      }
    } else if (key === 'style' && typeof value === 'object') {
      for (const [sk, sv] of Object.entries(value)) {
        if (sk.startsWith('--')) node.style.setProperty(sk, String(sv));
        else node.style[sk] = sv;
      }
    } else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === 'html') {
      throw new Error('禁止使用 html 属性拼字符串渲染，请使用 text / 子元素');
    } else if (value === true) {
      node.setAttribute(key, '');
    } else {
      node.setAttribute(key, String(value));
    }
  }
  append(node, children);
  return node;
}

function append(node, children) {
  for (const child of children.flat(3)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

/** 清空子节点（逐个子节点移除，不经过 HTML 解析器） */
export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

/** 设置纯文本（内部使用 textContent） */
export function setText(node, text) {
  node.textContent = text === null || text === undefined ? '' : String(text);
  return node;
}

/** 解析 hostname，失败返回空串 */
export function hostOf(url) {
  try {
    const u = new URL(String(url));
    return u.hostname.toLowerCase();
  } catch {
    const m = /^[a-z]+:\/\/([^/?#]+)/i.exec(String(url) || '');
    return m ? m[1].toLowerCase() : '';
  }
}

/** 展示用域名：去掉 www. */
export function prettyHost(url) {
  const host = hostOf(url);
  return host.replace(/^www\./, '');
}

/** 判断 URL 是否为内网/局域网地址（含 RFC1918 / CGNAT / localhost / .local / .lan） */
export function isLanUrl(url) {
  const host = hostOf(url).replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.lan') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa')
  ) {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale / CGNAT
    if (a === 169 && b === 254) return true;
    return false;
  }
  if (host === '::1' || /^f[cd]/i.test(host) || /^fe[89ab]/i.test(host)) return true;
  return false;
}

/** 解析书签的内网/公网双地址信息 */
export function resolveDualUrls(item) {
  const url = String((item && item.url) || '');
  const altUrl = String((item && item.altUrl) || '');
  if (!altUrl) {
    const lan = isLanUrl(url);
    return {
      hasDual: false,
      lanUrl: lan ? url : '',
      publicUrl: lan ? '' : url,
      isLanPublicPair: false,
    };
  }
  const urlIsLan = isLanUrl(url);
  const altIsLan = isLanUrl(altUrl);
  if (urlIsLan !== altIsLan) {
    return {
      hasDual: true,
      lanUrl: urlIsLan ? url : altUrl,
      publicUrl: urlIsLan ? altUrl : url,
      isLanPublicPair: true,
    };
  }
  return {
    hasDual: true,
    lanUrl: url,
    publicUrl: altUrl,
    isLanPublicPair: false,
  };
}

/** 稳定色相：同一域名永远同一个颜色 */
export function hueOf(seed) {
  const s = String(seed || '');
  let h = 0;
  for (let i = 0; i < s.length; i += 1) {
    h = (h * 31 + s.charCodeAt(i)) % 360;
  }
  return h;
}

/** 首字母（支持中文/emoji） */
export function letterOf(text, fallback = '?') {
  const chars = Array.from(String(text || '').trim());
  if (!chars.length) return fallback;
  const first = chars[0];
  return /[a-z]/i.test(first) ? first.toUpperCase() : first;
}

const FAILED_HOSTS = new Set();

/**
 * favicon 元素：图片加载成功才显示，失败/慢时用首字母色块兜底
 * @param {{url:string, title?:string}} item
 */
export function faviconFor(item) {
  const dual = resolveDualUrls(item);
  // 双地址且未设自定义图标时，优先用公网地址抓取 favicon（避免内网地址被服务端 SSRF 拦截）
  const iconSourceUrl = dual.isLanPublicPair && dual.publicUrl ? dual.publicUrl : item.url;
  const host = hostOf(iconSourceUrl);
  const letter = letterOf(item.title || hostOf(item.url) || host, '·');
  const wrap = el('span', {
    class: 'favicon',
    'aria-hidden': 'true',
    style: { '--h': String(hueOf(hostOf(item.url) || host)) },
  });
  wrap.append(el('span', { class: 'favicon-letter', text: letter }));

  const custom = typeof item.customIcon === 'string' ? item.customIcon.trim() : '';
  const useCustom = custom && (custom.startsWith('/api/') || custom.startsWith('data:image/'));
  if (!useCustom && (!host || FAILED_HOSTS.has(host))) return wrap;

  const img = el('img', {
    src: useCustom ? custom : faviconUrl(iconSourceUrl),
    alt: '',
    loading: 'lazy',
    decoding: 'async',
    referrerpolicy: 'no-referrer',
  });
  const fail = () => {
    if (!useCustom) FAILED_HOSTS.add(host);
    if (img.parentNode) img.remove();
  };
  img.addEventListener('load', () => {
    if (img.naturalWidth === 0) fail();
    else wrap.classList.add('has-img');
  });
  img.addEventListener('error', fail);
  wrap.append(img);
  return wrap;
}

/**
 * 校验/补全用户输入的网址
 * @returns {{ok:true, url:string} | {ok:false, error:string}}
 */
export function normalizeUrlInput(raw) {
  let value = String(raw || '').trim();
  if (!value) return { ok: false, error: '请填写网址' };
  if (value.length > 2048) return { ok: false, error: '网址太长了（最多 2048 个字符）' };

  // 显式写了协议
  const proto = /^([a-z][a-z0-9+.-]*):/i.exec(value);
  if (proto) {
    const scheme = proto[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
      return { ok: false, error: '只支持 http:// 或 https:// 开头的网址' };
    }
  } else if (value.startsWith('//')) {
    value = `https:${value}`;
  } else {
    value = `https://${value}`;
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, error: '网址格式不对，例如：https://example.com' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: '只支持 http:// 或 https:// 开头的网址' };
  }
  if (!parsed.hostname || !parsed.hostname.includes('.')) {
    if (parsed.hostname !== 'localhost') {
      return { ok: false, error: '网址格式不对，例如：https://example.com' };
    }
  }
  if (value.length > 2048) return { ok: false, error: '网址太长了（最多 2048 个字符）' };
  return { ok: true, url: parsed.href };
}

/** 只允许 http/https，渲染链接前最后一道检查 */
export function isHttpUrl(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** 复制文本：优先 Clipboard API，失败退回 textarea */
export async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 继续走兜底 */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/** 相对时间：刚刚 / 5 分钟前 / 3 天前 */
export function timeAgo(ms) {
  const t = Number(ms);
  if (!t) return '';
  const diff = Date.now() - t;
  if (diff < 60_000) return '刚刚';
  const min = Math.floor(diff / 60_000);
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day < 30) return `${day} 天前`;
  const month = Math.floor(day / 30);
  if (month < 12) return `${month} 个月前`;
  return `${Math.floor(month / 12)} 年前`;
}

/** 带千分位的数字 */
export function formatCount(n) {
  const num = Number(n) || 0;
  return num.toLocaleString('zh-CN');
}

/** 防抖 */
export function debounce(fn, wait = 120) {
  let timer = 0;
  const wrapped = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
  wrapped.cancel = () => clearTimeout(timer);
  return wrapped;
}
