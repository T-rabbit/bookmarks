/**
 * api.js — 后端 API 封装
 * 契约来源：/root/bookmarks/SPEC.md 第 6 节。
 * 统一错误结构 {error:{code,message}}；401 默认跳登录页。
 */

export class ApiError extends Error {
  constructor(status, code, message, body) {
    super(message || '请求失败');
    this.name = 'ApiError';
    this.status = status;
    this.code = code || 'http_error';
    this.body = body || null;
  }
}

/** 登录页地址（带上回跳地址，登录成功后回到原页面） */
export function loginUrl() {
  const next = location.pathname + location.search;
  return `/login?next=${encodeURIComponent(next === '/' ? '/' : next)}`;
}

/** 跳登录页（保留当前地址） */
export function goLogin() {
  location.replace(loginUrl());
}

function isAuthPath(path) {
  return path.startsWith('/api/auth/');
}

/**
 * 最近一次响应带来的数据指纹（rev）。
 * 后端 v1.2 的读/写响应都会带 `rev` 字段或 `ETag` 头，前端写完就地对齐本地缓存，
 * 不需要再回拉一次全量数据。
 */
export const apiMeta = { rev: '' };

/** `W/"abc="` → `abc=`（去掉弱校验前缀与引号） */
function etagToRev(value) {
  if (!value) return '';
  return String(value).trim().replace(/^W\//, '').replace(/^"|"$/g, '');
}

/**
 * @param {string} path
 * @param {{method?:string, body?:any, authRedirect?:boolean}} [opts]
 */
async function request(path, opts = {}) {
  const { method = 'GET', body, authRedirect = true, ifNoneMatch = '', timeoutMs = 0 } = opts;
  const init = {
    method,
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json; charset=utf-8';
    init.body = JSON.stringify(body);
  }
  if (ifNoneMatch) {
    // ETag 必须带引号；rev 本身是 base64，可能含 + / =
    init.headers['If-None-Match'] = `"${String(ifNoneMatch).replace(/^"|"$/g, '')}"`;
  }

  let timer = 0;
  if (timeoutMs > 0 && typeof AbortController === 'function') {
    const controller = new AbortController();
    init.signal = controller.signal;
    timer = setTimeout(() => controller.abort(), timeoutMs);
  }

  let res;
  try {
    res = await fetch(path, init);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new ApiError(0, 'timeout', '请求超时，正在使用本地缓存');
    }
    throw new ApiError(0, 'network', '网络连接失败，请检查网络后重试');
  } finally {
    if (timer) clearTimeout(timer);
  }

  // ETag → rev（读、写、204 都可能带）
  const headerRev = etagToRev(res.headers.get('etag'));
  if (headerRev) apiMeta.rev = headerRev;

  // 条件请求命中：304 无 body，调用方按“没变化”处理
  if (res.status === 304) {
    return { notModified: true, status: 304, rev: apiMeta.rev };
  }

  let data = null;
  if (res.status !== 204) {
    const type = res.headers.get('content-type') || '';
    if (type.includes('application/json')) {
      try {
        data = await res.json();
      } catch {
        data = null;
      }
    }
  }

  if (!res.ok) {
    if (res.status === 401 && authRedirect && !isAuthPath(path)) {
      goLogin();
    }
    const err = (data && typeof data === 'object' && data.error) || {};
    throw new ApiError(res.status, err.code, err.message, data);
  }

  if (data && typeof data === 'object' && typeof data.rev === 'string' && data.rev) {
    apiMeta.rev = data.rev;
  }
  return data;
}

/** 好用的错误文案兜底（后端没给 message 时） */
export function errorMessage(err) {
  if (!(err instanceof ApiError)) return '出了点问题，请稍后重试';
  switch (err.status) {
    case 0:
      return '网络连接失败，请检查网络后重试';
    case 400:
      return err.message || '填写的内容不符合要求';
    case 401:
      return '登录已过期，请重新登录';
    case 403:
      return '没有权限执行这个操作';
    case 404:
      return '找不到这条书签，可能已被删除';
    case 409:
      return '这个网址已经在书签里了';
    case 413:
      return '内容太大了，请分批导入';
    case 429:
      return '操作太频繁，请稍等一会儿再试';
    default:
      return err.message || `请求失败（${err.status}）`;
  }
}

export const faviconUrl = (url) => `/api/favicon?u=${encodeURIComponent(url)}`;

export const api = {
  request,

  /** 注册模式（公开接口，免登录）：{registerMode:'invite'|'open'|'closed'} */
  authConfig: () => request('/api/auth/config', { authRedirect: false }),

  me: () => request('/api/auth/me', { authRedirect: false }),
  login: (name, pass) =>
    request('/api/auth/login', { method: 'POST', body: { name, pass }, authRedirect: false }),
  /**
   * 注册。invite 模式下必须带 code（SPEC v1.1 §12）；
   * open 模式不传 code，避免把无意义字段发给后端。
   */
  register: (name, pass, code) =>
    request('/api/auth/register', {
      method: 'POST',
      body: code ? { name, pass, code } : { name, pass },
      authRedirect: false,
    }),
  logout: () => request('/api/auth/logout', { method: 'POST', authRedirect: false }),
  changePassword: (currentPassword, newPassword) =>
    request('/api/auth/password', {
      method: 'POST',
      body: { currentPassword, newPassword },
      authRedirect: false,
    }),
  fetchMeta: (url) => request('/api/fetch-meta', { method: 'POST', body: { url }, timeoutMs: 8000 }),
  batchBookmarks: (payload) => request('/api/bookmarks/batch', { method: 'POST', body: payload }),

  stats: () => request('/api/stats'),

  bookmarks: () => request('/api/bookmarks'),

  /**
   * v1.2 bootstrap：一次拿到 items + tags + stats + rev（取代原来的 bookmarks/tags/stats 三次往返）。
   * 带上次的 rev 做 If-None-Match：命中 304 时返回 {notModified:true}，不传 body。
   */
  bootstrap: (rev = '') => request('/api/bookmarks', { ifNoneMatch: rev, timeoutMs: 3000 }),
  create: (payload) => request('/api/bookmarks', { method: 'POST', body: payload }),
  update: (id, payload) => request(`/api/bookmarks/${encodeURIComponent(id)}`, { method: 'PUT', body: payload }),
  remove: (id) => request(`/api/bookmarks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  uploadIcon: (id, dataUrl) =>
    request(`/api/bookmarks/${encodeURIComponent(id)}/icon`, { method: 'PUT', body: { dataUrl } }),
  deleteIcon: (id) => request(`/api/bookmarks/${encodeURIComponent(id)}/icon`, { method: 'DELETE' }),
  visit: (id) => request(`/api/bookmarks/${encodeURIComponent(id)}/visit`, { method: 'POST' }),

  /** v1.4：批量排序，数组下标即新的 sortOrder */
  reorder: (order) => request('/api/bookmarks/reorder', { method: 'PUT', body: { order } }),

  tags: () => request('/api/tags'),

  importData: (format, data) => request('/api/import', { method: 'POST', body: { format, data } }),

  /* ---- v1.1 邀请码（仅站长可用，非站长后端返回 404） ---- */
  /* ---- v1.3 分组（重命名 = 批量 UPDATE；删除 = 全部变未分组） ---- */
  updateGroup: (name, nextName) =>
    request(`/api/groups/${encodeURIComponent(name)}`, { method: 'PUT', body: { name: nextName } }),
  deleteGroup: (name) => request(`/api/groups/${encodeURIComponent(name)}`, { method: 'DELETE' }),

  invites: () => request('/api/invites'),
  createInvite: (note) =>
    request('/api/invites', { method: 'POST', body: note ? { note } : {} }),
  deleteInvite: (code) => request(`/api/invites/${encodeURIComponent(code)}`, { method: 'DELETE' }),

  exportHref: (format) => `/api/export?format=${format === 'json' ? 'json' : 'html'}`,
};
