/**
 * store.js — 前端单一数据源
 * 数据一次性加载到内存，搜索/筛选/排序全部在前端即时完成（零请求、零延迟）。
 * 用 localStorage 缓存上一次结果，刷新页面先出内容再静默校验，避免加载闪烁。
 */

import { api, apiMeta } from './api.js';
import { hostOf, isLanUrl, prettyHost, resolveDualUrls } from './dom.js';
import { pinyinIndexOf } from './pinyin.js';

const CACHE_KEY = 'bm.state.v1';
const NET_MODE_KEY = 'bm.net-mode';

function readInitialNetMode() {
  try {
    const v = localStorage.getItem(NET_MODE_KEY);
    if (v === 'auto' || v === 'lan' || v === 'public') return v;
  } catch {
    /* ignore */
  }
  return 'auto';
}

export const state = {
  user: null,
  items: [],
  tags: [], // [{name, count}]
  groups: [], // v1.3 [{name, count}]（不含未分组）
  stats: null, // {total, tags, clicks, users}
  /** v1.3：筛选可叠加（分组 AND 标签 AND 收藏 AND 关键词） */
  filters: { fav: false, group: null, ungrouped: false, tag: null },
  sort: 'created', // created | clicked | popular | title | custom
  query: '',
  selectedId: null,
  ready: false,
  error: null,
  /** 数据版本号：每次数据变化 +1，渲染层用它判断要不要重建 DOM */
  version: 0,
  /** 服务端数据指纹（ETag/rev），用于条件请求与写后校准 */
  rev: '',
  /** 是否处于「离线/请求失败，正在显示本地缓存」状态 */
  offline: false,
  /** 是否已经和服务器同步过一次（避免离线提示误报） */
  synced: false,
  /** v1.5 批量多选模式 */
  batchMode: false,
  checkedIds: new Set(),
  /** v1.7 双地址访问模式：auto(自动探测内网) | lan(优先内网) | public(优先公网) */
  netMode: readInitialNetMode(),
  /** 自动探测结果：null(未探测) | true(内网可达) | false(内网不可达) */
  lanReachable: null,
};

export function bumpVersion() {
  state.version = (state.version || 0) + 1;
}

const listeners = new Set();

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function emit() {
  for (const fn of [...listeners]) fn(state);
}

/* ---------- 数据规范化（字段名以 SPEC 第 6 节为准，宽松兼容下划线写法） ---------- */
export function normalizeItem(raw) {
  const item = {
    id: Number(raw.id),
    url: String(raw.url ?? ''),
    title: String(raw.title ?? ''),
    description: String(raw.description ?? ''),
    tags: Array.isArray(raw.tags) ? raw.tags.filter((t) => typeof t === 'string') : [],
    group: normalizeGroupName(raw.group ?? raw.group_name ?? ''),
    sortOrder: Number(raw.sortOrder ?? raw.sort_order ?? 0) || 0,
    isFavorite: Boolean(raw.isFavorite ?? raw.is_favorite ?? false),
    clickCount: Number(raw.clickCount ?? raw.click_count ?? 0) || 0,
    createdAt: Number(raw.createdAt ?? raw.created_at ?? 0) || 0,
    updatedAt: Number(raw.updatedAt ?? raw.updated_at ?? 0) || 0,
    lastClickedAt: raw.lastClickedAt ?? raw.last_clicked_at ?? null,
    customIcon: String(raw.customIcon ?? ''),
    altUrl: String(raw.altUrl ?? raw.alt_url ?? ''),
  };
  item._hay = haystackOf(item);
  return item;
}

/* ---------- v1.3 分组：纯函数 ---------- */
export const GROUP_MAX = 32;

/** 分组名规范化：折叠空白 + trim + 截到 32（与服务端/后端一致） */
export function normalizeGroupName(raw) {
  return String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, GROUP_MAX);
}

/** 从书签列表推算分组：排除未分组，count 降序、同数按名称升序 */
export function groupStats(list = state.items) {
  /** @type {Map<string, number>} */
  const map = new Map();
  for (const item of list) {
    const name = normalizeGroupName(item && item.group);
    if (!name) continue;
    map.set(name, (map.get(name) || 0) + 1);
  }
  return [...map.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

/** 未分组书签数量 */
export function ungroupedCount(list = state.items) {
  return list.reduce((n, item) => (normalizeGroupName(item && item.group) ? n : n + 1), 0);
}

function haystackOf(item) {
  const textParts = [
    item.title,
    item.description,
    item.tags.join(' '),
    item.group,
  ];
  const pinyinParts = textParts.map((s) => pinyinIndexOf(s)).filter(Boolean);
  return [
    item.title,
    item.url,
    item.altUrl || '',
    hostOf(item.url),
    prettyHost(item.url),
    item.altUrl ? prettyHost(item.altUrl) : '',
    item.description,
    item.tags.join(' '),
    item.group,
    ...pinyinParts,
  ]
    .join('\n')
    .toLowerCase();
}

function normalizeGroupList(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list
    .filter((g) => g && typeof g.name === 'string' && normalizeGroupName(g.name))
    .map((g) => ({ name: normalizeGroupName(g.name), count: Number(g.count) || 0 }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

function normalizeTagList(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list
    .filter((t) => t && typeof t.name === 'string')
    .map((t) => ({ name: t.name, count: Number(t.count) || 0 }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

/* ---------- 缓存（v1.2：key 带 userId，隔离铁律） ---------- */
const CACHE_PREFIX = 'bm.state.v2:';
const LAST_USER_KEY = 'bm.state.v2.last';
const LEGACY_KEYS = ['bm.state.v1'];

export function cacheKeyFor(userId) {
  return `${CACHE_PREFIX}${userId}`;
}

export function readLastUserId() {
  try {
    const raw = localStorage.getItem(LAST_USER_KEY);
    const id = raw ? Number(raw) : 0;
    return id > 0 ? id : null;
  } catch {
    return null;
  }
}

/** 读缓存：默认读「上次登录用户」的那份；key 含 userId，换账号不会串数据 */
export function readCache(userId = readLastUserId()) {
  if (!userId) return null;
  try {
    const raw = localStorage.getItem(cacheKeyFor(userId));
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || !data.user || Number(data.user.id) !== Number(userId) || !Array.isArray(data.items)) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

export function writeCache() {
  const userId = state.user && Number(state.user.id);
  if (!userId) return;
  try {
    localStorage.setItem(
      cacheKeyFor(userId),
      JSON.stringify({
        v: 2,
        at: Date.now(),
        user: state.user,
        items: state.items,
        tags: state.tags,
        groups: state.groups,
        stats: state.stats,
        rev: state.rev || '',
      }),
    );
    localStorage.setItem(LAST_USER_KEY, String(userId));
  } catch {
    /* 空间不足/隐私模式：放弃缓存，不影响使用 */
  }
}

/** 清掉某个用户（默认当前用户）的缓存与指针 */
export function clearCache(userId = state.user && Number(state.user.id)) {
  try {
    if (userId) localStorage.removeItem(cacheKeyFor(userId));
    localStorage.removeItem(LAST_USER_KEY);
    for (const key of LEGACY_KEYS) localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

/** 退出登录 / 换账号：清掉所有用户的数据缓存，绝不残留上一个账号 */
export function clearAllCaches() {
  try {
    const keys = new Set();
    // 两种枚举方式都试：部分环境（如测试桩）只实现其一
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key) keys.add(key);
      }
    } catch {
      /* ignore */
    }
    try {
      for (const key of Object.keys(localStorage)) keys.add(key);
    } catch {
      /* ignore */
    }
    for (const key of keys) {
      if (key.startsWith(CACHE_PREFIX) || LEGACY_KEYS.includes(key) || key === LAST_USER_KEY) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    /* ignore */
  }
}

/** 先把缓存画出来（首屏无闪烁），随后由 bootstrap() 校验并增量更新 */
export function applyCache(cache) {
  state.user = cache.user;
  state.items = (cache.items || []).map(normalizeItem);
  state.tags = normalizeTagList(cache.tags);
  // v1.3：老缓存没有 groups 字段 → 从 items 现算；缓存 key 前缀保持不变
  state.groups = Array.isArray(cache.groups) ? normalizeGroupList(cache.groups) : groupStats(state.items);
  state.stats = cache.stats || null;
  state.rev = String(cache.rev || '');
  state.ready = true;
  bumpVersion();
  emit();
}

/* ---------- 离线状态 ---------- */
export function setOffline(value) {
  const next = Boolean(value);
  if (state.offline === next) return;
  state.offline = next;
  emit();
}

/** 写操作后：用响应里的 rev/ETag 校准本地缓存，免回拉 */
export function syncRevFromApi() {
  if (apiMeta.rev && apiMeta.rev !== state.rev) {
    state.rev = apiMeta.rev;
    writeCache();
  }
}

/** 把 200 响应写进 store（保留搜索词与滚动位置，只做增量重绘） */
function applyBootstrap(data) {
  const scrollY = typeof window !== 'undefined' ? window.scrollY || 0 : 0;
  const items = ((data && data.items) || []).map(normalizeItem);
  state.items = items;
  // 旧后端只返回 {items}：tags/stats 就地推算，保证界面不缺块
  state.tags = Array.isArray(data && data.tags) ? normalizeTagList(data.tags) : tagCounts(items);
  state.groups = Array.isArray(data && data.groups) ? normalizeGroupList(data.groups) : groupStats(items);
  state.stats =
    (data && data.stats) || {
      total: items.length,
      tags: state.tags.length,
      clicks: items.reduce((n, item) => n + (Number(item.clickCount) || 0), 0),
      users: 0,
    };
  state.rev = String((data && data.rev) || apiMeta.rev || '');
  state.ready = true;
  state.error = null;
  state.synced = true;
  pruneStaleFilters();
  bumpVersion();
  writeCache();
  setOffline(false);
  emit();
  // 增量重绘后如果高度变化把滚动位置拉回来（不打断用户正在看的位置）
  if (typeof window !== 'undefined') {
    const after = window.scrollY || 0;
    if (Math.abs(after - scrollY) > 1) window.scrollTo(0, scrollY);
  }
}

/**
 * v1.2：缓存优先 + 条件校验
 * - 带缓存里的 rev 发 If-None-Match
 * - 304 → 什么都不做（不重绘、不闪、不抢输入焦点）
 * - 200 → 更新 store/缓存/rev + 增量重绘
 * - 网络失败 / 3 秒超时 → 保留缓存并标记离线
 */
export async function bootstrap() {
  let res;
  try {
    res = await api.bootstrap(state.rev || '');
  } catch (err) {
    if (state.ready) {
      setOffline(true);
      if (!state.rev) state.rev = '';
      return { ok: false, notModified: false, offline: true, error: err };
    }
    throw err;
  }

  if (res && res.notModified) {
    state.synced = true;
    state.error = null;
    if (!state.rev && res.rev) state.rev = res.rev;
    if (state.rev) writeCache();
    setOffline(false);
    return { ok: true, notModified: true };
  }

  applyBootstrap(res);
  return { ok: true, notModified: false };
}

/** 兼容旧调用名（action/dialogs 里还在用 reload） */
export async function reload() {
  return bootstrap();
}

/**
 * 拉取会话用户信息（不走缓存）
 */
export async function loadMe() {
  const res = await api.me();
  state.user = (res && res.user) || null;
  return state.user;
}

/* ---------- 派生数据 ---------- */
export function byId(id) {
  const num = Number(id);
  return state.items.find((item) => item.id === num) || null;
}

export function favoriteCount() {
  return state.items.reduce((n, item) => (item.isFavorite ? n + 1 : n), 0);
}

export function tagCounts(list = state.items) {
  /** @type {Map<string, {name:string, count:number}>} */
  const map = new Map();
  for (const item of list) {
    for (const raw of item.tags) {
      const key = raw.toLowerCase();
      const entry = map.get(key);
      if (entry) entry.count += 1;
      else map.set(key, { name: raw, count: 1 });
    }
  }
  return [...map.values()].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN'),
  );
}

/* ---------- v1.4：自定义顺序工具 ---------- */

/** 自定义顺序下的完整 id 列表（不受筛选影响） */
export function customOrderedIds() {
  return orderByCustom(state.items).map((item) => item.id);
}

/** 把 id 数组写成 sortOrder（乐观本地更新；rev 由写响应校准） */
export function applyOrderIds(ids) {
  const seen = new Set();
  const index = new Map();
  (ids || []).forEach((id) => {
    const num = Number(id);
    if (!Number.isSafeInteger(num) || num <= 0 || seen.has(num)) return;
    seen.add(num);
    index.set(num, index.size);
  });
  let changed = false;
  state.items = state.items.map((item) => {
    if (!index.has(item.id)) return item;
    const next = index.get(item.id);
    if ((Number(item.sortOrder) || 0) === next) return item;
    changed = true;
    return { ...item, sortOrder: next };
  });
  if (!changed) return false;
  bumpVersion();
  writeCache();
  emit();
  return true;
}

/**
 * 把「可见书签」的新顺序合并进完整顺序：
 * 被筛掉的条目保持原来的相对位置，只替换可见条目的槽位。
 */
export function mergeVisibleOrder(visibleIds) {
  const ordered = (visibleIds || []).map(Number);
  const visible = new Set(ordered);
  const full = customOrderedIds();
  let cursor = 0;
  return full.map((id) => (visible.has(id) ? ordered[cursor++] : id));
}

/** 当前应显示的书签（筛选 + 搜索 + 排序） */
export function visibleItems() {
  const tokens = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let list = state.items;

  const f = state.filters;
  if (f.fav) list = list.filter((item) => item.isFavorite);
  if (f.tag) {
    const name = f.tag.toLowerCase();
    list = list.filter((item) => item.tags.some((t) => t.toLowerCase() === name));
  }
  if (f.group) list = list.filter((item) => item.group === f.group);
  if (f.ungrouped) list = list.filter((item) => !item.group);

  if (tokens.length) {
    list = list.filter((item) => tokens.every((t) => matchesToken(item, t)));
  }

  return sortItems(list);
}

/**
 * 关键字 + 拼音匹配：
 * - 支持前缀关键字：#标签 / tag:词 / g:分组 / group:分组 / is:fav / is:lan / is:dual
 * - 普通词匹配标题、网址、备用网址、描述、标签、分组及其中文全拼与首字母
 */
function matchesToken(item, token) {
  if (token === 'is:fav' || token === 'fav:') return Boolean(item.isFavorite);
  if (token === 'is:lan' || token === 'lan:') {
    return isLanUrl(item.url) || (Boolean(item.altUrl) && isLanUrl(item.altUrl));
  }
  if (token === 'is:dual' || token === 'dual:') return Boolean(item.altUrl);

  if ((token.startsWith('#') && token.length > 1) || token.startsWith('tag:')) {
    const kw = token.startsWith('#') ? token.slice(1) : token.slice(4);
    if (!kw) return true;
    return item.tags.some((tag) => {
      const low = tag.toLowerCase();
      return low.includes(kw) || pinyinIndexOf(tag).includes(kw);
    });
  }
  if (token.startsWith('g:') || token.startsWith('group:')) {
    const kw = token.startsWith('g:') ? token.slice(2) : token.slice(6);
    if (!kw) return true;
    const g = String(item.group || '');
    return g.toLowerCase().includes(kw) || pinyinIndexOf(g).includes(kw);
  }
  return item._hay.includes(token);
}

/**
 * 自定义顺序：sortOrder 升序。
 * 旧数据 sortOrder 全为 0（或全相等）时按 createdAt DESC 兜底，避免随机顺序。
 */
function orderByCustom(list) {
  const copy = list.slice();
  const first = copy.length ? Number(copy[0].sortOrder) || 0 : 0;
  const allSame = copy.every((item) => (Number(item.sortOrder) || 0) === first);
  if (allSame) {
    copy.sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);
  } else {
    copy.sort(
      (a, b) =>
        (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0) ||
        b.createdAt - a.createdAt ||
        b.id - a.id,
    );
  }
  return copy;
}

function sortItems(list) {
  const copy = list.slice();
  switch (state.sort) {
    case 'custom':
      return orderByCustom(copy);
    case 'title':
      copy.sort((a, b) => a.title.localeCompare(b.title, 'zh-Hans-CN') || a.id - b.id);
      break;
    case 'popular':
      copy.sort((a, b) => b.clickCount - a.clickCount || b.createdAt - a.createdAt);
      break;
    case 'clicked':
      copy.sort(
        (a, b) =>
          (Number(b.lastClickedAt) || 0) - (Number(a.lastClickedAt) || 0) ||
          b.clickCount - a.clickCount,
      );
      break;
    default:
      copy.sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);
  }
  return copy;
}

/* ---------- 交互状态 ---------- */
export function setQuery(query) {
  const next = String(query ?? '');
  if (state.query === next) return;
  state.query = next;
  state.selectedId = null;
  emit();
}

export function setSort(sort) {
  if (state.sort === sort) return;
  state.sort = sort;
  state.selectedId = null;
  emit();
}

/** 是否有任何筛选（不含搜索词） */
export function hasActiveFilters() {
  const f = state.filters;
  return Boolean(f.fav || f.tag || f.group || f.ungrouped);
}

/** 当前筛选数量（结果栏用） */
export function activeFilterCount() {
  const f = state.filters;
  return [f.fav, Boolean(f.tag), Boolean(f.group), f.ungrouped].filter(Boolean).length;
}

/**
 * 合并式设置筛选（v1.3：各维度可叠加，AND 关系）
 * @param {{fav?:boolean, tag?:string|null, group?:string|null, ungrouped?:boolean}} patch
 */
export function setFilters(patch = {}) {
  const next = { ...state.filters, ...patch };
  next.tag = next.tag || null;
  next.group = next.group ? normalizeGroupName(next.group) : null;
  next.fav = Boolean(next.fav);
  next.ungrouped = Boolean(next.ungrouped);
  if (
    next.fav === state.filters.fav &&
    next.tag === state.filters.tag &&
    next.group === state.filters.group &&
    next.ungrouped === state.filters.ungrouped
  ) {
    return;
  }
  state.filters = next;
  state.selectedId = null;
  emit();
}

export function toggleFavFilter() {
  setFilters({ fav: !state.filters.fav });
}

export function toggleTagFilter(name) {
  const active = state.filters.tag === name;
  setFilters({ tag: active ? null : name });
}

export function toggleGroupFilter(name) {
  const group = normalizeGroupName(name);
  if (!group) return;
  const active = state.filters.group === group;
  setFilters({ group: active ? null : group, ungrouped: false });
}

export function toggleUngroupedFilter() {
  setFilters({ ungrouped: !state.filters.ungrouped, group: null });
}

export function clearFilters() {
  setFilters({ fav: false, tag: null, group: null, ungrouped: false });
}

/** 清掉已经不存在（被删/改名）的标签/分组筛选 */
function pruneStaleFilters() {
  const patch = {};
  if (state.filters.tag) {
    const alive = state.tags.some((t) => t.name.toLowerCase() === state.filters.tag.toLowerCase());
    if (!alive) patch.tag = null;
  }
  if (state.filters.group) {
    const alive = state.groups.some((g) => g.name === state.filters.group);
    if (!alive) patch.group = null;
  }
  if (state.filters.ungrouped && ungroupedCount() === 0) patch.ungrouped = false;
  if (Object.keys(patch).length) state.filters = { ...state.filters, ...patch };
}

/* ---------- v1.3：分组改名 / 删除后的本地同步（乐观，rev 由响应校准） ---------- */
export function renameGroupLocal(from, to) {
  const target = normalizeGroupName(to);
  if (!target) return;
  state.items = state.items.map((item) => (item.group === from ? { ...item, group: target, _hay: haystackOf({ ...item, group: target }) } : item));
  bumpVersion();
  refreshDerived();
  writeCache();
  emit();
}

export function removeGroupLocal(name) {
  state.items = state.items.map((item) => (item.group === name ? { ...item, group: '', _hay: haystackOf({ ...item, group: '' }) } : item));
  bumpVersion();
  refreshDerived();
  writeCache();
  emit();
}

/** 键盘上下移动选中项；delta=1 向下 */
export function moveSelection(delta) {
  const list = visibleItems();
  if (!list.length) {
    if (state.selectedId !== null) {
      state.selectedId = null;
      emit();
    }
    return;
  }
  const index = list.findIndex((item) => item.id === state.selectedId);
  let next;
  if (index < 0) next = delta > 0 ? 0 : list.length - 1;
  else next = Math.min(list.length - 1, Math.max(0, index + delta));
  state.selectedId = list[next].id;
  emit();
  return list[next];
}

export function clearSelection() {
  if (state.selectedId === null) return;
  state.selectedId = null;
  emit();
}

/** 当前选中（或第一条）书签，用于 Enter 打开 */
export function selectedOrFirst() {
  const list = visibleItems();
  if (!list.length) return null;
  const hit = list.find((item) => item.id === state.selectedId);
  return hit || list[0];
}

/* ---------- 本地变更（保持排序/标签/统计一致，无需刷新页面） ---------- */
export function upsertItem(raw) {
  const item = normalizeItem(raw);
  const index = state.items.findIndex((x) => x.id === item.id);
  if (index >= 0) state.items[index] = item;
  else state.items.unshift(item);
  bumpVersion();
  refreshDerived();
  syncRevFromApi();
  writeCache();
  emit();
  return item;
}

export function removeItem(id) {
  const num = Number(id);
  state.items = state.items.filter((item) => item.id !== num);
  if (state.selectedId === num) state.selectedId = null;
  state.checkedIds.delete(num);
  bumpVersion();
  refreshDerived();
  syncRevFromApi();
  writeCache();
  emit();
}

/* ---------- v1.5 批量多选 ---------- */
export function setBatchMode(on) {
  const next = Boolean(on);
  if (state.batchMode === next) return;
  state.batchMode = next;
  if (!next) state.checkedIds.clear();
  emit();
}

export function toggleChecked(id) {
  const num = Number(id);
  if (!Number.isFinite(num)) return;
  if (state.checkedIds.has(num)) state.checkedIds.delete(num);
  else state.checkedIds.add(num);
  emit();
}

export function selectAllVisible() {
  const visible = visibleItems();
  if (!visible.length) return;
  const allChecked = visible.every((item) => state.checkedIds.has(item.id));
  if (allChecked) {
    for (const item of visible) state.checkedIds.delete(item.id);
  } else {
    for (const item of visible) state.checkedIds.add(item.id);
  }
  emit();
}

export function batchDeleteLocal(ids) {
  const idSet = new Set(ids.map(Number));
  state.items = state.items.filter((item) => !idSet.has(item.id));
  if (state.selectedId !== null && idSet.has(state.selectedId)) state.selectedId = null;
  for (const id of idSet) state.checkedIds.delete(id);
  bumpVersion();
  refreshDerived();
  syncRevFromApi();
  writeCache();
  emit();
}

export function batchMoveGroupLocal(ids, group) {
  const idSet = new Set(ids.map(Number));
  const target = normalizeGroupName(group);
  state.items = state.items.map((item) => {
    if (!idSet.has(item.id)) return item;
    const next = { ...item, group: target };
    next._hay = haystackOf(next);
    return next;
  });
  bumpVersion();
  refreshDerived();
  syncRevFromApi();
  writeCache();
  emit();
}

export function batchAddTagsLocal(ids, tagsToAdd) {
  const idSet = new Set(ids.map(Number));
  state.items = state.items.map((item) => {
    if (!idSet.has(item.id)) return item;
    const seen = new Set(item.tags.map((t) => t.toLowerCase()));
    const merged = [...item.tags];
    for (const tag of tagsToAdd) {
      if (merged.length >= 20) break;
      const key = tag.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(tag);
    }
    const next = { ...item, tags: merged };
    next._hay = haystackOf(next);
    return next;
  });
  bumpVersion();
  refreshDerived();
  syncRevFromApi();
  writeCache();
  emit();
}

export function refreshDerived() {
  state.tags = tagCounts();
  state.groups = groupStats();
  // 被筛选掉的标签/分组不存在了（被删/被改名）→ 自动取消该维度
  pruneStaleFilters();
  const clicks = state.items.reduce((n, item) => n + (item.clickCount || 0), 0);
  state.stats = {
    total: state.items.length,
    tags: state.tags.length,
    clicks,
    users: state.stats ? Number(state.stats.users) || 0 : 0,
  };
}

/* ---------- v1.7 双地址（内网 / 公网）自动判断与手动切换 ---------- */
export function hasAnyDualUrl() {
  return state.items.some((item) => Boolean(item && item.altUrl));
}

export function setNetMode(mode) {
  const next = mode === 'lan' || mode === 'public' ? mode : 'auto';
  if (state.netMode === next) return;
  state.netMode = next;
  try {
    localStorage.setItem(NET_MODE_KEY, next);
  } catch {
    /* ignore */
  }
  emit();
  if (next === 'auto') probeLanReachability(true).catch(() => {});
}

let lastProbeAt = 0;
let probePromise = null;

/** 后台快速探测内网可达性（no-cors 600ms 超时），避免点击书签时异步弹窗被浏览器拦截 */
export async function probeLanReachability(force = false) {
  if (!force && Date.now() - lastProbeAt < 30000 && state.lanReachable !== null) {
    return state.lanReachable;
  }
  if (probePromise) return probePromise;

  const dualItems = state.items.map((item) => resolveDualUrls(item)).filter((d) => d.isLanPublicPair && d.lanUrl);
  if (!dualItems.length) return null;
  // 优先探测 https 内网地址（若存在），避免在 HTTPS 页面触发 Mixed Content 拦截
  const pick = dualItems.find((d) => d.lanUrl.startsWith('https://')) || dualItems[0];
  let probeUrl;
  try {
    probeUrl = `${new URL(pick.lanUrl).origin}/`;
  } catch {
    return null;
  }

  probePromise = (async () => {
    let reachable = false;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 600);
      await fetch(probeUrl, { mode: 'no-cors', cache: 'no-store', signal: ctrl.signal });
      clearTimeout(timer);
      reachable = true;
    } catch {
      reachable = false;
    }
    lastProbeAt = Date.now();
    if (state.lanReachable !== reachable) {
      state.lanReachable = reachable;
      emit();
    }
    return reachable;
  })().finally(() => {
    probePromise = null;
  });
  return probePromise;
}

/** 按当前网络模式返回书签的首选访问地址与备选地址 */
export function activeUrlsFor(item) {
  const dual = resolveDualUrls(item);
  if (!dual.hasDual) {
    return { primary: item.url, secondary: '', primaryLabel: '', secondaryLabel: '' };
  }
  const preferLan =
    state.netMode === 'lan' || (state.netMode === 'auto' && state.lanReachable === true);
  if (dual.isLanPublicPair) {
    return preferLan
      ? { primary: dual.lanUrl, secondary: dual.publicUrl, primaryLabel: '内网', secondaryLabel: '公网' }
      : { primary: dual.publicUrl, secondary: dual.lanUrl, primaryLabel: '公网', secondaryLabel: '内网' };
  }
  return preferLan
    ? { primary: dual.lanUrl, secondary: dual.publicUrl, primaryLabel: '主址', secondaryLabel: '备址' }
    : { primary: dual.publicUrl, secondary: dual.lanUrl, primaryLabel: '备址', secondaryLabel: '主址' };
}

export function preferredUrlFor(item) {
  return activeUrlsFor(item).primary;
}
