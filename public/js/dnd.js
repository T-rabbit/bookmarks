/**
 * dnd.js — v1.4 卡片拖拽排序（Pointer Events 手写，**不使用 HTML5 DnD**）
 *
 * 为什么不用 draggable/dragstart：iOS Safari / Android Chrome 基本不触发 HTML5 DnD。
 * 这里统一用 pointerdown/move/up/cancel + setPointerCapture，一套代码覆盖鼠标/触摸/触控笔。
 *
 * 触屏关键点（§28）：
 *  - 只有手柄能起拖（手柄 touch-action:none），卡片主体不参与 → 不抢「点开链接/滚动页面」
 *  - 触屏必须长按 250ms 才起拖；长按未满就移动 → 视为滚动（pointerdown 里不 preventDefault）
 *  - 桌面（pointer:fine）按下后移动 >4px 起拖
 *  - 拖拽中：虚线占位 + fixed 浮层跟手 + 自动滚动 + 禁页面滚动/选择
 *  - Esc / pointercancel / 无效区域松手 → 回弹不发请求；松手后抑制那次 click
 *  - 拖到侧栏分组行 → 高亮并归组（复用 v1.3 的 PUT /api/bookmarks/:id {group}）
 *
 * 键盘等价（§28.5）：
 *  - 卡片 Tab 可达；Alt+↑/↓ 上移/下移一位（乐观 + reorder + aria-live 播报）
 *  - 手柄聚焦时 Space/Enter 进入键盘拖拽模式：↑/↓ 移动占位、Enter 确认、Esc 取消
 */

import * as store from './store.js';
import * as actions from './actions.js';
import * as groups from './groups.js';
import { el } from './dom.js';
import { toast } from './toast.js';

const LONG_PRESS_MS = 250;
const MOUSE_THRESHOLD = 4;
const TOUCH_TOLERANCE = 8;
const EDGE = 60;
const AUTOSCROLL_MAX = 14;

let gridEl = null;
let session = null;
let suppressClickUntil = 0;
let liveEl = null;

/* =========================================================
   小工具
   ========================================================= */
function announce(text) {
  if (!liveEl) liveEl = document.getElementById('a11y-live');
  if (!liveEl) return;
  liveEl.textContent = '';
  // 强制屏幕阅读器重新播报同一句
  setTimeout(() => {
    liveEl.textContent = text;
  }, 30);
}

function announceMove(index, total) {
  if (!index || !total) return;
  announce(`已移动到第 ${index} 位，共 ${total} 项`);
}

/** 卡片真正的父容器：`#grid-slot > .grid`（每次重渲染都会换新节点，所以动态取） */
function gridContainer() {
  if (!gridEl) return null;
  return gridEl.querySelector('.grid') || gridEl;
}

function visibleCardNodes({ exclude } = {}) {
  const container = gridContainer();
  if (!container) return [];
  return [...container.querySelectorAll('.card')].filter(
    (node) => node !== exclude && !node.classList.contains('is-ghost') && node.style.display !== 'none',
  );
}

function safeInsert(node, ref) {
  const container = gridContainer();
  if (!container || !node) return;
  if (ref && ref.parentNode !== container) return;
  container.insertBefore(node, ref || null);
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

function vibrate(ms) {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') navigator.vibrate(ms);
  } catch {
    /* ignore */
  }
}

/* =========================================================
   指针拖拽
   ========================================================= */

function isCoarsePointer(event) {
  if (event && event.pointerType === 'touch') return true;
  if (event && event.pointerType === 'pen') {
    try {
      return window.matchMedia('(pointer: coarse)').matches;
    } catch {
      return false;
    }
  }
  return false;
}

function onPointerDown(event) {
  if (session) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  const target = event.target instanceof Element ? event.target : null;
  const handle = target && target.closest('[data-act="drag-handle"]');
  if (!handle) return; // 只有手柄能起拖
  const card = handle.closest('.card');
  if (!card) return;
  const item = store.byId(card.dataset.id);
  if (!item) return;

  session = {
    pointerId: event.pointerId,
    pointerType: event.pointerType,
    coarse: isCoarsePointer(event),
    phase: 'pending',
    handle,
    card,
    item,
    startX: event.clientX,
    startY: event.clientY,
    lastX: event.clientX,
    lastY: event.clientY,
    prevScrollY: event.clientY,
    timer: 0,
    raf: 0,
    placeholder: null,
    rect: null,
    offsetX: 0,
    offsetY: 0,
    dropGroupRow: null,
    scrollDir: 0,
  };

  try {
    handle.setPointerCapture(event.pointerId);
  } catch {
    /* Safari 旧版可能不支持 */
  }

  window.addEventListener('pointermove', onPointerMove, { passive: false });
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerCancel);
  window.addEventListener('lostpointercapture', onPointerCancel);

  // 触屏：长按 250ms 才起拖；长按未满就移动 = 滚动（这里不 preventDefault）
  if (session.coarse) {
    session.timer = setTimeout(() => {
      if (session && session.phase === 'pending') beginDrag();
    }, LONG_PRESS_MS);
  }
  // 桌面：等移动 >4px（见 onPointerMove）
}

function onPointerMove(event) {
  const s = session;
  if (!s || event.pointerId !== s.pointerId) return;
  s.lastX = event.clientX;
  s.lastY = event.clientY;

  if (s.phase === 'pending') {
    const dx = event.clientX - s.startX;
    const dy = event.clientY - s.startY;
    const dist = Math.hypot(dx, dy);
    if (s.coarse) {
      if (dist > TOUCH_TOLERANCE) {
        // 长按未满就移动 → 不抢手势，退回滚动
        clearTimeout(s.timer);
        s.timer = 0;
        s.phase = 'touchscroll';
      }
    } else if (dist > MOUSE_THRESHOLD) {
      beginDrag();
    }
    return;
  }

  if (s.phase === 'touchscroll') {
    // 手柄上是 touch-action:none，原生滚动被禁；这里手动补偿，保证「快速滑动仍能滚页面」
    const delta = s.prevScrollY - event.clientY;
    if (delta) window.scrollBy(0, delta);
    s.prevScrollY = event.clientY;
    return;
  }

  if (s.phase === 'dragging') {
    if (event.cancelable) event.preventDefault();
    moveGhost(s.lastX, s.lastY);
    updateGroupTarget(s.lastX, s.lastY);
    updatePlaceholder(s.lastX, s.lastY);
    updateAutoScrollDirection(s.lastY);
  }
}

function onPointerUp(event) {
  const s = session;
  if (!s || (event && event.pointerId !== s.pointerId)) return;
  if (s.phase === 'dragging') {
    finishDrag();
    return;
  }
  cleanup();
}

function onPointerCancel() {
  if (!session) return;
  if (session.phase === 'dragging' || session.phase === 'keyboard') {
    cancelDrag('pointercancel');
  } else {
    cleanup();
  }
}

/* =========================================================
   起拖 / 拖拽中
   ========================================================= */

function beginDrag() {
  const s = session;
  if (!s || s.phase !== 'pending') return;
  if (s.timer) clearTimeout(s.timer);
  s.timer = 0;
  s.phase = 'dragging';
  if (s.coarse) vibrate(10);

  const rect = s.card.getBoundingClientRect();
  s.rect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  s.offsetX = s.startX - rect.left;
  s.offsetY = s.startY - rect.top;

  // 占位块（保持网格布局）
  const placeholder = el('div', { class: 'drag-placeholder', 'aria-hidden': 'true' });
  placeholder.style.height = `${rect.height}px`;
  s.placeholder = placeholder;
  s.card.after(placeholder);

  // 卡片变 fixed 浮层
  s.card.classList.add('is-ghost');
  s.card.style.width = `${rect.width}px`;
  s.card.style.height = `${rect.height}px`;
  s.card.style.left = '0px';
  s.card.style.top = '0px';
  moveGhost(s.lastX, s.lastY);

  document.body.classList.add('is-dragging');
  s.handle.classList.add('is-grabbing');
  // 拖拽期间禁止页面滚动/选择
  document.addEventListener('touchmove', blockTouchMove, { passive: false });
  document.addEventListener('wheel', blockWheel, { passive: false });
  document.addEventListener('keydown', onDragKeyDown, true);

  updatePlaceholder(s.lastX, s.lastY);
  startAutoScrollLoop();
  announce('开始拖动，松手放下；按 Esc 取消');
}

function blockTouchMove(event) {
  if (session && session.phase === 'dragging' && event.cancelable) event.preventDefault();
}

function blockWheel(event) {
  if (session && session.phase === 'dragging' && event.cancelable) event.preventDefault();
}

function moveGhost(x, y) {
  const s = session;
  if (!s || !s.rect) return;
  const left = x - s.offsetX;
  const top = y - s.offsetY;
  s.card.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0) scale(1.03) rotate(0.5deg)`;
}

/** 指针位置决定占位块插到哪（多列网格：同行按左右半区判断） */
function placeholderIndexFromPoint(x, y) {
  const others = visibleCardNodes({ exclude: session.card });
  for (let i = 0; i < others.length; i += 1) {
    const r = others[i].getBoundingClientRect();
    if (y < r.top) return i; // 在整行上方
    if (y <= r.bottom && x < r.left + r.width / 2) return i; // 同一行、左半区
  }
  return others.length;
}

function updatePlaceholder(x, y) {
  const s = session;
  if (!s || !s.placeholder) return;
  const others = visibleCardNodes({ exclude: s.card });
  const index = placeholderIndexFromPoint(x, y);
  const ref = others[index] || null;
  if (s.placeholder.parentNode === gridContainer() && s.placeholder.nextElementSibling === ref) return;
  safeInsert(s.placeholder, ref);
}

function updateGroupTarget(x, y) {
  const s = session;
  if (!s || s.phase !== 'dragging') return;
  let row = null;
  try {
    const elAt = document.elementFromPoint(x, y);
    row = elAt && elAt.closest ? elAt.closest('.group-row') : null;
  } catch {
    row = null;
  }
  if (row === s.dropGroupRow) return;
  if (s.dropGroupRow) s.dropGroupRow.classList.remove('is-drop-target');
  s.dropGroupRow = row || null;
  if (row) row.classList.add('is-drop-target');
}

/* ---------- 自动滚动 ---------- */
function updateAutoScrollDirection(y) {
  const s = session;
  if (!s) return;
  const vh = window.innerHeight;
  if (y < EDGE) s.scrollDir = -Math.ceil(((EDGE - y) / EDGE) * AUTOSCROLL_MAX);
  else if (y > vh - EDGE) s.scrollDir = Math.ceil(((y - (vh - EDGE)) / EDGE) * AUTOSCROLL_MAX);
  else s.scrollDir = 0;
}

function startAutoScrollLoop() {
  const tick = () => {
    const s = session;
    if (!s || s.phase !== 'dragging') return;
    if (s.scrollDir) {
      window.scrollBy(0, s.scrollDir);
      updatePlaceholder(s.lastX, s.lastY);
    }
    s.raf = requestAnimationFrame(tick);
  };
  session.raf = requestAnimationFrame(tick);
}

/* =========================================================
   结束 / 取消
   ========================================================= */

function visibleIdsWithPlaceholder(s) {
  const ids = [];
  const container = gridContainer();
  if (!container) return ids;
  for (const node of [...container.children]) {
    if (node === s.placeholder) ids.push(s.item.id);
    else if (node.classList && node.classList.contains('card') && !node.classList.contains('is-ghost')) {
      ids.push(Number(node.dataset.id));
    }
  }
  return ids;
}

function finishDrag() {
  const s = session;
  if (!s || s.phase !== 'dragging') return;
  const groupRow = s.dropGroupRow;
  const fallbackIds = visibleIdsWithPlaceholder(s);
  const customMode = store.state.sort === 'custom';
  const sortKind = store.state.sort;

  const dropGroupName = groupRow
    ? groupRow.classList.contains('group-row-ungrouped')
      ? ''
      : groupRow.dataset.group || ''
    : null;

  cleanup();

  if (dropGroupName !== null) {
    groups.moveItemToGroup(s.item, dropGroupName);
    suppressNextClick();
    return;
  }

  if (!customMode) {
    toast(`当前按「${actions.sortLabel(sortKind)}」排序，切到「自定义顺序」才能调整位置`, 'info', 3600);
    suppressNextClick();
    return;
  }

  const merged = store.mergeVisibleOrder(fallbackIds);
  const index = fallbackIds.indexOf(s.item.id);
  actions.commitOrder(merged).then((ok) => {
    if (ok) announceMove(index + 1, fallbackIds.length);
  });
  suppressNextClick();
}

function cancelDrag() {
  if (!session) return;
  cleanup();
  suppressNextClick();
  announce('已取消拖动');
}

function cleanup() {
  const s = session;
  session = null;
  if (!s) return;
  if (s.timer) clearTimeout(s.timer);
  if (s.raf) cancelAnimationFrame(s.raf);
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', onPointerUp);
  window.removeEventListener('pointercancel', onPointerCancel);
  window.removeEventListener('lostpointercapture', onPointerCancel);
  document.removeEventListener('touchmove', blockTouchMove);
  document.removeEventListener('wheel', blockWheel);
  document.removeEventListener('keydown', onDragKeyDown, true);

  if (s.placeholder && s.placeholder.parentNode) s.placeholder.remove();
  if (s.card) {
    s.card.classList.remove('is-ghost');
    s.card.classList.remove('is-kbd-hidden');
    s.card.style.transform = '';
    s.card.style.width = '';
    s.card.style.height = '';
    s.card.style.left = '';
    s.card.style.top = '';
    s.card.style.display = '';
  }
  if (s.handle) s.handle.classList.remove('is-grabbing');
  if (s.dropGroupRow) s.dropGroupRow.classList.remove('is-drop-target');
  document.body.classList.remove('is-dragging');
  try {
    if (s.handle && s.pointerId !== undefined) s.handle.releasePointerCapture(s.pointerId);
  } catch {
    /* ignore */
  }
}

/* ---------- 抑制拖拽结束后的那次 click ---------- */
function suppressNextClick() {
  suppressClickUntil = Date.now() + 500;
}

function onDocumentClickCapture(event) {
  if (Date.now() > suppressClickUntil) return;
  event.stopPropagation();
  event.preventDefault();
}

/* =========================================================
   键盘
   ========================================================= */

function onDragKeyDown(event) {
  if (!session) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    if (session.phase === 'keyboard') cancelKeyboardDrag();
    else cancelDrag();
    return;
  }
  if (session.phase === 'keyboard') {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      keyboardMove(event.key === 'ArrowUp' ? -1 : 1);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      commitKeyboardDrag();
    }
  }
}

function onGridKeyDown(event) {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;

  // 手柄：Space/Enter 进入键盘拖拽模式
  if (target.closest('[data-act="drag-handle"]')) {
    if ((event.key === ' ' || event.key === 'Enter') && !event.altKey) {
      event.preventDefault();
      startKeyboardDrag(target.closest('.card'));
      return;
    }
  }

  // 卡片：Alt+↑/↓ 上移/下移一位
  if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
    const card = target.closest('.card');
    if (!card) return;
    event.preventDefault();
    const item = store.byId(card.dataset.id);
    actions.moveByDelta(item, event.key === 'ArrowUp' ? -1 : 1).then((res) => {
      if (res && res.ok) announceMove(res.index, res.total);
    });
  }
}

function startKeyboardDrag(card) {
  if (!card || session) return;
  const item = store.byId(card.dataset.id);
  if (!item) return;
  if (store.state.sort !== 'custom') {
    toast(`当前按「${actions.sortLabel(store.state.sort)}」排序，切到「自定义顺序」才能调整位置`, 'info', 3600);
    return;
  }
  const rect = card.getBoundingClientRect();
  const placeholder = el('div', { class: 'drag-placeholder', 'aria-hidden': 'true' });
  placeholder.style.height = `${rect.height}px`;
  card.after(placeholder);
  card.classList.add('is-kbd-hidden');

  session = {
    phase: 'keyboard',
    card,
    item,
    placeholder,
    handle: card.querySelector('[data-act="drag-handle"]'),
  };
  document.addEventListener('keydown', onDragKeyDown, true);
  announce('已进入键盘拖拽：↑/↓ 移动，Enter 确认，Esc 取消');
}

function keyboardIndex() {
  const s = session;
  if (!s) return 0;
  const cards = visibleCardNodes({ exclude: s.card });
  const container = gridContainer();
  if (!container) return 0;
  let index = 0;
  for (const node of [...container.children]) {
    if (node === s.placeholder) break;
    if (cards.includes(node)) index += 1;
  }
  return index;
}

function keyboardMove(delta) {
  const s = session;
  if (!s || s.phase !== 'keyboard') return;
  const cards = visibleCardNodes({ exclude: s.card });
  const current = keyboardIndex();
  const next = clamp(current + delta, 0, cards.length);
  if (next === current) return;
  const ref = cards[next] || null;
  safeInsert(s.placeholder, ref);
  announce(`第 ${next + 1} 位，共 ${cards.length + 1} 项`);
}

function commitKeyboardDrag() {
  const s = session;
  if (!s || s.phase !== 'keyboard') return;
  const ids = [];
  const container = gridContainer();
  if (!container) return;
  for (const node of [...container.children]) {
    if (node === s.placeholder) ids.push(s.item.id);
    else if (node.classList && node.classList.contains('card') && !node.classList.contains('is-kbd-hidden')) {
      ids.push(Number(node.dataset.id));
    }
  }
  const index = ids.indexOf(s.item.id);
  const total = ids.length;
  cleanup();
  const merged = store.mergeVisibleOrder(ids);
  actions.commitOrder(merged).then((ok) => {
    if (ok) {
      announceMove(index + 1, total);
      const handle = document.querySelector(`.card[data-id="${s.item.id}"] [data-act="drag-handle"]`);
      if (handle) handle.focus();
    }
  });
}

function cancelKeyboardDrag() {
  const s = session;
  if (!s) return;
  const id = s.item.id;
  cleanup();
  suppressNextClick();
  announce('已取消拖动');
  const handle = document.querySelector(`.card[data-id="${id}"] [data-act="drag-handle"]`);
  if (handle) handle.focus();
}

/* =========================================================
   初始化
   ========================================================= */
export function initDragAndDrop() {
  if (gridEl) return;
  gridEl = document.getElementById('grid-slot');
  if (!gridEl) return;
  gridEl.addEventListener('pointerdown', onPointerDown, { passive: true });
  gridEl.addEventListener('keydown', onGridKeyDown);
  document.addEventListener('click', onDocumentClickCapture, true);
  document.addEventListener(
    'contextmenu',
    (event) => {
      // 触屏长按可能弹菜单：拖拽中屏蔽
      if (session && session.phase === 'dragging' && event.cancelable) event.preventDefault();
    },
    { passive: false },
  );
}

export function isDragging() {
  return Boolean(session && (session.phase === 'dragging' || session.phase === 'keyboard'));
}
