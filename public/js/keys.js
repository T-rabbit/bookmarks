/**
 * keys.js — 全局键盘快捷键
 *
 *  /            聚焦搜索
 *  Ctrl/⌘ + K   聚焦搜索
 *  ↑ / ↓        在结果间移动选中（搜索框内、页面任意处都可用）
 *  Enter        打开选中的书签（搜索框内即打开第一条命中）
 *  Esc          清空搜索 / 取消选中
 *  n            新建书签
 *  t            切换深浅色
 *  Ctrl/⌘ + ↵   保存弹窗（由弹窗自己处理）
 *
 * 输入框内除搜索框外都不抢键，保证正常打字。
 */

import * as store from './store.js';

export function isEditable(node) {
  if (!(node instanceof Element)) return false;
  if (node.isContentEditable) return true;
  return /^(input|textarea|select)$/i.test(node.tagName);
}

/**
 * @param {{onNew:Function, onOpen:Function, onFocusSearch:Function, onToggleTheme:Function}} handlers
 */
export function installKeyboard({ onNew, onOpen, onFocusSearch, onToggleTheme }) {
  document.addEventListener(
    'keydown',
    (e) => {
      // 弹窗打开时把键盘交给弹窗（Esc 原生关闭，Ctrl+Enter 弹窗内处理）
      if (document.querySelector('dialog[open]')) return;
      if (e.isComposing) return; // 中文输入法组词中

      const target = e.target;
      const editable = isEditable(target);
      const search = document.getElementById('q');
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key;

      // Ctrl/⌘ + K 聚焦搜索
      if (mod && (key === 'k' || key === 'K')) {
        e.preventDefault();
        onFocusSearch();
        return;
      }

      // / 聚焦搜索
      if (!editable && key === '/') {
        e.preventDefault();
        onFocusSearch();
        return;
      }

      // n 新建
      if (!editable && (key === 'n' || key === 'N') && !mod && !e.altKey) {
        e.preventDefault();
        onNew();
        return;
      }

      // t 切换主题
      if (!editable && (key === 't' || key === 'T') && !mod && !e.altKey) {
        e.preventDefault();
        onToggleTheme();
        return;
      }

      // Esc：清空搜索 / 取消选中
      if (key === 'Escape') {
        if (editable && target !== search) return;
        if (store.state.query) {
          e.preventDefault();
          if (search) search.value = '';
          store.setQuery('');
          return;
        }
        if (store.state.selectedId !== null) {
          e.preventDefault();
          store.clearSelection();
          return;
        }
        if (target === search) search.blur();
        return;
      }

      // ↑ / ↓ 移动选中
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        if (editable && target !== search) return;
        const list = store.visibleItems();
        if (!list.length) return;
        e.preventDefault();
        if (!editable && search && document.activeElement !== search) onFocusSearch();
        store.moveSelection(key === 'ArrowDown' ? 1 : -1);
        return;
      }

      // Enter 打开选中 / 第一条命中
      if (key === 'Enter' && !mod && !e.shiftKey && !e.altKey) {
        if (editable && target !== search) return;
        const hasQuery = store.state.query.trim().length > 0;
        if (!hasQuery && store.state.selectedId === null) return;
        const item = store.selectedOrFirst();
        if (!item) return;
        e.preventDefault();
        onOpen(item);
      }
    },
    { capture: false },
  );
}
