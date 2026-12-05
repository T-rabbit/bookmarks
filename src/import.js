// src/import.js — Netscape 书签 HTML 解析 / JSON 导入，以及 HTML/JSON 导出（零依赖）
// v1.3：支持分组 —— Netscape 文件夹（H3/DL）→ group；导出时按分组包文件夹
import { HttpError } from './http.js';
import { decodeEntities, escapeHtml, parseAttributes, stripTags } from './htmlutil.js';
import { MAX_GROUP_LENGTH } from './validate.js';

/** ADD_DATE 规范为毫秒；Chrome 导出的是秒 */
function parseAddDate(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  const ms = value > 1e12 ? value : value * 1000;
  // 拒绝明显异常的未来时间
  if (ms > Date.now() + 24 * 60 * 60 * 1000) return undefined;
  return ms;
}

function buildItem(attrs, titleHtml, descriptionHtml) {
  return {
    url: attrs.HREF || '',
    title: stripTags(titleHtml),
    description: stripTags(descriptionHtml).slice(0, 2000),
    tags: attrs.TAGS ? attrs.TAGS.split(',').map((tag) => tag.trim()).filter(Boolean) : [],
    createdAt: parseAddDate(attrs.ADD_DATE),
    group: '',
  };
}

/**
 * 文件夹名规范化：trim 后 ≤32 视为分组名；超长按 SPEC 处理为「未分组」（空串）。
 * 空文件夹名同样视为未分组。
 */
function normalizeFolderName(raw) {
  const name = stripTags(raw).trim();
  if (!name) return '';
  return Array.from(name).length > MAX_GROUP_LENGTH ? '' : name;
}

/**
 * 解析 Netscape bookmark HTML（Chrome/Firefox/Safari 导出格式）。
 * 支持嵌套 <DL> 文件夹（取最内层 <H3> 作为分组）、TAGS 属性、<DD> 描述与 HTML 实体。
 * 根层书签 = 未分组；旧版（无 H3）HTML 导入后全部未分组。
 */
export function parseNetscapeHtml(html) {
  if (typeof html !== 'string') throw new HttpError(400, 'invalid_data', '导入数据必须是文本');
  const source = html.replace(/<!--[\s\S]*?-->/g, ''); // 去掉注释，避免误命中示例标签
  const items = [];
  const groupStack = ['']; // 根层 = 未分组
  let currentGroup = '';
  let pendingFolder = null; // 刚读到 <H3>，等下一个 <DL> 入栈
  let lastItem = null;

  const tokenRe =
    /<dl\b[^>]*>|<\/dl\s*>|<h3\b[^>]*>([\s\S]*?)<\/h3\s*>|<a\b([^>]*)>([\s\S]*?)<\/a\s*>|<dd\b[^>]*>([\s\S]*?)(?=<dt\b|<dl\b|<\/dl\s*>|$)/gi;
  let match;
  while ((match = tokenRe.exec(source)) !== null) {
    const token = match[0];
    if (/^<dl\b/i.test(token)) {
      const nextGroup = pendingFolder !== null ? pendingFolder : currentGroup;
      groupStack.push(nextGroup);
      currentGroup = nextGroup;
      pendingFolder = null;
      continue;
    }
    if (/^<\/dl/i.test(token)) {
      if (groupStack.length > 1) groupStack.pop();
      currentGroup = groupStack[groupStack.length - 1];
      continue;
    }
    if (/^<h3\b/i.test(token)) {
      pendingFolder = normalizeFolderName(match[1]);
      continue;
    }
    if (/^<a\b/i.test(token)) {
      const attrs = parseAttributes(match[2]);
      if (!attrs.HREF) continue;
      const item = buildItem(attrs, match[3], '');
      item.group = currentGroup;
      items.push(item);
      lastItem = item;
      continue;
    }
    if (/^<dd\b/i.test(token) && lastItem) {
      const description = stripTags(match[4] || '').slice(0, 2000);
      if (description) lastItem.description = description;
    }
  }
  return items;
}

/** 解析 JSON 导入数据：支持 {version,bookmarks:[...]} 或裸数组（带 group 字段） */
export function parseJsonImport(data) {
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new HttpError(400, 'invalid_data', 'JSON 格式不正确');
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray(parsed.bookmarks)
      ? parsed.bookmarks
      : null;
  if (!list) throw new HttpError(400, 'invalid_data', 'JSON 中缺少 bookmarks 数组');
  return list.map((item) => {
    const source = item && typeof item === 'object' ? item : {};
    return {
      url: typeof source.url === 'string' ? source.url : '',
      title: typeof source.title === 'string' ? source.title : '',
      description: typeof source.description === 'string' ? source.description : '',
      tags: source.tags,
      group: typeof source.group === 'string' ? source.group : '',
      isFavorite: source.isFavorite === true || source.isFavorite === 1,
      createdAt: Number.isFinite(source.createdAt) ? Number(source.createdAt) : undefined,
    };
  });
}

function bookmarkLines(bookmark, indent) {
  const addDate = Math.floor(Number(bookmark.createdAt) / 1000);
  const modified = Math.floor(Number(bookmark.updatedAt) / 1000);
  const tags =
    Array.isArray(bookmark.tags) && bookmark.tags.length > 0
      ? ` TAGS="${escapeHtml(bookmark.tags.join(','))}"`
      : '';
  const lines = [
    `${indent}<DT><A HREF="${escapeHtml(bookmark.url)}" ADD_DATE="${addDate}" LAST_MODIFIED="${modified}"${tags}>${escapeHtml(bookmark.title)}</A>`,
  ];
  if (bookmark.description) {
    lines.push(`${indent}<DD>${escapeHtml(String(bookmark.description).replace(/\s+/g, ' '))}`);
  }
  return lines;
}

/**
 * Bookmark[] → 标准 Netscape HTML（可被 Chrome 或本站再次导入）。
 * 每个分组包一层 <DT><H3>分组名</H3><DL>…</DL>，未分组书签放在根 <DL>。
 */
export function bookmarksToNetscapeHtml(bookmarks) {
  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<!-- This is an automatically generated file.',
    '     It will be read and overwritten.',
    '     DO NOT EDIT! -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Bookmarks</TITLE>',
    '<H1>Bookmarks</H1>',
    '<DL><p>',
  ];

  // 根层：未分组
  for (const bookmark of bookmarks) {
    if (!bookmark.group) lines.push(...bookmarkLines(bookmark, '    '));
  }

  // 分组层：按名称排序，保证导出稳定
  const groups = [...new Set(bookmarks.map((bookmark) => bookmark.group).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, 'zh-Hans-CN'),
  );
  for (const group of groups) {
    lines.push(`    <DT><H3>${escapeHtml(group)}</H3>`);
    lines.push('    <DL><p>');
    for (const bookmark of bookmarks) {
      if (bookmark.group === group) lines.push(...bookmarkLines(bookmark, '        '));
    }
    lines.push('    </DL><p>');
  }
  lines.push('</DL><p>', '');
  return lines.join('\n');
}

/** Bookmark[] → JSON 导出（不含 user_id / 其他用户信息；含 group） */
export function bookmarksToJsonExport(bookmarks) {
  return JSON.stringify({ version: 1, exportedAt: Date.now(), bookmarks }, null, 2);
}

// 供测试/调试时复用的实体解码
export { decodeEntities };
