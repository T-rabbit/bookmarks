/**
 * icons.js — 内联 SVG 图标库
 * 全部用 createElementNS 生成，不拼字符串、不用 innerHTML。
 * 线性图标统一 24×24 视框、currentColor 描边。
 */

const NS = 'http://www.w3.org/2000/svg';

const PATHS = {
  search: ['M11 4.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Z', 'M15.8 15.8 20 20'],
  plus: ['M12 5v14M5 12h14'],
  star: ['m12 3.6 2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.8l5.9-.9Z'],
  pencil: ['M4 20h4l10.5-10.5-4-4L4 16v4Z', 'm13.5 6.5 4 4'],
  trash: ['M4 7h16', 'M9.5 7V4.5h5V7', 'M6.5 7l.9 12.5h9.2L17.5 7', 'M10.5 11.5v5M13.5 11.5v5'],
  copy: ['M9.5 9.5h9v10h-9z', 'M6 15H4.5V5H15v1.5'],
  sun: [
    'M12 7.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9Z',
    'M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2',
    'M5.2 5.2l1.5 1.5M17.3 17.3l1.5 1.5M18.8 5.2l-1.5 1.5M6.7 17.3l-1.5 1.5',
  ],
  moon: ['M20 14.3A8.5 8.5 0 0 1 9.7 4a8.5 8.5 0 1 0 10.3 10.3Z'],
  x: ['M6 6l12 12M18 6 6 18'],
  check: ['m5 12.5 4.2 4.2L19 7'],
  alert: ['M12 4.5 21 20H3L12 4.5Z', 'M12 10v4.5M12 17.2v.2'],
  'chevron-down': ['m6 9.5 6 6 6-6'],
  upload: ['M12 16.5V4M7.5 8.5 12 4l4.5 4.5', 'M5 20h14'],
  download: ['M12 4v12.5M7.5 12 12 16.5l4.5-4.5', 'M5 20h14'],
  logout: ['M15 12H4', 'M8 8l-4 4 4 4', 'M14 5h4a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-4'],
  tag: ['M4 4h7.2L20 12.8 13 19.8 4.2 11V4Z', 'M7.6 7.6v.2'],
  globe: [
    'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Z',
    'M3.5 12h17',
    'M12 3.5c2.4 2.3 3.7 5.3 3.7 8.5s-1.3 6.2-3.7 8C9.6 18.2 8.3 15.2 8.3 12S9.6 5.8 12 3.5Z',
  ],
  external: ['M14 4h6v6', 'M20 4 11.5 12.5', 'M18.5 14v4.5A1.5 1.5 0 0 1 17 20H5.5A1.5 1.5 0 0 1 4 18.5V7a1.5 1.5 0 0 1 1.5-1.5H10'],
  inbox: [
    'M4 13.5 6.5 5h11L20 13.5V19a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 19v-5.5Z',
    'M4 13.5h5l1 2.5h4l1-2.5h5',
  ],
  file: ['M7 3.5h7L18.5 8v12.5H7Z', 'M14 3.5V8h4.5'],
  folder: ['M3.5 7.5A1.5 1.5 0 0 1 5 6h4l2 2h7a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 18 19H5a1.5 1.5 0 0 1-1.5-1.5Z'],
  'folder-move': ['M3.5 7.5A1.5 1.5 0 0 1 5 6h4l2 2h7a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 18 19H5a1.5 1.5 0 0 1-1.5-1.5Z', 'M9 13h6M12.5 10.5 15 13l-2.5 2.5'],
  'more-horizontal': ['M6 12h.01M12 12h.01M18 12h.01'],
  grip: ['M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01'],
  clock: ['M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Z', 'M12 7.5V12l3 1.8'],
  eye: ['M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z'],
  'eye-off': ['M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z', 'M4 4l16 16'],
  sparkle: ['M12 3.5l1.7 5 5 1.7-5 1.7-1.7 5-1.7-5-5-1.7 5-1.7Z'],
  'arrow-right': ['M4 12h15', 'm14 7 5 5-5 5'],
};

const SOLID = new Set(['star']);

/**
 * 创建一个内联 SVG 图标元素
 * @param {string} name 图标名
 * @param {{size?:number, stroke?:number, class?:string, filled?:boolean, label?:string}} [opts]
 * @returns {SVGElement}
 */
export function icon(name, opts = {}) {
  const paths = PATHS[name];
  if (!paths) throw new Error(`未知图标：${name}`);
  const { size = 16, stroke = 1.8, filled = false, label = '' } = opts;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('class', ['icon', opts.class].filter(Boolean).join(' '));
  svg.setAttribute('fill', filled ? 'currentColor' : 'none');
  if (!filled) {
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', String(stroke));
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
  }
  if (label) {
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
  } else {
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
  }
  for (const d of paths) {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

/** 该图标是否支持实心版本 */
export function isSolidIcon(name) {
  return SOLID.has(name);
}
