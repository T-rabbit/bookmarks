/**
 * render.js — 视图渲染
 * 单一数据源在 store，渲染函数只读状态 + 生成 DOM。
 * 全部文本走 textContent，绝不拼 HTML 字符串。
 */

import * as store from './store.js';
import * as actions from './actions.js';
import * as groups from './groups.js';
import { el, clear, prettyHost, faviconFor, timeAgo, isHttpUrl } from './dom.js';
import { icon } from './icons.js';

const $ = (id) => document.getElementById(id);

const slot = () => $('grid-slot');

/* ---------- v1.3 分组区折叠状态（存 localStorage） ---------- */
const GROUPS_COLLAPSED_KEY = 'bm.groups-collapsed';

export function groupsCollapsed() {
  try {
    return localStorage.getItem(GROUPS_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function toggleGroupsCollapsed() {
  const next = !groupsCollapsed();
  try {
    localStorage.setItem(GROUPS_COLLAPSED_KEY, next ? '1' : '0');
  } catch {
    /* ignore */
  }
  renderSidebar();
  return next;
}

/* =========================================================
   书签卡片
   ========================================================= */
function cardFor(item, position = null) {
  const urls = store.activeUrlsFor(item);
  const activeUrl = urls.primary || item.url;
  const host = prettyHost(activeUrl);
  const posLabel = position ? `，第 ${position.index} 项，共 ${position.total} 项` : '';
  const batchMode = Boolean(store.state.batchMode);
  const checked = batchMode && store.state.checkedIds.has(item.id);
  const card = el('article', {
    class: `card${state_selected(item.id) ? ' is-selected' : ''}${batchMode ? ' is-batch' : ''}${checked ? ' is-checked' : ''}`,
    'data-id': String(item.id),
    role: 'listitem',
    tabindex: '0',
    'aria-label': `${item.title || host}，${host}${posLabel}`,
  });

  const titleNode = item.title || host;
  const titleProps = {
    class: 'card-title',
    title: urls.secondary
      ? `${titleNode}\n${urls.primaryLabel}：${activeUrl}\n${urls.secondaryLabel}：${urls.secondary}`
      : `${titleNode}\n${activeUrl}`,
  };
  // 只有 http/https 才渲染成真链接，其余（理论上后端已拦）只显示文本
  const titleLink = isHttpUrl(activeUrl)
    ? el('a', { ...titleProps, href: activeUrl, target: '_blank', rel: 'noopener noreferrer' })
    : el('span', titleProps);
  titleLink.append(document.createTextNode(titleNode));

  const star = el(
    'button',
    {
      class: `star-btn${item.isFavorite ? ' is-on' : ''}`,
      type: 'button',
      'data-act': 'fav',
      'aria-pressed': String(item.isFavorite),
      'aria-label': item.isFavorite ? '取消收藏' : '收藏',
      title: item.isFavorite ? '取消收藏' : '收藏（常用网站置顶到收藏夹）',
    },
    icon('star', { size: 15, filled: item.isFavorite, stroke: 1.6 }),
  );

  const head = el(
    'div',
    { class: 'card-head' },
    batchMode
      ? el(
          'button',
          {
            class: `card-check${checked ? ' is-on' : ''}`,
            type: 'button',
            'data-act': 'batch-check',
            'aria-pressed': String(checked),
            'aria-label': checked ? '取消选中' : '选中此书签',
          },
          checked ? icon('check', { size: 13, stroke: 2.6 }) : null,
        )
      : null,
    faviconFor(item),
    el('div', { class: 'card-title-wrap' }, titleLink, el('span', { class: 'card-domain', text: host })),
    star,
  );

  const nodes = [head];

  if (item.description) {
    nodes.push(el('p', { class: 'card-desc', text: item.description }));
  }

  const tags = el('div', { class: 'card-tags' });
  // v1.7：双地址（内网/公网）一键切换访问按钮
  if (urls.secondary) {
    tags.append(
      el(
        'button',
        {
          class: 'chip chip-alt',
          type: 'button',
          'data-act': 'open-alt',
          'data-url': urls.secondary,
          title: `使用${urls.secondaryLabel}地址打开：${urls.secondary}`,
        },
        icon('external', { size: 10, stroke: 2.2 }),
        el('span', { class: 'chip-text', text: urls.secondaryLabel }),
      ),
    );
  }
  // v1.3：有分组时，在标签 chips 前显示分组小徽章（点击 = 只看这个分组）
  if (item.group) {
    tags.append(
      el(
        'button',
        {
          class: 'chip chip-group',
          type: 'button',
          'data-act': 'filter-group',
          'data-group': item.group,
          title: `只看分组「${item.group}」`,
        },
        icon('folder', { size: 11, stroke: 2 }),
        el('span', { class: 'chip-text', text: item.group }),
      ),
    );
  }
  for (const tag of item.tags.slice(0, 6)) {
    tags.append(
      el('button', {
        class: 'chip',
        type: 'button',
        'data-act': 'filter-tag',
        'data-tag': tag,
        title: `只看「${tag}」`,
        text: tag,
      }),
    );
  }

  const meta = [];
  if (item.clickCount > 0) meta.push(`点击 ${item.clickCount} 次`);
  if (item.createdAt) meta.push(`添加于 ${timeAgo(item.createdAt)}`);

  const cardActions = el(
    'div',
    { class: 'card-actions' },
    // v1.4：拖拽手柄（只有它能起拖；触屏长按 250ms）
    el(
      'button',
      {
        class: 'icon-btn drag-handle',
        type: 'button',
        'data-act': 'drag-handle',
        'aria-label': '拖动排序',
        title: '拖动排序（触屏长按；键盘可 Alt+↑/↓）',
      },
      icon('grip', { size: 14 }),
    ),
    el(
      'button',
      { class: 'icon-btn', type: 'button', 'data-act': 'move-group', 'aria-label': '移到分组', title: '移到分组', 'aria-haspopup': 'menu' },
      icon('folder-move', { size: 14 }),
    ),
    el('button', { class: 'icon-btn', type: 'button', 'data-act': 'edit', 'aria-label': '编辑', title: `编辑${meta.length ? `（${meta.join(' · ')}）` : ''}` }, icon('pencil', { size: 14 })),
    el('button', { class: 'icon-btn', type: 'button', 'data-act': 'copy', 'aria-label': '复制链接', title: '复制链接' }, icon('copy', { size: 14 })),
    el('button', { class: 'icon-btn danger', type: 'button', 'data-act': 'delete', 'aria-label': '删除', title: '删除' }, icon('trash', { size: 14 })),
  );

  nodes.push(el('div', { class: 'card-foot' }, tags, cardActions));

  card.append(...nodes);
  return card;
}

function state_selected(id) {
  return store.state.selectedId === id;
}

/* =========================================================
   空状态
   ========================================================= */
function quickAddForm() {
  const input = el('input', {
    class: 'input',
    type: 'text',
    inputmode: 'url',
    placeholder: '粘贴网址，回车保存',
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-label': '粘贴网址',
  });
  const form = el(
    'form',
    { class: 'quick-add' },
    input,
    el('button', { class: 'btn btn-primary', type: 'submit' }, '保存'),
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const ok = await actions.quickAdd(input.value);
    if (ok) input.value = '';
    input.focus();
  });
  return { form, input };
}

function emptyNoItems() {
  const { form } = quickAddForm();
  return el(
    'div',
    { class: 'empty' },
    el('div', { class: 'empty-mark' }, icon('inbox', { size: 26, stroke: 1.7 })),
    el('h2', { text: '这里还没有书签' }),
    el(
      'p',
      {},
      '把浏览器导出书签导入进来，或者直接粘贴一个网址 —— 从这一刻起，你常去的网站都在这一个页面上。',
    ),
    form,
    el(
      'div',
      { class: 'empty-actions' },
      el(
        'button',
        { class: 'btn btn-ghost', type: 'button', 'data-act': 'import' },
        icon('upload', { size: 15 }),
        '导入浏览器书签',
      ),
    ),
    el(
      'div',
      { class: 'empty-kbd' },
      '按 ',
      el('kbd', { text: 'n' }),
      ' 新建 · ',
      el('kbd', { text: '/' }),
      ' 搜索 · ',
      el('kbd', { text: 'Esc' }),
      ' 清空',
    ),
  );
}

function emptyNoResults(query) {
  return el(
    'div',
    { class: 'empty' },
    el('div', { class: 'empty-mark' }, icon('search', { size: 24, stroke: 1.8 })),
    el('h2', { text: `没有匹配「${query}」的书签` }),
    el('p', { text: '换个更短的关键词试试，或者点左侧的标签换个范围。' }),
    el(
      'div',
      { class: 'empty-actions' },
      el(
        'button',
        { class: 'btn btn-ghost', type: 'button', 'data-act': 'clear-query' },
        icon('x', { size: 14, stroke: 2.2 }),
        '清空搜索',
      ),
      el(
        'button',
        { class: 'btn btn-quiet', type: 'button', 'data-act': 'show-all' },
        '查看全部书签',
      ),
    ),
  );
}

function emptyNoFavorites() {
  return el(
    'div',
    { class: 'empty' },
    el('div', { class: 'empty-mark' }, icon('star', { size: 24, stroke: 1.6 })),
    el('h2', { text: '收藏夹还是空的' }),
    el('p', { text: '点书签右上角的小星星，常用网站就会集中在这里，随时一秒钟打开。' }),
    el(
      'div',
      { class: 'empty-actions' },
      el(
        'button',
        { class: 'btn btn-ghost', type: 'button', 'data-act': 'show-all' },
        icon('arrow-right', { size: 15 }),
        '查看全部书签',
      ),
    ),
  );
}

function errorState() {
  return el(
    'div',
    { class: 'empty' },
    el('div', { class: 'empty-mark' }, icon('alert', { size: 24, stroke: 1.8 })),
    el('h2', { text: '书签没加载出来' }),
    el('p', { text: store.state.error || '可能是网络波动，点一下重试。' }),
    el(
      'div',
      { class: 'empty-actions' },
      el(
        'button',
        { class: 'btn btn-primary', type: 'button', 'data-act': 'retry' },
        icon('sparkle', { size: 15 }),
        '重试',
      ),
    ),
  );
}

/* =========================================================
   各区域渲染
   ========================================================= */
export function renderSidebar() {
  const state = store.state;
  const filters = state.filters;
  const allCount = state.items.length;
  const favCount = store.favoriteCount();
  const ungrouped = store.ungroupedCount();

  for (const btn of document.querySelectorAll('#side-nav .side-item')) {
    const kind = btn.dataset.filter;
    // 「全部书签」在没有筛选时高亮；「收藏」跟随收藏筛选（可与分组/标签叠加）
    const active = kind === 'fav' ? filters.fav : !store.hasActiveFilters();
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-current', active ? 'true' : 'false');
    const count = btn.querySelector('[data-count]');
    if (count) count.textContent = String(kind === 'fav' ? favCount : allCount);
  }

  /* ---------- v1.3 分组区 ---------- */
  const groupList = $('group-list');
  const groupEmpty = $('group-empty');
  const groupTotal = $('group-total');
  const groupCollapse = $('group-collapse');
  const collapsed = groupsCollapsed();
  const groupBlock = $('group-block');
  if (groupBlock) groupBlock.classList.toggle('is-collapsed', collapsed);
  if (groupCollapse) {
    groupCollapse.setAttribute('aria-expanded', String(!collapsed));
    groupCollapse.setAttribute('aria-label', collapsed ? '展开分组' : '折叠分组');
    groupCollapse.title = collapsed ? '展开分组' : '折叠分组';
  }
  if (groupTotal) groupTotal.textContent = String(state.groups.length);

  if (groupList) {
    clear(groupList);
    groupList.hidden = collapsed;
    for (const group of state.groups) {
      const active = filters.group === group.name;
      const row = el('div', {
        class: `group-row${active ? ' is-active' : ''}`,
        role: 'listitem',
        dataset: { group: group.name },
      });
      row.append(
        el(
          'button',
          {
            class: 'group-item',
            type: 'button',
            'data-act': 'filter-group',
            'data-group': group.name,
            'aria-current': active ? 'true' : 'false',
            title: `只看分组「${group.name}」`,
          },
          icon('folder', { size: 14 }),
          el('span', { class: 'name', text: group.name }),
          el('span', { class: 'count', text: String(group.count) }),
        ),
        el(
          'button',
          {
            class: 'group-more',
            type: 'button',
            'data-act': 'group-menu',
            'data-group': group.name,
            'aria-haspopup': 'menu',
            'aria-label': `分组「${group.name}」的更多操作`,
            title: '重命名 / 删除',
            tabindex: '-1',
          },
          icon('more-horizontal', { size: 15 }),
        ),
      );
      groupList.append(row);
    }

    // 未分组一行：仅当 N > 0
    if (ungrouped > 0) {
      const active = filters.ungrouped;
      const row = el('div', { class: `group-row group-row-ungrouped${active ? ' is-active' : ''}`, role: 'listitem' });
      row.append(
        el(
          'button',
          {
            class: 'group-item',
            type: 'button',
            'data-act': 'filter-ungrouped',
            'aria-current': active ? 'true' : 'false',
            title: '只看未分组书签',
          },
          icon('inbox', { size: 14 }),
          el('span', { class: 'name', text: '未分组' }),
          el('span', { class: 'count', text: String(ungrouped) }),
        ),
      );
      groupList.append(row);
    }

    if (groupEmpty) groupEmpty.hidden = collapsed || state.groups.length > 0 || ungrouped > 0;
  }

  const tagList = $('tag-list');
  const tagEmpty = $('tag-empty');
  if (tagList) {
    clear(tagList);
    const tags = state.tags;
    for (const tag of tags) {
      const active = Boolean(filters.tag) && filters.tag.toLowerCase() === tag.name.toLowerCase();
      const btn = el(
        'button',
        {
          class: `tag-item${active ? ' is-active' : ''}`,
          type: 'button',
          'data-act': 'filter-tag',
          'data-tag': tag.name,
          title: `只看「${tag.name}」`,
          'aria-current': active ? 'true' : 'false',
        },
        el('span', { class: 'hash', text: '#' }),
        el('span', { class: 'name', text: tag.name }),
        el('span', { class: 'count', text: String(tag.count) }),
      );
      tagList.append(btn);
    }
    if (tagEmpty) tagEmpty.hidden = tags.length > 0;
  }

  const tagTotal = $('tag-total');
  if (tagTotal) tagTotal.textContent = String(state.tags.length);

  const statsLine = $('stats-line');
  if (statsLine) {
    clear(statsLine);
    const stats = state.stats;
    if (stats) {
      statsLine.append(
        el('span', {}, '书签 ', el('b', { text: String(Number(stats.total) || allCount) })),
        el('span', {}, '标签 ', el('b', { text: String(Number(stats.tags) || state.tags.length) })),
        el('span', {}, '点击 ', el('b', { text: String(Number(stats.clicks) || 0) })),
      );
    } else {
      statsLine.append(el('span', { text: `${allCount} 个书签` }));
    }
  }
}

export function renderResultsBar(visible = store.visibleItems()) {
  const state = store.state;
  const filters = state.filters;
  const countEl = $('results-count');
  const hasFilters = store.hasActiveFilters();
  if (countEl) {
    clear(countEl);
    if (!state.ready) {
      countEl.append(el('span', { text: '正在读取书签…' }));
    } else if (state.query.trim() || hasFilters) {
      countEl.append(
        el('span', {}, '命中 ', el('b', { text: String(visible.length) }), ' / ', String(state.items.length)),
      );
    } else {
      countEl.append(el('b', { text: String(visible.length) }), ' 个书签');
    }
  }

  const pillSlot = $('filter-pill-slot');
  if (pillSlot) {
    clear(pillSlot);
    const makePill = (label, act, title) =>
      el(
        'span',
        { class: 'filter-pill' },
        el('span', { class: 'label', text: label }),
        el(
          'button',
          { type: 'button', 'data-act': act, 'aria-label': `取消${label}筛选`, title: title || '取消这个筛选' },
          icon('x', { size: 11, stroke: 2.4 }),
        ),
      );

    const pills = el('span', { class: 'filter-pills' });
    if (filters.fav) pills.append(makePill('收藏', 'clear-fav', '取消收藏筛选'));
    if (filters.group) pills.append(makePill(`分组：${filters.group}`, 'clear-group', '取消分组筛选'));
    if (filters.ungrouped) pills.append(makePill('未分组', 'clear-ungrouped', '取消未分组筛选'));
    if (filters.tag) pills.append(makePill(`标签：${filters.tag}`, 'clear-tag', '取消标签筛选'));
    if (store.activeFilterCount() > 1) {
      pills.append(
        el('button', { class: 'filter-clear-all', type: 'button', 'data-act': 'clear-filters', text: '清除全部' }),
      );
    }
    if (pills.children.length) pillSlot.append(pills);
  }
}

export function renderGrid(list = store.visibleItems()) {
  const state = store.state;
  const host = slot();
  if (!host) return;
  clear(host);

  if (!state.ready) {
    if (state.error) {
      host.append(errorState());
      return;
    }
    const skeleton = el('div', { class: 'skeleton-grid', 'aria-hidden': 'true' });
    for (let i = 0; i < 6; i += 1) skeleton.append(el('div', { class: 'skeleton' }));
    host.append(skeleton);
    return;
  }

  if (!list.length) {
    if (!state.items.length) {
      host.append(emptyNoItems());
    } else if (state.query.trim()) {
      host.append(emptyNoResults(state.query.trim()));
    } else if (state.filters.fav && !store.hasActiveFilters()) {
      host.append(emptyNoFavorites());
    } else if (state.filters.fav && store.activeFilterCount() === 1) {
      host.append(emptyNoFavorites());
    } else {
      host.append(emptyNoResults(''));
    }
    return;
  }

  const grid = el('div', { class: 'grid', role: 'list' });
  list.forEach((item, index) => grid.append(cardFor(item, { index: index + 1, total: list.length })));
  host.append(grid);
}

/**
 * 整体渲染（增量）
 * - 侧栏 / 结果栏 / 网格各自算一个 key，没变就不重建 DOM（输入搜索时只重建网格，手感更稳）
 * - 选中高亮单独同步，滚动只在选中项变化时发生
 */
const lastKeys = { sidebar: '', results: '', grid: '' };
let lastSelected = null;

function applySelection() {
  const selected = store.state.selectedId;
  for (const card of document.querySelectorAll('#grid-slot .card')) {
    const on = selected !== null && Number(card.dataset.id) === selected;
    if (card.classList.contains('is-selected') !== on) card.classList.toggle('is-selected', on);
  }
  if (selected !== null && selected !== lastSelected) {
    const card = document.querySelector(`.card[data-id="${selected}"]`);
    if (card) card.scrollIntoView({ block: 'nearest' });
  }
  lastSelected = selected;
}

export function render() {
  const state = store.state;
  const visible = store.visibleItems();
  const version = state.version || 0;
  const filters = state.filters;
  const filterKey = `${filters.fav ? 1 : 0}:${filters.tag || ''}:${filters.group || ''}:${filters.ungrouped ? 1 : 0}`;
  const groupsKey = state.groups.map((g) => `${g.name}=${g.count}`).join(',');
  const collapsedKey = groupsCollapsed() ? 'c' : 'e';

  const active = document.activeElement;
  const inGrid = !!(active && active.closest && active.closest('#grid-slot'));
  const focusedId = inGrid ? active.closest('.card')?.dataset.id : null;

  const sidebarKey = [version, filterKey, state.tags.length, groupsKey, collapsedKey].join('|');
  if (sidebarKey !== lastKeys.sidebar) {
    renderSidebar();
    lastKeys.sidebar = sidebarKey;
  }

  const resultsKey = [version, filterKey, state.query, visible.length, state.ready, state.items.length].join('|');
  if (resultsKey !== lastKeys.results) {
    renderResultsBar(visible);
    lastKeys.results = resultsKey;
  }

  const gridKey = [
    version,
    filterKey,
    state.query,
    state.sort,
    state.ready,
    state.error || '',
    state.batchMode ? 'b1' : 'b0',
    state.batchMode ? [...state.checkedIds].sort((a, b) => a - b).join(',') : '',
    state.netMode,
    String(state.lanReachable),
  ].join('|');
  const rebuilt = gridKey !== lastKeys.grid;
  if (rebuilt) {
    renderGrid(visible);
    lastKeys.grid = gridKey;
  }

  /* ---------- v1.7 双地址访问模式切换条同步 ---------- */
  const netModeEl = $('net-mode');
  if (netModeEl) {
    const showNet = state.ready && store.hasAnyDualUrl();
    netModeEl.hidden = !showNet;
    if (showNet) {
      for (const btn of netModeEl.querySelectorAll('[data-net]')) {
        const active = btn.dataset.net === state.netMode;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
        if (btn.dataset.net === 'auto') {
          btn.title =
            state.lanReachable === true
              ? '自动模式（当前已检测到内网可达 → 优先内网）'
              : state.lanReachable === false
                ? '自动模式（当前内网不可达 → 优先公网）'
                : '自动探测内网可达性，可达走内网否则走公网';
        }
      }
    }
  }

  /* ---------- v1.5 批量操作工具条同步 ---------- */
  const batchToggle = $('batch-toggle');
  const batchBar = $('batch-bar');
  if (batchToggle) {
    batchToggle.hidden = !state.ready || !state.items.length;
    batchToggle.setAttribute('aria-pressed', String(Boolean(state.batchMode)));
    batchToggle.classList.toggle('is-active', Boolean(state.batchMode));
    batchToggle.textContent = state.batchMode ? '退出批量' : '批量管理';
  }
  if (batchBar) {
    batchBar.hidden = !state.batchMode;
    if (state.batchMode) {
      const count = state.checkedIds.size;
      const countEl = $('batch-count');
      if (countEl) countEl.textContent = `已选 ${count} 项`;
      const allBtn = $('batch-select-all');
      if (allBtn) {
        const allChecked = visible.length > 0 && visible.every((item) => state.checkedIds.has(item.id));
        allBtn.textContent = allChecked ? '取消全选' : '全选当前';
      }
      for (const id of ['batch-move', 'batch-tag', 'batch-delete']) {
        const btn = $(id);
        if (btn) btn.disabled = count === 0;
      }
    }
  }

  applySelection();

  if (rebuilt && inGrid && focusedId) {
    const card = document.querySelector(`.card[data-id="${focusedId}"]`);
    const target = card && (card.querySelector('.card-title') || card);
    if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
  }
}

/* =========================================================
   事件委托（只挂一次，重渲染不用重绑）
   ========================================================= */
function itemFrom(node) {
  const card = node.closest('.card');
  if (!card) return null;
  return store.byId(card.dataset.id);
}

export function initViewEvents({ onFocusSearch } = {}) {
  /** 统一的 [data-act] 分发（卡片 / 侧栏 / 结果栏共用一份） */
  function runAction(actionEl) {
    const act = actionEl.dataset.act;
    const item = itemFrom(actionEl);
    switch (act) {
      case 'fav':
        if (item) actions.toggleFavorite(item);
        return true;
      case 'edit':
        if (item) actions.editBookmark(item);
        return true;
      case 'delete':
        if (item) actions.removeBookmark(item);
        return true;
      case 'copy':
        if (item) actions.copyLink(item);
        return true;
      case 'open-alt':
        if (item && actionEl.dataset.url) actions.openItem(item, actionEl.dataset.url);
        return true;
      case 'move-group':
        if (item) groups.openMoveToGroup(actionEl, item);
        return true;
      case 'drag-handle':
        // 手柄只负责拖拽；单击/回车不打开书签（键盘进入拖拽在 dnd.js 里处理）
        return true;
      case 'filter-all':
        store.clearFilters();
        return true;
      case 'filter-fav':
        store.toggleFavFilter();
        return true;
      case 'filter-tag':
        if (actionEl.dataset.tag) store.toggleTagFilter(actionEl.dataset.tag);
        return true;
      case 'filter-group':
        if (actionEl.dataset.group) store.toggleGroupFilter(actionEl.dataset.group);
        return true;
      case 'filter-ungrouped':
        store.toggleUngroupedFilter();
        return true;
      case 'clear-fav':
        store.setFilters({ fav: false });
        return true;
      case 'clear-group':
        store.setFilters({ group: null });
        return true;
      case 'clear-ungrouped':
        store.setFilters({ ungrouped: false });
        return true;
      case 'clear-tag':
        store.setFilters({ tag: null });
        return true;
      case 'clear-filters':
        store.clearFilters();
        return true;
      case 'show-all':
        store.clearFilters();
        return true;
      case 'toggle-groups':
        toggleGroupsCollapsed();
        return true;
      case 'clear-query': {
        const input = $('q');
        if (input) input.value = '';
        store.setQuery('');
        onFocusSearch && onFocusSearch();
        return true;
      }
      case 'import':
        actions.importBookmarks();
        return true;
      case 'retry':
        actions.refresh();
        return true;
      case 'group-menu': {
        const name = actionEl.dataset.group || '';
        const group = store.state.groups.find((g) => g.name === name);
        if (group) groups.openGroupMenu(actionEl, group);
        return true;
      }
      default:
        return false;
    }
  }

  /* ---------- 书签网格 ---------- */
  const host = slot();
  if (host) {
    host.addEventListener('click', (e) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target) return;

      const actionEl = target.closest('[data-act]');
      if (actionEl) {
        if (actionEl.dataset.act === 'batch-check') {
          const item = itemFrom(actionEl);
          if (item) store.toggleChecked(item.id);
          return;
        }
        runAction(actionEl);
        return;
      }

      // 批量模式下点击卡片任意非操作区域（含标题链接）= 切换选中，不跳转
      if (store.state.batchMode) {
        const item = itemFrom(target);
        if (item) {
          e.preventDefault();
          store.toggleChecked(item.id);
          return;
        }
      }

      // 标题链接：让它自己开新标签，我们只负责记一次访问
      const titleLink = target.closest('.card-title');
      if (titleLink) {
        const item = itemFrom(titleLink);
        if (item) actions.recordVisit(item);
        return;
      }

      if (target.closest('a, button, input, textarea, select')) return;

      // 点卡片空白处 = 打开
      const item = itemFrom(target);
      if (item) {
        store.state.selectedId = item.id;
        actions.openItem(item);
      }
    });

    // 卡片内键盘：Enter 打开（标题链接原生行为已够用，这里兜底非链接区域）
    host.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.ctrlKey || e.metaKey) return;
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (target.closest('a')) return;
      if (target.closest('[data-act]')) return;
      const item = itemFrom(target);
      if (item) {
        e.preventDefault();
        actions.openItem(item);
      }
    });
  }

  /* ---------- 侧栏（全部/收藏/分组/标签/折叠/⋯） ---------- */
  const sidebar = document.querySelector('.sidebar');
  if (sidebar) {
    sidebar.addEventListener('click', (e) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target) return;
      const actionEl = target.closest('[data-act]');
      if (actionEl) {
        runAction(actionEl);
        return;
      }
      const navBtn = target.closest('#side-nav .side-item');
      if (navBtn) {
        if (navBtn.dataset.filter === 'fav') store.toggleFavFilter();
        else store.clearFilters();
      }
    });
  }

  /* ---------- 结果栏（筛选 pill 的 × / 清除全部） ---------- */
  const resultsBar = document.querySelector('.results-bar');
  if (resultsBar) {
    resultsBar.addEventListener('click', (e) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target) return;
      const actionEl = target.closest('[data-act]');
      if (actionEl) runAction(actionEl);
    });
  }
}
