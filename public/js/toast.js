/**
 * toast.js — 右上角轻提示（2.5 秒自动消失）
 * 同时最多 3 条，消息一律 textContent。
 */

import { el } from './dom.js';
import { icon } from './icons.js';

const MAX_TOASTS = 3;
const DEFAULT_DURATION = 2500;

let host = null;

function getHost() {
  if (host && host.isConnected) return host;
  host = document.getElementById('toast-host');
  if (!host) {
    host = el('div', { class: 'toast-host', role: 'status', 'aria-live': 'polite' });
    document.body.append(host);
  }
  return host;
}

function iconNameFor(type) {
  if (type === 'success') return 'check';
  if (type === 'error') return 'alert';
  return 'sparkle';
}

/**
 * @param {string} message
 * @param {'info'|'success'|'error'} [type]
 * @param {number} [duration]
 */
export function toast(message, type = 'info', duration = DEFAULT_DURATION) {
  const target = getHost();
  const node = el(
    'div',
    { class: `toast is-${type}` },
    icon(iconNameFor(type), { size: 15, stroke: 2.1 }),
    el('span', { class: 'toast-text', text: String(message) }),
  );
  target.append(node);

  // 超出上限时移除最早的
  while (target.children.length > MAX_TOASTS) {
    target.firstElementChild?.remove();
  }

  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    node.classList.add('is-leaving');
    setTimeout(() => node.remove(), 190);
  };
  const timer = setTimeout(remove, duration);
  node.addEventListener('click', () => {
    clearTimeout(timer);
    remove();
  });
  return remove;
}

export default toast;
