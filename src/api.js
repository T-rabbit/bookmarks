// src/api.js — 所有 /api 路由与处理函数（server.js 只负责装配、分发与静态托管）
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  HttpError,
  etagMatches,
  readJsonBody,
  sendBuffer,
  sendEmpty,
  sendJson,
  sendNotModified,
} from './http.js';
import {
  clearSessionCookie,
  hashPassword,
  sessionCookie,
  validateName,
  validatePassword,
  verifyPassword,
} from './auth.js';
import {
  MAX_GROUP_LENGTH,
  hostnameOf,
  normalizeDescription,
  normalizeFavorite,
  normalizeGroup,
  normalizeOptionalUrl,
  normalizeTags,
  normalizeTitle,
  normalizeUrl,
  parseBookmarkId,
} from './validate.js';
import {
  bookmarksToJsonExport,
  bookmarksToNetscapeHtml,
  parseJsonImport,
  parseNetscapeHtml,
} from './import.js';
import { fetchFavicon } from './favicon.js';
import { fetchPageMeta } from './meta.js';
import { InviteUnavailableError, isUniqueConstraintError } from './db.js';
import { normalizeInviteCode } from './invites.js';
import { API_VERSION, computeAssetsFingerprint } from './version.js';

const MAX_IMPORT_ITEMS = 5000;
const MAX_REORDER_ITEMS = 2000;
const MAX_BATCH_ITEMS = 500;
const MAX_CUSTOM_ICON_BYTES = 512 * 1024;
const MAX_INVITE_NOTE_LENGTH = 200;

/** 校验并解析浏览器上传的图标 dataUrl（PNG/JPEG/GIF/WebP/ICO/SVG，≤ 512KB） */
function parseCustomIconDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') {
    throw new HttpError(400, 'invalid_icon', '请提供有效的图片数据');
  }
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl.trim());
  if (!match) {
    throw new HttpError(400, 'invalid_icon', '仅支持 Base64 格式的图片（PNG/JPG/WebP/GIF/ICO/SVG）');
  }
  const declaredMime = match[1].toLowerCase();
  const rawBase64 = match[2].replace(/\s+/g, '');
  if (rawBase64.length > Math.ceil((MAX_CUSTOM_ICON_BYTES * 4) / 3) + 16) {
    throw new HttpError(413, 'icon_too_large', '图标文件不能超过 512KB');
  }
  const buffer = Buffer.from(rawBase64, 'base64');
  if (buffer.length === 0) throw new HttpError(400, 'invalid_icon', '图标内容为空');
  if (buffer.length > MAX_CUSTOM_ICON_BYTES) {
    throw new HttpError(413, 'icon_too_large', '图标文件不能超过 512KB');
  }

  // 按魔数识别真实图片类型，防止伪造 MIME
  let mime = '';
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    mime = 'image/png';
  } else if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    mime = 'image/jpeg';
  } else if (buffer.length >= 6 && buffer.subarray(0, 6).toString('ascii').startsWith('GIF8')) {
    mime = 'image/gif';
  } else if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    mime = 'image/webp';
  } else if (buffer.length >= 4 && buffer[0] === 0 && buffer[1] === 0 && buffer[2] === 1 && buffer[3] === 0) {
    mime = 'image/x-icon';
  } else if (declaredMime === 'image/svg+xml') {
    const head = buffer.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
    if (head.startsWith('<svg') || head.startsWith('<?xml')) {
      mime = 'image/svg+xml';
    }
  }
  if (!mime) {
    throw new HttpError(400, 'invalid_icon', '不支持的图片格式（支持 PNG/JPG/WebP/GIF/ICO/SVG）');
  }

  const hash = createHash('sha256').update(buffer).digest('hex').slice(0, 16);
  return { buffer, mime, hash };
}

function requireUser(ctx) {
  if (!ctx.user) throw new HttpError(401, 'unauthorized', '请先登录');
  return ctx.user;
}

/** 站长专属接口：非站长（含未登录）一律 404，不暴露接口存在性 */
function requireOwner(ctx) {
  if (!ctx.user || !ctx.app.store.isOwner(ctx.user.id)) {
    throw new HttpError(404, 'not_found', '接口不存在');
  }
  return ctx.user;
}

function normalizeInviteNote(input) {
  if (input === undefined || input === null) return '';
  if (typeof input !== 'string') throw new HttpError(400, 'invalid_note', '备注必须是字符串');
  const note = input.trim();
  if (Array.from(note).length > MAX_INVITE_NOTE_LENGTH) {
    throw new HttpError(400, 'invalid_note', `备注最长 ${MAX_INVITE_NOTE_LENGTH} 个字符`);
  }
  return note;
}

// ---------- v1.2 条件缓存工具 ----------

/** 指纹/rev → HTTP ETag（统一带引号） */
function etagOf(fingerprint) {
  return `"${fingerprint}"`;
}

/** 对任意 JSON 值做内容指纹（用于 tags/stats 这类派生数据） */
function fingerprintOf(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64');
}

/**
 * 可条件缓存的 JSON 响应：ETag + private/no-cache 语义，If-None-Match 命中回 304 无 body。
 * 传入的 rev 必须由调用方按 user_id 计算（隔离铁律）。
 */
function sendConditionalJson(ctx, payload, rev) {
  const etag = etagOf(rev);
  // private 已能防止共享缓存串号，Vary: Cookie 再兜一层（按用户隔离）
  const headers = { ETag: etag, 'Cache-Control': 'private, max-age=0, must-revalidate', Vary: 'Cookie' };
  if (etagMatches(ctx.req.headers['if-none-match'], etag)) {
    sendNotModified(ctx.req, ctx.res, headers);
    return;
  }
  sendJson(ctx.req, ctx.res, 200, payload, headers);
}

/** 写操作：原有响应体 + rev 字段 + ETag 头，前端写完直接对齐本地缓存，无需回拉 */
function sendWriteJson(ctx, status, payload) {
  const rev = ctx.app.store.bookmarkRev(ctx.user.id);
  sendJson(ctx.req, ctx.res, status, { ...payload, rev }, { ETag: etagOf(rev) });
}

// ---------- 认证 ----------

/** 公开：当前注册模式（登录页进页面时调用） */
function apiAuthConfig(ctx) {
  sendJson(ctx.req, ctx.res, 200, { registerMode: ctx.app.cfg.registerMode });
}

/**
 * 注册（v1.1）。校验顺序严格按 SPEC §12：
 * 模式 → 邀请码 → 用户名格式 → 用户名唯一 → 事务落库（码标记已用 + 建用户 + 建会话）。
 */
async function apiRegister(ctx) {
  const mode = ctx.app.cfg.registerMode;
  if (mode === 'closed') throw new HttpError(403, 'register_closed', '本站已关闭注册');

  const body = await readJsonBody(ctx.req);

  let inviteCode = null;
  if (mode === 'invite') {
    const rawCode = body.code;
    if (rawCode === undefined || rawCode === null || (typeof rawCode === 'string' && rawCode.trim() === '')) {
      throw new HttpError(400, 'invite_required', '注册需要邀请码');
    }
    inviteCode = normalizeInviteCode(typeof rawCode === 'string' ? rawCode : String(rawCode));
    if (!inviteCode || !ctx.app.store.isInviteUsable(inviteCode)) {
      throw new HttpError(400, 'invite_invalid', '邀请码无效或已被使用');
    }
  }

  const name = validateName(body.name);
  if (ctx.app.store.findUserByName(name)) throw new HttpError(409, 'user_exists', '用户名已被占用');
  const pass = validatePassword(body.pass);

  let account;
  try {
    account = ctx.app.store.createAccount({ name, passHash: hashPassword(pass), inviteCode });
  } catch (err) {
    if (err instanceof InviteUnavailableError) {
      // 并发双击：同一个码被另一请求抢先使用
      throw new HttpError(400, 'invite_invalid', '邀请码无效或已被使用');
    }
    if (isUniqueConstraintError(err)) throw new HttpError(409, 'user_exists', '用户名已被占用');
    throw err;
  }
  sendJson(ctx.req, ctx.res, 200, { user: ctx.app.store.publicUser(account.user) }, {
    'Set-Cookie': sessionCookie(ctx.req, account.token),
  });
}

async function apiLogin(ctx) {
  const body = await readJsonBody(ctx.req);
  if (ctx.app.limiter.isBlocked(ctx.ip)) {
    throw new HttpError(429, 'too_many_requests', '登录失败次数过多，请 1 分钟后再试');
  }
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const pass = typeof body.pass === 'string' ? body.pass : '';
  const row = name ? ctx.app.store.findUserByName(name) : null;
  if (!row || !verifyPassword(pass, row.pass_hash)) {
    ctx.app.limiter.recordFailure(ctx.ip);
    throw new HttpError(401, 'invalid_credentials', '用户名或密码错误');
  }
  ctx.app.limiter.reset(ctx.ip);
  const token = ctx.app.store.createSession(row.id);
  sendJson(ctx.req, ctx.res, 200, { user: ctx.app.store.publicUser(row) }, {
    'Set-Cookie': sessionCookie(ctx.req, token),
  });
}

function apiLogout(ctx) {
  if (ctx.token) ctx.app.store.deleteSession(ctx.token);
  sendEmpty(ctx.req, ctx.res, 204, { 'Set-Cookie': clearSessionCookie(ctx.req) });
}

function apiMe(ctx) {
  const user = requireUser(ctx);
  sendJson(ctx.req, ctx.res, 200, { user: ctx.app.store.publicUser(user) });
}

/** v1.5 自助修改密码：校验原密码，更新哈希并轮换会话（使其他设备会话立即失效） */
async function apiChangePassword(ctx) {
  const user = requireUser(ctx);
  const body = await readJsonBody(ctx.req);
  const currentPass = typeof body.currentPassword === 'string' ? body.currentPassword : '';
  if (!currentPass) {
    throw new HttpError(400, 'invalid_password', '请输入当前密码');
  }
  const row = ctx.app.store.findUserById(user.id);
  if (!row || !verifyPassword(currentPass, row.pass_hash)) {
    throw new HttpError(400, 'invalid_password', '当前密码不正确');
  }
  const nextPass = validatePassword(body.newPassword);
  if (nextPass === currentPass) {
    throw new HttpError(400, 'same_password', '新密码不能与当前密码相同');
  }
  const newToken = ctx.app.store.changeUserPassword(user.id, hashPassword(nextPass));
  sendJson(ctx.req, ctx.res, 200, { ok: true }, {
    'Set-Cookie': sessionCookie(ctx.req, newToken),
  });
}

// ---------- 站长专属：邀请码 ----------

function apiListInvites(ctx) {
  requireOwner(ctx);
  sendJson(ctx.req, ctx.res, 200, { items: ctx.app.store.listInvites() });
}

async function apiCreateInvite(ctx) {
  const owner = requireOwner(ctx);
  const body = await readJsonBody(ctx.req);
  const note = normalizeInviteNote(body.note);
  const invite = ctx.app.store.createInvite({ createdBy: owner.id, note });
  sendJson(ctx.req, ctx.res, 201, { invite });
}

function apiDeleteInvite(ctx) {
  requireOwner(ctx);
  const code = normalizeInviteCode(ctx.params[0]);
  if (!code) throw new HttpError(404, 'not_found', '邀请码不存在');
  const result = ctx.app.store.deleteInvite(code);
  if (result === 'used') throw new HttpError(400, 'invite_used', '邀请码已被使用，不能撤销');
  if (result !== 'deleted') throw new HttpError(404, 'not_found', '邀请码不存在');
  sendEmpty(ctx.req, ctx.res, 204);
}

// ---------- 书签 ----------

function apiStats(ctx) {
  const user = requireUser(ctx);
  const stats = ctx.app.store.stats(user.id);
  sendConditionalJson(ctx, stats, fingerprintOf(stats));
}

/** v1.2：bootstrap 聚合（items/tags/stats/rev 一次返回，items 语义不变） */
function apiListBookmarks(ctx) {
  const user = requireUser(ctx);
  const bootstrap = ctx.app.store.bootstrap(user.id);
  sendConditionalJson(ctx, bootstrap, bootstrap.rev);
}

/** 公开：前端资源指纹（Service Worker 缓存版本号） */
function apiVersion(ctx) {
  sendJson(
    ctx.req,
    ctx.res,
    200,
    { assets: computeAssetsFingerprint(ctx.app.cfg.publicDir), api: API_VERSION },
    { 'Cache-Control': 'no-cache' },
  );
}

/**
 * v1.4 拖拽排序：body {"order":[id,...]}，数组下标即新的 sort_order。
 * 只更新当前用户且存在的 id；别人的/不存在的静默忽略（不报错、不泄漏、不计入 updated）。
 */
async function apiReorderBookmarks(ctx) {
  const user = requireUser(ctx);
  const body = await readJsonBody(ctx.req);
  const order = body.order;
  if (!Array.isArray(order) || order.length > MAX_REORDER_ITEMS) {
    throw new HttpError(400, 'invalid_order', `order 必须是长度不超过 ${MAX_REORDER_ITEMS} 的数组`);
  }
  for (const id of order) {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
      throw new HttpError(400, 'invalid_order', 'order 元素必须是正整数');
    }
  }
  const updated = ctx.app.store.reorderBookmarks(user.id, order);
  const rev = ctx.app.store.bookmarkRev(user.id);
  sendJson(ctx.req, ctx.res, 200, { updated, rev }, { ETag: etagOf(rev) });
}

/** v1.5 批量操作：delete / move_group / add_tags（严格按 user_id 隔离） */
async function apiBatchBookmarks(ctx) {
  const user = requireUser(ctx);
  const body = await readJsonBody(ctx.req);
  const action = String(body.action || '').trim();
  const ids = body.ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_BATCH_ITEMS) {
    throw new HttpError(400, 'invalid_ids', `ids 必须是 1–${MAX_BATCH_ITEMS} 个正整数的数组`);
  }
  for (const id of ids) {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
      throw new HttpError(400, 'invalid_ids', 'ids 元素必须是正整数');
    }
  }

  let affected = 0;
  if (action === 'delete') {
    affected = ctx.app.store.batchDeleteBookmarks(user.id, ids);
  } else if (action === 'move_group') {
    const group = normalizeGroup(body.group);
    affected = ctx.app.store.batchMoveGroup(user.id, ids, group);
  } else if (action === 'add_tags') {
    const tags = normalizeTags(body.tags);
    if (tags.length === 0) throw new HttpError(400, 'invalid_tags', '请至少提供一个标签');
    affected = ctx.app.store.batchAddTags(user.id, ids, tags);
  } else {
    throw new HttpError(400, 'invalid_action', 'action 只支持 delete、move_group 或 add_tags');
  }

  sendWriteJson(ctx, 200, { action, affected });
}

/** v1.5 自动抓取网页标题与描述（需登录，带完整 SSRF 防护） */
async function apiFetchMeta(ctx) {
  requireUser(ctx);
  const body = await readJsonBody(ctx.req);
  const url = normalizeUrl(body.url);
  const meta = await fetchPageMeta(url);
  sendJson(ctx.req, ctx.res, 200, meta);
}

async function apiCreateBookmark(ctx) {
  const user = requireUser(ctx);
  const body = await readJsonBody(ctx.req);
  const url = normalizeUrl(body.url);
  const altUrl = normalizeOptionalUrl(body.altUrl ?? body.alt_url);
  const fields = {
    url,
    altUrl: altUrl === url ? '' : altUrl,
    title: normalizeTitle(body.title, hostnameOf(url)),
    description: normalizeDescription(body.description),
    tags: normalizeTags(body.tags),
    group: normalizeGroup(body.group),
    isFavorite: normalizeFavorite(body.is_favorite ?? body.isFavorite),
  };
  let item;
  try {
    item = ctx.app.store.createBookmark(user.id, fields);
  } catch (err) {
    if (isUniqueConstraintError(err)) throw new HttpError(409, 'conflict', '这个网址已经在你的书签里了');
    throw err;
  }
  sendWriteJson(ctx, 201, { item });
}

async function apiUpdateBookmark(ctx) {
  const user = requireUser(ctx);
  const id = parseBookmarkId(ctx.params[0]);
  const existing = ctx.app.store.getBookmark(user.id, id);
  if (!existing) throw new HttpError(404, 'not_found', '书签不存在');
  const body = await readJsonBody(ctx.req);
  const patch = {};
  if ('url' in body) patch.url = normalizeUrl(body.url);
  if ('altUrl' in body || 'alt_url' in body) {
    const nextAlt = normalizeOptionalUrl(body.altUrl ?? body.alt_url);
    const effectiveUrl = patch.url ?? existing.url;
    patch.altUrl = nextAlt === effectiveUrl ? '' : nextAlt;
  }
  if ('title' in body) patch.title = normalizeTitle(body.title, hostnameOf(patch.url ?? existing.url));
  if ('description' in body) patch.description = normalizeDescription(body.description);
  if ('tags' in body) patch.tags = normalizeTags(body.tags);
  if ('group' in body) patch.group = normalizeGroup(body.group);
  const favorite = body.is_favorite ?? body.isFavorite;
  if (favorite !== undefined) patch.isFavorite = normalizeFavorite(favorite);
  let item;
  try {
    item = ctx.app.store.updateBookmark(user.id, id, patch);
  } catch (err) {
    if (isUniqueConstraintError(err)) throw new HttpError(409, 'conflict', '这个网址已经在你的书签里了');
    throw err;
  }
  if (!item) throw new HttpError(404, 'not_found', '书签不存在');
  sendWriteJson(ctx, 200, { item });
}

function apiDeleteBookmark(ctx) {
  const user = requireUser(ctx);
  const id = parseBookmarkId(ctx.params[0]);
  if (!ctx.app.store.deleteBookmark(user.id, id)) throw new HttpError(404, 'not_found', '书签不存在');
  // 204 无 body，但带新 rev 的 ETag，前端据此校准本地缓存
  const rev = ctx.app.store.bookmarkRev(user.id);
  sendEmpty(ctx.req, ctx.res, 204, { ETag: etagOf(rev) });
}

/** v1.6：读取书签自定义图标（按 user_id 隔离，带长缓存 + ETag + 严格 CSP） */
function apiGetBookmarkIcon(ctx) {
  const user = requireUser(ctx);
  const id = parseBookmarkId(ctx.params[0]);
  const meta = ctx.app.store.getBookmarkIconMeta(user.id, id);
  if (!meta) throw new HttpError(404, 'not_found', '未设置自定义图标');
  const filePath = path.join(path.resolve(ctx.app.cfg.dataDir), 'custom-icons', `${meta.hash}.bin`);
  let buffer;
  try {
    buffer = fs.readFileSync(filePath);
  } catch {
    throw new HttpError(404, 'not_found', '图标文件不存在');
  }
  const etag = etagOf(meta.hash);
  const headers = {
    ETag: etag,
    'Cache-Control': 'private, max-age=2592000, immutable',
    Vary: 'Cookie',
  };
  if (etagMatches(ctx.req.headers['if-none-match'], etag)) {
    sendNotModified(ctx.req, ctx.res, headers);
    return;
  }
  sendBuffer(ctx.req, ctx.res, 200, buffer, meta.mime, {
    ...headers,
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
  });
}

/** v1.6：上传书签自定义图标（JSON {dataUrl}，支持本地内网站点） */
async function apiUploadBookmarkIcon(ctx) {
  const user = requireUser(ctx);
  const id = parseBookmarkId(ctx.params[0]);
  const existing = ctx.app.store.getBookmark(user.id, id);
  if (!existing) throw new HttpError(404, 'not_found', '书签不存在');
  const body = await readJsonBody(ctx.req, 2 * 1024 * 1024);
  const { buffer, mime, hash } = parseCustomIconDataUrl(body.dataUrl);

  const iconDir = path.join(path.resolve(ctx.app.cfg.dataDir), 'custom-icons');
  fs.mkdirSync(iconDir, { recursive: true });
  const filePath = path.join(iconDir, `${hash}.bin`);
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, buffer);
  }

  const item = ctx.app.store.setBookmarkIcon(user.id, id, { hash, mime });
  if (!item) throw new HttpError(404, 'not_found', '书签不存在');
  sendWriteJson(ctx, 200, { item });
}

/** v1.6：清除书签自定义图标（恢复默认自动抓取/首字母色块） */
function apiDeleteBookmarkIcon(ctx) {
  const user = requireUser(ctx);
  const id = parseBookmarkId(ctx.params[0]);
  const item = ctx.app.store.clearBookmarkIcon(user.id, id);
  if (!item) throw new HttpError(404, 'not_found', '书签不存在');
  sendWriteJson(ctx, 200, { item });
}

function apiVisitBookmark(ctx) {
  const user = requireUser(ctx);
  const id = parseBookmarkId(ctx.params[0]);
  const item = ctx.app.store.visitBookmark(user.id, id);
  if (!item) throw new HttpError(404, 'not_found', '书签不存在');
  sendWriteJson(ctx, 200, { item });
}

function apiTags(ctx) {
  const user = requireUser(ctx);
  const tags = ctx.app.store.listTags(user.id);
  sendConditionalJson(ctx, { tags }, fingerprintOf({ tags }));
}

/** 路由里的 :name 已由 server.js decodeURIComponent，这里 trim 后返回 */
function groupPathName(ctx) {
  const raw = ctx.params[0];
  return typeof raw === 'string' ? raw.trim() : '';
}

/** 分组写操作统一响应：{moved, rev} + ETag */
function sendGroupResult(ctx, moved) {
  const rev = ctx.app.store.bookmarkRev(ctx.user.id);
  sendJson(ctx.req, ctx.res, 200, { moved, rev }, { ETag: etagOf(rev) });
}

/** 重命名分组：PUT /api/groups/:name {name} */
async function apiRenameGroup(ctx) {
  const user = requireUser(ctx);
  const from = groupPathName(ctx);
  const fromLength = Array.from(from).length;
  if (!from || fromLength > MAX_GROUP_LENGTH || ctx.app.store.groupCount(user.id, from) === 0) {
    throw new HttpError(404, 'not_found', '分组不存在');
  }

  const body = await readJsonBody(ctx.req);
  if (typeof body.name !== 'string') throw new HttpError(400, 'invalid_group', '缺少分组名');
  const to = normalizeGroup(body.name);
  if (!to) throw new HttpError(400, 'invalid_group', '分组名不能为空');

  // 改成同名是 no-op（避免前端重命名弹窗原样保存时报错）
  if (to === from) {
    sendGroupResult(ctx, 0);
    return;
  }
  if (ctx.app.store.groupCount(user.id, to) > 0) {
    throw new HttpError(409, 'group_exists', '目标分组已存在');
  }
  const moved = ctx.app.store.renameGroup(user.id, from, to);
  if (moved === 0) throw new HttpError(404, 'not_found', '分组不存在');
  sendGroupResult(ctx, moved);
}

/** 删除分组：书签全部变未分组 */
function apiDeleteGroup(ctx) {
  const user = requireUser(ctx);
  const name = groupPathName(ctx);
  if (!name) throw new HttpError(404, 'not_found', '分组不存在');
  const moved = ctx.app.store.clearGroup(user.id, name);
  if (moved === 0) throw new HttpError(404, 'not_found', '分组不存在');
  sendGroupResult(ctx, moved);
}

async function apiImport(ctx) {
  const user = requireUser(ctx);
  const body = await readJsonBody(ctx.req);
  const format = String(body.format || 'html').toLowerCase();
  if (format !== 'html' && format !== 'json') {
    throw new HttpError(400, 'invalid_format', 'format 只支持 html 或 json');
  }
  if (typeof body.data !== 'string' || body.data.length === 0) {
    throw new HttpError(400, 'invalid_data', 'data 必须是非空字符串');
  }
  const rawItems = format === 'json' ? parseJsonImport(body.data) : parseNetscapeHtml(body.data);
  if (rawItems.length > MAX_IMPORT_ITEMS) {
    throw new HttpError(400, 'too_many_items', `单次最多导入 ${MAX_IMPORT_ITEMS} 条书签`);
  }
  const items = [];
  let skipped = 0;
  for (const raw of rawItems) {
    try {
      const url = normalizeUrl(raw.url);
      items.push({
        url,
        title: normalizeTitle(raw.title, hostnameOf(url)),
        description: normalizeDescription(raw.description),
        tags: normalizeTags(raw.tags),
        group: normalizeGroup(raw.group),
        isFavorite: normalizeFavorite(raw.isFavorite) ? 1 : 0,
        createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
      });
    } catch {
      skipped += 1; // 伪协议 / 非法 URL 等：跳过不报错
    }
  }
  const result = ctx.app.store.importBookmarks(user.id, items);
  sendWriteJson(ctx, 200, { imported: result.imported, skipped: skipped + result.skipped });
}

function apiExport(ctx) {
  const user = requireUser(ctx);
  const format = String(ctx.url.searchParams.get('format') || 'html').toLowerCase();
  if (format !== 'html' && format !== 'json') {
    throw new HttpError(400, 'invalid_format', 'format 只支持 html 或 json');
  }
  const bookmarks = ctx.app.store.exportBookmarks(user.id);
  const stamp = new Date().toISOString().slice(0, 10);
  if (format === 'json') {
    const body = Buffer.from(bookmarksToJsonExport(bookmarks), 'utf8');
    sendBuffer(ctx.req, ctx.res, 200, body, 'application/json; charset=utf-8', {
      'Content-Disposition': `attachment; filename="bookmarks-${stamp}.json"`,
    });
    return;
  }
  const body = Buffer.from(bookmarksToNetscapeHtml(bookmarks), 'utf8');
  sendBuffer(ctx.req, ctx.res, 200, body, 'text/html; charset=utf-8', {
    'Content-Disposition': `attachment; filename="bookmarks-${stamp}.html"`,
  });
}

async function apiFavicon(ctx) {
  requireUser(ctx);
  const target = ctx.url.searchParams.get('u');
  if (!target) throw new HttpError(400, 'invalid_url', '缺少 u 参数');
  if (target.length > 2048) throw new HttpError(400, 'invalid_url', '网址过长');

  let favicon;
  try {
    favicon = await fetchFavicon(target, ctx.app.cfg.dataDir);
  } catch (err) {
    // 抓取失败（含 SSRF 拒绝）仍 404，但允许浏览器缓存 1 小时，避免反复打远端
    if (err instanceof HttpError) {
      err.headers = { ...(err.headers || {}), 'Cache-Control': 'public, max-age=3600' };
    }
    throw err;
  }

  // 内容指纹做 ETag（sha256 前 16 位），命中 If-None-Match 回 304
  const etag = etagOf(createHash('sha256').update(favicon.buffer).digest('hex').slice(0, 16));
  const cacheControl = 'public, max-age=2592000, immutable';
  const headers = { ETag: etag, 'Cache-Control': cacheControl };
  if (etagMatches(ctx.req.headers['if-none-match'], etag)) {
    sendNotModified(ctx.req, ctx.res, headers);
    return;
  }
  sendBuffer(ctx.req, ctx.res, 200, favicon.buffer, favicon.contentType, {
    ...headers,
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
  });
}

// ---------- 路由表 ----------

const ROUTES = [
  { method: 'GET', re: /^\/api\/version$/, handler: apiVersion },
  { method: 'GET', re: /^\/api\/auth\/config$/, handler: apiAuthConfig },
  { method: 'POST', re: /^\/api\/auth\/register$/, handler: apiRegister },
  { method: 'POST', re: /^\/api\/auth\/login$/, handler: apiLogin },
  { method: 'POST', re: /^\/api\/auth\/logout$/, handler: apiLogout },
  { method: 'GET', re: /^\/api\/auth\/me$/, handler: apiMe },
  { method: 'POST', re: /^\/api\/auth\/password$/, handler: apiChangePassword },
  { method: 'GET', re: /^\/api\/invites$/, handler: apiListInvites },
  { method: 'POST', re: /^\/api\/invites$/, handler: apiCreateInvite },
  { method: 'DELETE', re: /^\/api\/invites\/([^/]+)$/, handler: apiDeleteInvite },
  { method: 'GET', re: /^\/api\/stats$/, handler: apiStats },
  { method: 'GET', re: /^\/api\/bookmarks$/, handler: apiListBookmarks },
  { method: 'POST', re: /^\/api\/bookmarks$/, handler: apiCreateBookmark },
  { method: 'POST', re: /^\/api\/bookmarks\/batch$/, handler: apiBatchBookmarks },
  { method: 'GET', re: /^\/api\/bookmarks\/([^/]+)\/icon$/, handler: apiGetBookmarkIcon },
  { method: 'PUT', re: /^\/api\/bookmarks\/([^/]+)\/icon$/, handler: apiUploadBookmarkIcon },
  { method: 'DELETE', re: /^\/api\/bookmarks\/([^/]+)\/icon$/, handler: apiDeleteBookmarkIcon },
  { method: 'POST', re: /^\/api\/bookmarks\/([^/]+)\/visit$/, handler: apiVisitBookmark },
  { method: 'PUT', re: /^\/api\/bookmarks\/reorder$/, handler: apiReorderBookmarks },
  { method: 'PUT', re: /^\/api\/bookmarks\/([^/]+)$/, handler: apiUpdateBookmark },
  { method: 'DELETE', re: /^\/api\/bookmarks\/([^/]+)$/, handler: apiDeleteBookmark },
  { method: 'PUT', re: /^\/api\/groups\/(.+)$/, handler: apiRenameGroup },
  { method: 'DELETE', re: /^\/api\/groups\/(.+)$/, handler: apiDeleteGroup },
  { method: 'GET', re: /^\/api\/tags$/, handler: apiTags },
  { method: 'POST', re: /^\/api\/import$/, handler: apiImport },
  { method: 'GET', re: /^\/api\/export$/, handler: apiExport },
  { method: 'GET', re: /^\/api\/favicon$/, handler: apiFavicon },
  { method: 'POST', re: /^\/api\/fetch-meta$/, handler: apiFetchMeta },
];

/** 匹配路由；路径存在但方法不对 → 405；完全不存在 → null */
export function matchRoute(method, pathname) {
  const effective = method === 'HEAD' ? 'GET' : method;
  const candidates = [];
  for (const routeDef of ROUTES) {
    const match = routeDef.re.exec(pathname);
    if (match) candidates.push({ routeDef, match });
  }
  if (candidates.length === 0) return null;
  for (const { routeDef, match } of candidates) {
    if (routeDef.method === effective) return { handler: routeDef.handler, params: match.slice(1) };
  }
  throw new HttpError(405, 'method_not_allowed', '不支持的请求方法');
}
