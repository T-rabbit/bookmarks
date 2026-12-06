// ==UserScript==
// @name         我的书签 - 内网图标抓取助手
// @namespace    https://nav.391520.xyz/
// @version      1.0.2
// @description  兼容脚本猫（ScriptCat）/ Tampermonkey / Violentmonkey：通过 GM_xmlhttpRequest 绕过 CORS 与 HTTPS→HTTP 混合内容限制，一键抓取内网书签图标。
// @author       T-rabbit
// @match        https://nav.391520.xyz/*
// @match        http://127.0.0.1:8090/*
// @match        http://localhost:8090/*
// @grant        GM_xmlhttpRequest
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // 标记助手已安装（写到共享 DOM 的 dataset，脚本猫/油猴沙箱均可穿透）
  document.documentElement.dataset.bmLanHelper = '1';

  function gmGet(url, responseType = 'arraybuffer', timeout = 5000) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        responseType,
        timeout,
        anonymous: false,
        onload(res) {
          if (res.status >= 200 && res.status < 300) resolve(res);
          else reject(new Error(`HTTP ${res.status}`));
        },
        onerror: () => reject(new Error('network_error')),
        ontimeout: () => reject(new Error('timeout')),
      });
    });
  }

  function detectImageMime(bytes, headerType) {
    if (!bytes || bytes.length < 4) return '';
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
      return 'image/webp';
    }
    if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) return 'image/x-icon';
    const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 256)).trimStart().toLowerCase();
    if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml';
    if (/^image\//i.test(headerType || '')) return String(headerType).split(';')[0].trim().toLowerCase();
    return '';
  }

  function bytesToBase64(bytes) {
    let bin = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(bin);
  }

  function parseHeaderContentType(headersStr) {
    const m = /^content-type\s*:\s*([^\r\n]+)/im.exec(String(headersStr || ''));
    return m ? m[1].trim() : '';
  }

  async function tryFetchImage(url) {
    const res = await gmGet(url, 'arraybuffer', 4500);
    let buf = res.response;
    if (buf instanceof Blob) buf = await buf.arrayBuffer();
    if (!(buf instanceof ArrayBuffer) || buf.byteLength === 0 || buf.byteLength > 512 * 1024) {
      throw new Error('invalid_size');
    }
    const bytes = new Uint8Array(buf);
    const mime = detectImageMime(bytes, parseHeaderContentType(res.responseHeaders));
    if (!mime) throw new Error('not_image');
    return `data:${mime};base64,${bytesToBase64(bytes)}`;
  }

  function extractIconHrefs(html, baseUrl) {
    const out = [];
    const linkRe = /<link\b[^>]*>/gi;
    let m;
    while ((m = linkRe.exec(html)) !== null) {
      const tag = m[0];
      const relMatch = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(tag);
      const rel = String((relMatch && (relMatch[1] || relMatch[2] || relMatch[3])) || '').toLowerCase();
      if (!rel.includes('icon')) continue;
      const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(tag);
      const href = String((hrefMatch && (hrefMatch[1] || hrefMatch[2] || hrefMatch[3])) || '').trim();
      if (!href || href.startsWith('data:')) continue;
      try {
        out.push(new URL(href, baseUrl).href);
      } catch {
        /* ignore */
      }
    }
    return out;
  }

  async function grabIconForUrl(targetUrl) {
    const parsed = new URL(targetUrl);
    const origin = parsed.origin;

    // 1) 先试常见静态路径
    const directCandidates = [`${origin}/favicon.ico`, `${origin}/favicon.png`, `${origin}/favicon.svg`];
    for (const candidate of directCandidates) {
      try {
        return await tryFetchImage(candidate);
      } catch {
        /* 继续尝试 */
      }
    }

    // 2) 再拉取目标页面 HTML，解析 <link rel="icon">（兼容 1Panel/AstrBot 等把图标放在子路径的应用）
    const htmlRes = await gmGet(targetUrl, 'text', 5000);
    const html = typeof htmlRes.responseText === 'string' ? htmlRes.responseText : '';
    const finalUrl = htmlRes.finalUrl || targetUrl;
    const hrefs = extractIconHrefs(html, finalUrl);
    for (const href of hrefs) {
      try {
        return await tryFetchImage(href);
      } catch {
        /* 继续尝试 */
      }
    }

    throw new Error('未在目标页面找到可用的图标');
  }

  function sendResult(payload) {
    const serialized = JSON.stringify(payload);
    // 同时向 document 和 window 派发，兼容新版与旧缓存前端以及脚本猫/油猴沙箱
    document.dispatchEvent(new CustomEvent('bm:fetch-lan-icon-result', { detail: serialized }));
    window.dispatchEvent(new CustomEvent('bm:fetch-lan-icon-result', { detail: payload }));
  }

  const handledIds = new Set();
  async function handleFetchEvent(event) {
    let detail = event && event.detail;
    if (typeof detail === 'string') {
      try {
        detail = JSON.parse(detail);
      } catch {
        return;
      }
    }
    const { id, url } = detail || {};
    if (!id || !url || handledIds.has(id)) return;
    handledIds.add(id);
    if (handledIds.size > 100) handledIds.clear();
    try {
      const dataUrl = await grabIconForUrl(url);
      sendResult({ id, ok: true, dataUrl });
    } catch (err) {
      sendResult({ id, ok: false, error: (err && err.message) || '抓取失败' });
    }
  }

  document.addEventListener('bm:fetch-lan-icon', handleFetchEvent);
  window.addEventListener('bm:fetch-lan-icon', handleFetchEvent);
})();
