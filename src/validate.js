// src/validate.js — 请求参数校验与规范化（非法参数一律 400，不产生 500）
import { HttpError } from './http.js';

export const MAX_URL_LENGTH = 2048;
export const MAX_TITLE_LENGTH = 300;
export const MAX_DESCRIPTION_LENGTH = 2000;
export const MAX_GROUP_LENGTH = 32;
export const MAX_TAGS = 20;
export const MAX_TAG_LENGTH = 24;

const HAS_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

/**
 * 规范化 URL：只允许 http/https，缺协议时补 https://，返回规范化后的 href。
 * 用来做去重键，所以必须稳定（example.com 与 https://example.com/ 归一为同一值）。
 */
export function normalizeUrl(input) {
  if (typeof input !== 'string') throw new HttpError(400, 'invalid_url', '网址必须是字符串');
  let raw = input.trim();
  if (!raw) throw new HttpError(400, 'invalid_url', '网址不能为空');
  if (raw.length > MAX_URL_LENGTH) throw new HttpError(400, 'invalid_url', `网址最长 ${MAX_URL_LENGTH} 个字符`);
  // 只有明确带 "://" 的才当协议处理；example.com:8080 这类补 https:// 更合理
  if (!HAS_SCHEME.test(raw)) raw = `https://${raw}`;

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HttpError(400, 'invalid_url', '网址格式不正确');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'invalid_url', '只支持 http:// 或 https:// 网址');
  }
  if (!parsed.hostname) throw new HttpError(400, 'invalid_url', '网址缺少域名');
  if (parsed.href.length > MAX_URL_LENGTH) {
    throw new HttpError(400, 'invalid_url', `网址最长 ${MAX_URL_LENGTH} 个字符`);
  }
  return parsed.href;
}

/** 可选备用网址（内网/公网双地址）：空串返回 ''，非空按 normalizeUrl 校验 */
export function normalizeOptionalUrl(input) {
  if (input === undefined || input === null) return '';
  if (typeof input !== 'string') throw new HttpError(400, 'invalid_url', '备用网址必须是字符串');
  if (!input.trim()) return '';
  return normalizeUrl(input);
}

/** 标题：空则回退 hostname，最长 300（按码点） */
export function normalizeTitle(input, fallback) {
  const fallbackTitle = typeof fallback === 'string' && fallback ? fallback : '未命名书签';
  if (input === undefined || input === null) return fallbackTitle;
  if (typeof input !== 'string') throw new HttpError(400, 'invalid_title', '标题必须是字符串');
  const title = input.trim();
  if (!title) return fallbackTitle;
  if (Array.from(title).length > MAX_TITLE_LENGTH) {
    throw new HttpError(400, 'invalid_title', `标题最长 ${MAX_TITLE_LENGTH} 个字符`);
  }
  return title;
}

/** 描述：可为空，最长 2000 */
export function normalizeDescription(input) {
  if (input === undefined || input === null) return '';
  if (typeof input !== 'string') throw new HttpError(400, 'invalid_description', '描述必须是字符串');
  const description = input.trim();
  if (Array.from(description).length > MAX_DESCRIPTION_LENGTH) {
    throw new HttpError(400, 'invalid_description', `描述最长 ${MAX_DESCRIPTION_LENGTH} 个字符`);
  }
  return description;
}

/**
 * 标签：最多 20 个、单个最长 24，按小写去重但保留首次出现的原文。
 * 接受数组，也接受逗号分隔字符串（导入 HTML 的 TAGS 属性）。
 */
export function normalizeTags(input) {
  if (input === undefined || input === null) return [];
  let list;
  if (typeof input === 'string') list = input.split(',');
  else if (Array.isArray(input)) list = input;
  else throw new HttpError(400, 'invalid_tags', 'tags 必须是字符串数组');

  const result = [];
  const seen = new Set();
  for (const value of list) {
    if (typeof value !== 'string') throw new HttpError(400, 'invalid_tags', 'tags 必须是字符串数组');
    const tag = value.trim();
    if (!tag) continue;
    if (Array.from(tag).length > MAX_TAG_LENGTH) {
      throw new HttpError(400, 'invalid_tags', `单个标签最长 ${MAX_TAG_LENGTH} 个字符`);
    }
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
    if (result.length > MAX_TAGS) throw new HttpError(400, 'invalid_tags', `标签最多 ${MAX_TAGS} 个`);
  }
  return result;
}

/**
 * 分组名：trim 后 ≤32 字符（按码点），空串 = 未分组。
 * undefined/null 视为未分组；非字符串或超长 → 400 invalid_group。
 */
export function normalizeGroup(input) {
  if (input === undefined || input === null) return '';
  if (typeof input !== 'string') throw new HttpError(400, 'invalid_group', '分组必须是字符串');
  const group = input.trim();
  if (Array.from(group).length > MAX_GROUP_LENGTH) {
    throw new HttpError(400, 'invalid_group', `分组名最长 ${MAX_GROUP_LENGTH} 个字符`);
  }
  return group;
}

/** 收藏标记：接受布尔值 / 0/1 / "true"/"false" */
export function normalizeFavorite(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return value;
  if (value === 0 || value === 1) return value === 1;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  throw new HttpError(400, 'invalid_favorite', 'is_favorite 必须是布尔值');
}

/** 取 URL 的 hostname（标题为空时的回退值），非法 URL 返回固定文案 */
export function hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '未命名书签';
  }
}

/** 路径里的书签 id：只接受正整数，非法 → 400 */
export function parseBookmarkId(raw) {
  if (typeof raw !== 'string' || !/^\d{1,15}$/.test(raw)) {
    throw new HttpError(400, 'invalid_id', '书签 id 不合法');
  }
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, 'invalid_id', '书签 id 不合法');
  return id;
}
