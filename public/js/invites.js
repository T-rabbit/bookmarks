/**
 * invites.js — 站长专用「邀请码」管理弹窗（SPEC v1.1 §14）
 *
 * - 列表：码（等宽 + 一键复制）、备注、状态（未使用 / 已使用 + 时间）
 * - 未使用的码可撤销（DELETE /api/invites/:code）
 * - 底部：备注输入 + 「生成新邀请码」，生成后高亮并尝试写入剪贴板（失败静默）
 * - 非站长：入口不渲染，这里再兜一层（后端同样会 404）
 *
 * 渲染约定与项目其余部分一致：只用 createElement / textContent，零 innerHTML。
 */

import { api, errorMessage } from './api.js';
import { el, clear, copyText, timeAgo, focusInput } from './dom.js';
import { icon } from './icons.js';
import { toast } from './toast.js';
import { askConfirm, lockScroll, unlockScroll } from './dialogs.js';
import * as store from './store.js';

/* =========================================================
   纯函数（可单测，不碰 DOM）
   ========================================================= */
/**
 * 按创建时间倒序。
 * 只比较 createdAt：Array#sort 是稳定排序，同一毫秒生成的码会保持后端返回的顺序，
 * 不会因为再加 code 兜底排序而把列表顺序打乱（后端契约就是 created_at DESC）。
 */
export function sortInvites(items = []) {
  return items
    .slice()
    .sort((a, b) => (Number(b && b.createdAt) || 0) - (Number(a && a.createdAt) || 0));
}

export function formatAbsoluteTime(ms) {
  const t = Number(ms);
  if (!t) return '';
  try {
    return new Date(t).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return '';
  }
}

/** 短绝对时间：11-12 12:03（用于「创建于 11-12 12:03」这种紧凑写法） */
export function formatShortTime(ms) {
  const t = Number(ms);
  if (!t) return '';
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 中文前缀拼接：中文与中文之间不留空格，中文与数字之间留一个空格 */
const withCN = (prefix, text) => `${prefix}${/^[0-9]/.test(text) ? ' ' : ''}${text}`;

/**
 * 状态文案：未使用 / 已使用（附时间）
 * 中文之间不留空格：`创建于刚刚` / `刚刚使用`；中文与数字之间保留空格：`创建于 2 天前`。
 * 如果创建和使用发生在同一分钟内（两个相对时间都是「刚刚」），创建时间改用绝对时间，
 * 避免出现「刚刚 · 刚刚」两个同义时间词，同时不丢信息。
 */
export function inviteStatus(invite) {
  const used = Boolean(invite && (invite.usedAt != null || invite.usedBy != null));
  const createdAt = Number(invite && invite.createdAt) || 0;
  const usedAt = Number(invite && invite.usedAt) || 0;

  const createdRelative = createdAt ? timeAgo(createdAt) || formatShortTime(createdAt) : '';
  const usedRelative = usedAt ? timeAgo(usedAt) || formatShortTime(usedAt) : '';
  const sameMoment = Boolean(used && createdRelative && usedRelative && createdRelative === usedRelative);
  const created = sameMoment ? formatShortTime(createdAt) || createdRelative : createdRelative;

  return {
    used,
    label: used ? '已使用' : '未使用',
    createdText: created ? withCN('创建于', created) : '',
    usedText: used ? (usedRelative ? `${usedRelative}使用` : '已使用') : '',
  };
}

/** 未使用数量（列表副标题用） */
export function countUnused(items = []) {
  return items.reduce((n, item) => (inviteStatus(item).used ? n : n + 1), 0);
}

/**
 * 单条邀请码的视图模型：DOM 渲染只负责摆放，不在这里判断业务
 * @returns {{code:string, used:boolean, badgeLabel:string, badgeClass:string,
 *            noteText:string, hasNote:boolean, meta:string[], revocable:boolean}}
 */
export function inviteView(invite) {
  const status = inviteStatus(invite);
  const note = invite && invite.note ? String(invite.note) : '';
  return {
    code: String((invite && invite.code) || ''),
    used: status.used,
    badgeLabel: status.label,
    badgeClass: status.used ? 'is-used' : 'is-unused',
    noteText: note ? `备注：${note}` : '无备注',
    hasNote: Boolean(note),
    meta: [status.createdText, status.usedText].filter(Boolean),
    revocable: !status.used,
  };
}

/* =========================================================
   弹窗
   ========================================================= */
let ui = null;
let generating = false;

function build() {
  const dialog = el('dialog', {
    class: 'dialog',
    id: 'invites-dialog',
    'aria-labelledby': 'invites-title',
  });

  const titleEl = el('h2', { id: 'invites-title', text: '邀请码' });
  const subEl = el('span', { class: 'sub', text: '邀请新用户注册时使用' });
  const closeBtn = el(
    'button',
    { type: 'button', class: 'icon-btn', 'aria-label': '关闭' },
    icon('x', { size: 16, stroke: 2.2 }),
  );
  const head = el('header', { class: 'dialog-head' }, titleEl, subEl, closeBtn);

  const listHost = el('div', { class: 'invite-list', role: 'list' });

  const noteInput = el('input', {
    class: 'input',
    id: 'invite-note-input',
    type: 'text',
    maxlength: '100',
    autocomplete: 'off',
    placeholder: '备注（可选），比如：给老王',
    'aria-label': '新邀请码备注',
  });

  const generateLabel = el('span', { text: '生成新邀请码' });
  const generateBtn = el(
    'button',
    { class: 'btn btn-primary', type: 'button', id: 'invite-generate' },
    icon('plus', { size: 15, stroke: 2.2 }),
    generateLabel,
    el('kbd', { text: 'Ctrl ↵' }),
  );

  const newBlock = el(
    'div',
    { class: 'invite-new' },
    el('label', { class: 'field-label', for: 'invite-note-input' }, '生成新邀请码'),
    el('div', { class: 'invite-new-row' }, noteInput, generateBtn),
    el('p', {
      class: 'hint',
      text: '生成的码会自动复制到剪贴板，发给对方即可；未使用的码可以随时撤销。',
    }),
  );

  const body = el('div', { class: 'dialog-body' }, listHost, newBlock);
  dialog.append(head, body);
  document.body.append(dialog);

  const state = { items: [], highlight: null, loading: false, error: '' };

  /* ---------- 渲染 ---------- */
  const render = () => {
    clear(listHost);

    if (state.loading) {
      for (let i = 0; i < 3; i += 1) listHost.append(el('div', { class: 'skeleton invite-skeleton' }));
      return;
    }

    if (state.error) {
      listHost.append(
        el(
          'div',
          { class: 'invite-empty' },
          el('p', { text: state.error }),
          el(
            'button',
            { class: 'btn btn-ghost btn-sm', type: 'button', 'data-act': 'retry' },
            icon('sparkle', { size: 14 }),
            '重试',
          ),
        ),
      );
      return;
    }

    if (!state.items.length) {
      listHost.append(
        el(
          'div',
          { class: 'invite-empty' },
          el('p', { text: '还没有邀请码，点下面生成一个' }),
          el('p', { class: 'invite-empty-sub', text: '邀请码只在注册时用一次，用来挡住爬虫乱注册。' }),
        ),
      );
      return;
    }

    for (const invite of state.items) {
      listHost.append(itemNode(invite));
    }

    if (state.highlight) {
      const node = [...listHost.querySelectorAll('.invite-item')].find(
        (n) => n.dataset.code === state.highlight,
      );
      if (node) {
        node.classList.add('is-new');
        node.scrollIntoView({ block: 'nearest' });
      }
      state.highlight = null;
    }
  };

  const itemNode = (invite) => {
    const view = inviteView(invite);
    const code = view.code;

    const copyBtn = el(
      'button',
      { type: 'button', class: 'icon-btn', 'data-act': 'copy', 'aria-label': `复制邀请码 ${code}`, title: '复制邀请码' },
      icon('copy', { size: 14 }),
    );
    const badge = el('span', {
      class: `invite-badge ${view.badgeClass}`,
      text: view.badgeLabel,
    });

    const main = el(
      'div',
      { class: 'invite-item-main' },
      el('code', { class: 'invite-code', text: code }),
      copyBtn,
      badge,
    );

    if (view.revocable) {
      const revoke = el(
        'button',
        {
          type: 'button',
          class: 'btn btn-quiet btn-sm invite-revoke',
          'data-act': 'revoke',
          title: '撤销后这个邀请码将无法用于注册',
        },
        '撤销',
      );
      main.append(revoke);
    }

    const meta = el('div', { class: 'invite-meta' });
    const parts = [
      el('span', {
        class: `invite-note${view.hasNote ? '' : ' is-empty'}`,
        text: view.noteText,
      }),
    ];
    if (view.meta[0]) {
      parts.push(
        el('span', { class: 'invite-time', text: view.meta[0], title: formatAbsoluteTime(invite.createdAt) }),
      );
    }
    if (view.meta[1]) {
      parts.push(
        el('span', { class: 'invite-time is-used', text: view.meta[1], title: formatAbsoluteTime(invite.usedAt) }),
      );
    }
    parts.forEach((node, index) => {
      if (index > 0) meta.append(el('span', { class: 'invite-sep', text: '·', 'aria-hidden': 'true' }));
      meta.append(node);
    });

    return el(
      'div',
      { class: 'invite-item', role: 'listitem', dataset: { code } },
      main,
      meta,
    );
  };

  const setSubtitle = () => {
    const unused = countUnused(state.items);
    subEl.textContent = state.items.length
      ? `共 ${state.items.length} 个 · 未使用 ${unused} 个`
      : '邀请新用户注册时使用';
  };

  const renderAll = () => {
    render();
    setSubtitle();
  };

  /* ---------- 数据 ---------- */
  const reload = async () => {
    state.loading = true;
    state.error = '';
    renderAll();
    try {
      const res = await api.invites();
      state.items = sortInvites((res && res.items) || []);
      state.loading = false;
      renderAll();
    } catch (err) {
      state.loading = false;
      if (err && err.status === 404) {
        // 后端对「非站长」和（当前实现）未登录都返回 404：
        // 再探一次会话，区分「不是站长」和「登录过期」，避免给错提示
        let expired = false;
        try {
          await api.me();
        } catch (meErr) {
          expired = Boolean(meErr && meErr.status === 401);
        }
        state.error = expired ? '登录已过期，请刷新页面重新登录' : '只有站长可以管理邀请码';
      } else {
        state.error = errorMessage(err);
      }
      renderAll();
    }
  };

  const generate = async () => {
    if (generating) return;
    generating = true;
    generateBtn.disabled = true;
    generateLabel.textContent = '生成中…';
    try {
      const note = noteInput.value.trim();
      const res = await api.createInvite(note);
      const invite = res && res.invite;
      if (!invite || !invite.code) {
        toast('生成失败，请重试', 'error');
        return;
      }
      state.items = sortInvites([invite, ...state.items.filter((it) => it.code !== invite.code)]);
      state.highlight = invite.code;
      noteInput.value = '';
      state.loading = false;
      state.error = '';
      renderAll();
      toast(`已生成邀请码 ${invite.code}`, 'success', 3200);
      // 复制失败就静默，不打扰
      copyText(invite.code)
        .then((ok) => {
          if (ok) toast('邀请码已复制到剪贴板', 'success', 1600);
        })
        .catch(() => {});
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      generating = false;
      generateBtn.disabled = false;
      generateLabel.textContent = '生成新邀请码';
    }
  };

  const revoke = async (invite) => {
    const code = String(invite.code || '');
    const ok = await askConfirm({
      title: '撤销这个邀请码？',
      message: `撤销后，${code} 将无法再用于注册。这个操作不会影响已经注册的用户。`,
      confirmText: '撤销',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteInvite(code);
      state.items = state.items.filter((it) => it.code !== code);
      renderAll();
      toast('已撤销邀请码', 'success');
    } catch (err) {
      if (err && err.code === 'invite_used') toast('这个邀请码已经被使用，不能撤销', 'error');
      else toast(errorMessage(err), 'error');
    }
  };

  /* ---------- 事件 ---------- */
  const findInvite = (node) => {
    const holder = node.closest('.invite-item');
    if (!holder) return null;
    return state.items.find((it) => it.code === holder.dataset.code) || null;
  };

  listHost.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;
    const actionEl = target.closest('[data-act]');
    if (!actionEl) return;
    const act = actionEl.dataset.act;
    if (act === 'retry') {
      reload();
      return;
    }
    const invite = findInvite(actionEl);
    if (!invite) return;
    if (act === 'copy') {
      copyText(String(invite.code))
        .then((ok) => toast(ok ? '邀请码已复制' : '复制失败，请手动选中复制', ok ? 'success' : 'error', 1800))
        .catch(() => {});
    } else if (act === 'revoke') {
      revoke(invite);
    }
  });

  generateBtn.addEventListener('click', generate);
  noteInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      generate();
    }
  });
  dialog.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      generate();
    }
  });
  closeBtn.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', unlockScroll);

  return {
    dialog,
    state,
    noteInput,
    reload,
    generate,
    revoke,
    renderAll,
    open() {
      if (!dialog.open) {
        dialog.showModal();
        lockScroll();
      }
      noteInput.value = '';
      focusInput(noteInput);
    },
  };
}

function ensure() {
  if (!ui) ui = build();
  return ui;
}

/**
 * 打开邀请码管理弹窗（仅站长）
 * @returns {Promise<boolean>} 是否真的打开了
 */
export async function openInvites() {
  const user = store.state.user;
  if (!user || !user.isOwner) {
    toast('只有站长可以管理邀请码', 'error');
    return false;
  }
  const inst = ensure();
  inst.open();
  await inst.reload();
  return true;
}

/** 供测试/调试读取当前实例（未创建时为 null） */
export function _ui() {
  return ui;
}
