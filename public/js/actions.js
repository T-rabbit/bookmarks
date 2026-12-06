/**
 * actions.js — 用户操作（打开 / 收藏 / 复制 / 添加 / 编辑 / 删除 / 导入导出）
 * 视图层只调用这里的函数，方便统一做 toast、错误兜底和本地状态同步。
 */

import { api, errorMessage } from './api.js';
import { copyText, isHttpUrl, normalizeUrlInput } from './dom.js';
import { el } from './dom.js';
import { toast } from './toast.js';
import * as store from './store.js';
import { openEditor, openImport, confirmDelete, askConfirm, openBatchGroupDialog, openBatchTagsDialog } from './dialogs.js';

/** 打开书签：新标签页打开 + 记录访问（先打开，避免被弹窗拦截）；支持双地址自动/手动选择 */
export function openItem(item, overrideUrl = '') {
  if (!item) return;
  const targetUrl = overrideUrl || store.preferredUrlFor(item);
  if (!isHttpUrl(targetUrl)) {
    toast('这个书签的网址无效，无法打开', 'error');
    return;
  }
  window.open(targetUrl, '_blank', 'noopener,noreferrer');
  recordVisit(item);
}

/** 记录一次访问：本地先 +1（乐观），服务端返回后以服务端为准；失败回滚且不打扰用户 */
export function recordVisit(item) {
  const optimistic = {
    ...item,
    clickCount: (Number(item.clickCount) || 0) + 1,
    lastClickedAt: Date.now(),
  };
  store.upsertItem(optimistic);
  api
    .visit(item.id)
    .then((res) => {
      if (res && res.item) store.upsertItem(res.item);
    })
    .catch(() => {
      store.upsertItem(item);
    });
}

/** 保存后如果新数据被当前筛选/搜索挡住，就切回「全部书签」，避免「保存成功却看不到」 */
function revealSaved(item) {
  if (!item) return;
  const visible = store.visibleItems().some((it) => it.id === item.id);
  if (visible) return;
  store.clearFilters();
  store.setQuery('');
  const input = document.getElementById('q');
  if (input) input.value = '';
  toast('已切回「全部书签」，新保存的书签在列表顶部', 'info', 2400);
}

export function addBookmark() {
  openEditor({ onSaved: revealSaved });
}

export function editBookmark(item) {
  if (!item) return;
  openEditor({ item, onSaved: revealSaved });
}

export async function removeBookmark(item) {
  if (!item) return false;
  return confirmDelete(item);
}

export async function toggleFavorite(item) {
  if (!item) return;
  const next = !item.isFavorite;
  // 先乐观更新，失败回滚
  store.upsertItem({ ...item, isFavorite: next });
  try {
    const res = await api.update(item.id, { is_favorite: next });
    if (res && res.item) store.upsertItem(res.item);
    toast(next ? '已加入收藏' : '已取消收藏', 'success', 1500);
  } catch (err) {
    store.upsertItem(item);
    toast(errorMessage(err), 'error');
  }
}

export async function copyLink(item) {
  if (!item) return;
  const targetUrl = store.preferredUrlFor(item);
  const ok = await copyText(targetUrl);
  toast(ok ? '链接已复制' : '复制失败，请手动复制', ok ? 'success' : 'error', 1800);
}

/**
 * v1.4：提交自定义顺序
 * 先乐观写入本地（立即重绘 + 缓存），再调 PUT /api/bookmarks/reorder；
 * 失败回滚到 previousIds 并 toast，成功用响应 rev 校准缓存。
 */
export async function commitOrder(orderedIds, { previousIds } = {}) {
  const prev = previousIds || store.customOrderedIds();
  store.applyOrderIds(orderedIds);
  try {
    await api.reorder(orderedIds);
    store.syncRevFromApi();
    return true;
  } catch (err) {
    store.applyOrderIds(prev);
    toast(errorMessage(err), 'error');
    return false;
  }
}

/**
 * 键盘等价：把某书签在「可见列表」里上移/下移一位
 * @param {object} item
 * @param {-1|1} delta
 * @returns {{ok:boolean, index?:number, total?:number, reason?:string}}
 */
export async function moveByDelta(item, delta) {
  if (!item) return { ok: false, reason: 'missing' };
  if (store.state.sort !== 'custom') {
    toast(`当前按「${sortLabel(store.state.sort)}」排序，切到「自定义顺序」才能调整位置`, 'info', 3200);
    return { ok: false, reason: 'mode' };
  }
  const visible = store.visibleItems();
  const from = visible.findIndex((it) => it.id === item.id);
  if (from < 0) return { ok: false, reason: 'missing' };
  const to = Math.max(0, Math.min(visible.length - 1, from + delta));
  if (to === from) return { ok: false, reason: 'edge' };
  const visibleIds = visible.map((it) => it.id);
  // 先摘掉自己、再插到目标下标（顺序不能反，否则会产生重复 id）
  visibleIds.splice(from, 1);
  visibleIds.splice(to, 0, item.id);
  const merged = store.mergeVisibleOrder(visibleIds);
  await commitOrder(merged);
  return { ok: true, index: to + 1, total: visible.length };
}

/** 排序名称文案（toast / 提示用） */
export function sortLabel(kind) {
  return (
    {
      created: '最近添加',
      clicked: '最近访问',
      popular: '最常访问',
      title: '标题 A→Z',
      custom: '自定义顺序',
    }[kind] || '自定义顺序'
  );
}

/** 空状态里的「粘贴网址直接保存」 */
export async function quickAdd(rawUrl) {
  const res = normalizeUrlInput(rawUrl);
  if (!res.ok) {
    toast(res.error, 'error');
    return false;
  }
  try {
    const created = await api.create({ url: res.url });
    if (created && created.item) store.upsertItem(created.item);
    toast('书签已添加', 'success');
    return true;
  } catch (err) {
    toast(err && err.status === 409 ? '这个网址已经在书签里了' : errorMessage(err), 'error');
    return false;
  }
}

/**
 * 重新拉取全部数据（失败时把错误显示在列表里，而不是静默失败）
 */
export async function refresh({ silent = false } = {}) {
  try {
    await store.reload();
    if (!silent) toast('已刷新', 'success', 1200);
  } catch (err) {
    store.state.error = errorMessage(err);
    store.state.ready = true;
    store.emit();
    toast(errorMessage(err), 'error');
  }
}

export function importBookmarks() {
  openImport();
}

/** 导出：交给浏览器处理 Content-Disposition 附件下载 */
export function exportBookmarks(format = 'html') {
  const a = el('a', {
    href: api.exportHref(format),
    download: '',
    rel: 'noopener',
    style: { display: 'none' },
  });
  document.body.append(a);
  a.click();
  setTimeout(() => a.remove(), 0);
  toast('正在准备导出文件…', 'info', 2000);
}

/* ---------- v1.5 批量操作 ---------- */
export async function batchMoveGroup() {
  const ids = [...store.state.checkedIds];
  if (!ids.length) return;
  const target = await openBatchGroupDialog(ids.length);
  if (target === null) return;
  try {
    const res = await api.batchBookmarks({ action: 'move_group', ids, group: target });
    store.batchMoveGroupLocal(ids, target);
    store.setBatchMode(false);
    toast(target ? `已将 ${res.affected} 条书签移到「${target}」` : `已将 ${res.affected} 条书签移出分组`, 'success');
  } catch (err) {
    toast(errorMessage(err), 'error');
  }
}

export async function batchAddTags() {
  const ids = [...store.state.checkedIds];
  if (!ids.length) return;
  const tags = await openBatchTagsDialog(ids.length);
  if (!tags || !tags.length) return;
  try {
    const res = await api.batchBookmarks({ action: 'add_tags', ids, tags });
    store.batchAddTagsLocal(ids, tags);
    store.setBatchMode(false);
    toast(`已为 ${res.affected} 条书签添加标签`, 'success');
  } catch (err) {
    toast(errorMessage(err), 'error');
  }
}

export async function batchDelete() {
  const ids = [...store.state.checkedIds];
  if (!ids.length) return;
  const ok = await askConfirm({
    title: `删除选中的 ${ids.length} 条书签？`,
    message: '批量删除后无法恢复，请确认是否继续。',
    confirmText: `删除 ${ids.length} 条`,
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await api.batchBookmarks({ action: 'delete', ids });
    store.batchDeleteLocal(ids);
    store.setBatchMode(false);
    toast(`已删除 ${res.affected} 条书签`, 'success');
  } catch (err) {
    toast(errorMessage(err), 'error');
  }
}
