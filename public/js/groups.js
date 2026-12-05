/**
 * groups.js — v1.3 分组（一个书签最多归 1 个分组）的前端逻辑与小组件
 *
 * 纯函数：normalizeGroupName / groupStats / ungroupedCount（可单测）
 * UI：通用小弹层、分组重命名弹窗、删除确认、卡片「移到分组」弹层
 *
 * 约定沿用项目既有风格：createElement / textContent、零 innerHTML、内联 SVG。
 */

import { api, errorMessage } from './api.js';
import { el, clear, focusInput } from './dom.js';
import { icon } from './icons.js';
import { toast } from './toast.js';
import { askConfirm } from './dialogs.js';
import * as store from './store.js';

export const GROUP_MAX = store.GROUP_MAX;

/* =========================================================
   纯函数（复用 store 的实现，保持单一来源；这里再导出方便单测/复用）
   ========================================================= */
export const normalizeGroupName = store.normalizeGroupName;
export const groupStats = store.groupStats;
export const ungroupedCount = store.ungroupedCount;

/** 是否已存在同名分组（trim 后精确比较，与服务端一致） */
export function hasGroup(items = [], name = '') {
  const target = store.normalizeGroupName(name);
  return store.groupStats(items).some((g) => g.name === target);
}

/* =========================================================
   通用小弹层（分组 ⋯ 菜单、卡片「移到分组」共用）
   ========================================================= */

let popoverEl = null;
let popoverCleanup = null;

function ensurePopover() {
  if (popoverEl) return popoverEl;
  popoverEl = el('div', { class: 'popover', role: 'menu', hidden: true });
  document.body.append(popoverEl);
  return popoverEl;
}

export function closePopover() {
  if (!popoverEl || popoverEl.hidden) return;
  popoverEl.hidden = true;
  clear(popoverEl);
  if (popoverCleanup) {
    popoverCleanup();
    popoverCleanup = null;
  }
}

/**
 * 打开一个锚定在 anchor 附近的小弹层
 * @param {Element} anchor
 * @param {Array<{label:string, icon?:string, danger?:boolean, checked?:boolean, hint?:string, onSelect:Function}>} entries
 * @param {{label?:string, align?:'left'|'right'}} [opts]
 */
export function openPopover(anchor, entries, opts = {}) {
  if (!anchor || !entries || !entries.length) return;
  const pop = ensurePopover();
  closePopover();
  pop.hidden = false;
  pop.classList.toggle('is-right', opts.align === 'right');
  clear(pop);

  if (opts.label) {
    pop.append(el('div', { class: 'popover-head', text: opts.label }));
  }

  const buttons = [];
  for (const entry of entries) {
    if (entry.separator) {
      pop.append(el('div', { class: 'popover-sep' }));
      continue;
    }
    const btn = el(
      'button',
      {
        type: 'button',
        class: `popover-item${entry.danger ? ' is-danger' : ''}${entry.checked ? ' is-checked' : ''}`,
        role: 'menuitem',
        'aria-checked': entry.checked ? 'true' : 'false',
        title: entry.hint || entry.label,
      },
      entry.icon ? icon(entry.icon, { size: 14 }) : el('span', { class: 'popover-icon-space' }),
      el('span', { class: 'popover-label', text: entry.label }),
      entry.checked ? icon('check', { size: 13, stroke: 2.4 }) : null,
    );
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      closePopover();
      entry.onSelect();
    });
    buttons.push(btn);
    pop.append(btn);
  }

  // 先显示再量尺寸，保证定位准确
  const rect = anchor.getBoundingClientRect();
  const popRect = pop.getBoundingClientRect();
  const margin = 8;
  let left = opts.align === 'right' ? rect.right - popRect.width : rect.left;
  left = Math.max(margin, Math.min(left, window.innerWidth - popRect.width - margin));
  let top = rect.bottom + 6;
  if (top + popRect.height > window.innerHeight - margin) {
    top = Math.max(margin, rect.top - popRect.height - 6);
  }
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;

  // 点外面 / Esc / 滚动 / 缩放 都关掉
  const onDocClick = (e) => {
    if (e.target instanceof Element && e.target.closest('.popover')) return;
    closePopover();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      closePopover();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const list = [...pop.querySelectorAll('.popover-item')];
    if (!list.length) return;
    e.preventDefault();
    const index = list.indexOf(document.activeElement);
    const next = index < 0 ? 0 : (index + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length;
    list[next].focus();
  };
  const onReflow = () => closePopover();

  setTimeout(() => {
    document.addEventListener('click', onDocClick, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onReflow);
    window.addEventListener('scroll', onReflow, true);
    popoverCleanup = () => {
      document.removeEventListener('click', onDocClick, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onReflow);
      window.removeEventListener('scroll', onReflow, true);
    };
  }, 0);

  const first = buttons[0];
  if (first) setTimeout(() => first.focus(), 0);
}

/* =========================================================
   分组名输入弹窗（重命名 / 新建分组）
   ========================================================= */

let promptUi = null;

function ensurePrompt() {
  if (promptUi) return promptUi;

  const dialog = el('dialog', {
    class: 'dialog is-narrow',
    id: 'group-prompt-dialog',
    'aria-labelledby': 'group-prompt-title',
  });
  const titleEl = el('h2', { id: 'group-prompt-title', text: '分组' });
  const closeBtn = el(
    'button',
    { type: 'button', class: 'icon-btn', 'aria-label': '关闭' },
    icon('x', { size: 16, stroke: 2.2 }),
  );
  const head = el('header', { class: 'dialog-head' }, titleEl, closeBtn);

  const input = el('input', {
    class: 'input',
    id: 'group-prompt-input',
    type: 'text',
    maxlength: String(GROUP_MAX),
    autocomplete: 'off',
    placeholder: '例如：工作 / 学习 / 常用工具',
    'aria-label': '分组名',
  });
  const hint = el('p', { class: 'hint', text: '留空表示不分组；最多 32 个字符，同名分组会被合并。' });
  const formError = el('span', { class: 'form-error', role: 'alert' });

  const body = el(
    'div',
    { class: 'dialog-body' },
    el('div', { class: 'field' }, el('label', { class: 'field-label', for: 'group-prompt-input' }, '分组名'), input, hint),
  );
  const cancelBtn = el('button', { type: 'button', class: 'btn btn-ghost' }, '取消');
  const okBtn = el('button', { type: 'submit', class: 'btn btn-primary', text: '保存' });
  const foot = el('footer', { class: 'dialog-foot' }, formError, el('span', { class: 'spacer' }), cancelBtn, okBtn);
  const form = el('form', { class: 'dialog-form', novalidate: '' }, head, body, foot);
  dialog.append(form);
  document.body.append(dialog);

  let resolver = null;
  const finish = (value) => {
    if (!resolver) return;
    const resolve = resolver;
    resolver = null;
    if (dialog.open) dialog.close();
    resolve(value);
  };

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = normalizeGroupName(input.value);
    if (!name) {
      formError.textContent = '';
      formError.append(icon('alert', { size: 13 }), el('span', { text: '请填写分组名' }));
      input.focus();
      return;
    }
    finish(name);
  });
  cancelBtn.addEventListener('click', () => finish(null));
  closeBtn.addEventListener('click', () => finish(null));
  dialog.addEventListener('close', () => finish(null));
  dialog.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      finish(null);
    }
  });

  promptUi = {
    dialog,
    input,
    formError,
    titleEl,
    okBtn,
    /**
     * @param {{title?:string, value?:string, confirmText?:string, hint?:string}} opts
     * @returns {Promise<string|null>}
     */
    open(opts = {}) {
      titleEl.textContent = opts.title || '分组';
      input.value = opts.value || '';
      okBtn.textContent = opts.confirmText || '保存';
      hint.textContent = opts.hint || '留空表示不分组；最多 32 个字符。';
      formError.textContent = '';
      if (!dialog.open) dialog.showModal();
      if (focusInput(input)) input.select();
      return new Promise((resolve) => {
        resolver = resolve;
      });
    },
  };
  return promptUi;
}

/**
 * 询问一个分组名（新建 / 重命名共用）
 * @returns {Promise<string|null>} 取消返回 null
 */
export function askGroupName(opts = {}) {
  return ensurePrompt().open(opts);
}

/* =========================================================
   重命名 / 删除分组
   ========================================================= */

export async function renameGroup(group) {
  if (!group || !group.name) return;
  const next = await askGroupName({
    title: `重命名分组「${group.name}」`,
    value: group.name,
    confirmText: '重命名',
  });
  if (!next || next === group.name) return;
  try {
    await api.updateGroup(group.name, next);
    store.renameGroupLocal(group.name, next);
    toast(`已重命名为「${next}」`, 'success');
  } catch (err) {
    if (err && err.code === 'group_exists') toast('已经有同名分组了，换一个名字', 'error');
    else if (err && err.status === 404) toast('这个分组已经不在了，刷新一下', 'error');
    else toast(errorMessage(err), 'error');
  }
}

export async function deleteGroup(group, count) {
  if (!group || !group.name) return;
  const n = Number(count) || 0;
  const ok = await askConfirm({
    title: `删除分组「${group.name}」？`,
    message: n > 0
      ? `删除后，这 ${n} 个书签会变成「未分组」，书签本身不会被删除。`
      : '删除后这个分组会消失，书签本身不会被删除。',
    confirmText: '删除分组',
    danger: true,
  });
  if (!ok) return;
  try {
    await api.deleteGroup(group.name);
    store.removeGroupLocal(group.name);
    toast('分组已删除，书签变为未分组', 'success');
  } catch (err) {
    if (err && err.status === 404) toast('这个分组已经不在了，刷新一下', 'error');
    else toast(errorMessage(err), 'error');
  }
}

/* =========================================================
   移动书签到分组
   ========================================================= */

/** 乐观更新 + 失败回滚 */
export async function moveItemToGroup(item, targetGroup) {
  if (!item) return;
  const group = normalizeGroupName(targetGroup);
  const previous = normalizeGroupName(item.group);
  if (group === previous) return;
  store.upsertItem({ ...item, group });
  try {
    const res = await api.update(item.id, { group });
    if (res && res.item) store.upsertItem(res.item);
    toast(group ? `已移到「${group}」` : '已移出分组', 'success', 1600);
  } catch (err) {
    store.upsertItem({ ...item, group: previous });
    toast(errorMessage(err), 'error');
  }
}

/**
 * 卡片操作区的「移到分组」弹层
 * @param {Element} anchor
 * @param {object} item
 */
export function openMoveToGroup(anchor, item) {
  if (!item) return;
  const current = normalizeGroupName(item.group);
  const entries = store.state.groups.map((g) => ({
    label: g.name,
    icon: 'folder',
    checked: current === g.name,
    onSelect: () => moveItemToGroup(item, g.name),
  }));
  if (current) {
    entries.push({ separator: true });
    entries.push({
      label: '移出分组（未分组）',
      icon: 'x',
      onSelect: () => moveItemToGroup(item, ''),
    });
  }
  entries.push({ separator: true });
  entries.push({
    label: '新建分组…',
    icon: 'plus',
    onSelect: async () => {
      const name = await askGroupName({ title: '新建分组', confirmText: '创建并移入' });
      if (name) await moveItemToGroup(item, name);
    },
  });
  openPopover(anchor, entries, { label: '移到分组', align: 'right' });
}

/**
 * 侧栏分组行的「⋯」菜单
 * @param {Element} anchor
 * @param {{name:string,count:number}} group
 */
export function openGroupMenu(anchor, group) {
  if (!group) return;
  openPopover(
    anchor,
    [
      { label: '重命名…', icon: 'pencil', onSelect: () => renameGroup(group) },
      { separator: true },
      { label: '删除分组…', icon: 'trash', danger: true, onSelect: () => deleteGroup(group, group.count) },
    ],
    { label: group.name },
  );
}
