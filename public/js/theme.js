/**
 * theme.js — 深浅色主题
 * - 默认跟随系统 prefers-color-scheme
 * - 手动切换后记在 localStorage（bm-theme），不再跟随系统
 * - 首屏防闪白由 index.html / login.html <head> 里的内联脚本完成
 */

import { clear } from './dom.js';
import { icon } from './icons.js';

const KEY = 'bm-theme';
const mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

function readSaved() {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : null;
  } catch {
    return null;
  }
}

function writeSaved(theme) {
  try {
    localStorage.setItem(KEY, theme);
  } catch {
    /* 隐私模式忽略 */
  }
}

export function getTheme() {
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
}

export function applyTheme(theme, persist = true) {
  const next = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', next);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', next === 'dark' ? '#0c0e12' : '#4f46e5');
  if (persist) writeSaved(next);
  renderToggles();
  return next;
}

export function toggleTheme() {
  return applyTheme(getTheme() === 'dark' ? 'light' : 'dark');
}

/** 把 sun/moon 图标画进所有 [data-theme-toggle] 按钮 */
export function renderToggles() {
  const dark = getTheme() === 'dark';
  for (const btn of document.querySelectorAll('[data-theme-toggle]')) {
    const slot = btn.querySelector('.theme-icon');
    if (slot) {
      clear(slot);
      slot.append(icon(dark ? 'sun' : 'moon', { size: 16 }));
    } else {
      clear(btn);
      btn.append(icon(dark ? 'sun' : 'moon', { size: 16 }));
    }
    const label = dark ? '切换到浅色主题' : '切换到深色主题';
    btn.setAttribute('aria-label', label);
    btn.setAttribute('title', `${label} (T)`);
    btn.setAttribute('aria-pressed', String(dark));
  }
  for (const node of document.querySelectorAll('[data-theme-label]')) {
    node.textContent = dark ? '浅色' : '深色';
  }
}

/** 初始化：套用已保存主题；没有保存过就跟随系统（并随系统变化） */
export function initTheme() {
  const saved = readSaved();
  if (saved) {
    document.documentElement.setAttribute('data-theme', saved);
  } else if (mq) {
    document.documentElement.setAttribute('data-theme', mq.matches ? 'dark' : 'light');
  }
  renderToggles();

  if (mq && typeof mq.addEventListener === 'function') {
    mq.addEventListener('change', (e) => {
      if (readSaved()) return; // 用户手动选过，就不再跟随系统
      applyTheme(e.matches ? 'dark' : 'light', false);
    });
  }

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-theme-toggle]');
    if (!btn) return;
    e.preventDefault();
    toggleTheme();
  });
}
