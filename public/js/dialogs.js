/**
 * dialogs.js — 弹窗（添加/编辑书签、导入、危险操作确认）
 * 全部用 createElement + textContent 构建，用户输入不进 innerHTML。
 */

import { api, errorMessage, faviconUrl } from './api.js';
import { el, clear, normalizeUrlInput, hueOf, hostOf, isLanUrl, letterOf, faviconFor, debounce, focusInput } from './dom.js';
import { icon } from './icons.js';
import { toast } from './toast.js';
import * as store from './store.js';

const MAX_TAGS = 20;
const MAX_TAG_LEN = 24;

/* =========================================================
   通用：弹窗开合
   ========================================================= */
export function lockScroll() {
  document.body.classList.add('no-scroll');
}

export function unlockScroll() {
  if (!document.querySelector('dialog[open]')) document.body.classList.remove('no-scroll');
}

function closeDialog(dialog) {
  if (dialog && dialog.open) dialog.close();
}

/* =========================================================
   标签 chip 输入
   ========================================================= */
function createTagInput() {
  const wrap = el('div', { class: 'tag-input' });
  const field = el('input', {
    class: 'tag-field',
    type: 'text',
    maxlength: String(MAX_TAG_LEN),
    placeholder: '回车或逗号添加标签',
    autocomplete: 'off',
    'aria-label': '添加标签',
  });
  /** @type {string[]} */
  let tags = [];

  const chipFor = (name) => {
    const remove = el(
      'button',
      { type: 'button', 'aria-label': `移除标签 ${name}` },
      icon('x', { size: 10, stroke: 2.6 }),
    );
    const chip = el('span', { class: 'tag-chip' }, el('span', { class: 'tag-chip-name', text: name }), remove);
    remove.addEventListener('click', (e) => {
      e.stopPropagation();
      tags = tags.filter((t) => t !== name);
      chip.remove();
      field.focus();
    });
    return chip;
  };

  const redraw = () => {
    for (const chip of [...wrap.querySelectorAll('.tag-chip')]) chip.remove();
    for (const name of tags) wrap.insertBefore(chipFor(name), field);
    if (!tags.length) wrap.insertBefore(field, null);
  };

  const addTag = (raw) => {
    const value = String(raw || '')
      .replace(/^#+/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!value) return false;
    if (Array.from(value).length > MAX_TAG_LEN) {
      field.classList.add('is-invalid');
      setTimeout(() => field.classList.remove('is-invalid'), 900);
      return false;
    }
    if (tags.some((t) => t.toLowerCase() === value.toLowerCase())) return false;
    if (tags.length >= MAX_TAGS) return false;
    tags.push(value);
    redraw();
    return true;
  };

  const commit = () => {
    const raw = field.value;
    if (!raw.trim()) {
      field.value = '';
      return;
    }
    for (const piece of raw.split(/[,，、\n]+/)) addTag(piece);
    field.value = '';
  };

  wrap.append(field);
  wrap.addEventListener('click', () => field.focus());
  field.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      e.stopPropagation();
      commit();
      return;
    }
    if (e.key === ',' || e.key === '，' || e.key === '、') {
      e.preventDefault();
      commit();
      return;
    }
    if (e.key === 'Backspace' && !field.value && tags.length) {
      e.preventDefault();
      tags.pop();
      redraw();
    }
  });
  field.addEventListener('blur', commit);

  return {
    wrap,
    field,
    getTags: () => {
      commit();
      return tags.slice();
    },
    setTags(list) {
      tags = [];
      for (const t of list || []) addTag(t);
      redraw();
    },
    focus: () => field.focus(),
  };
}

/* =========================================================
   添加 / 编辑书签
   ========================================================= */
let editor = null;

function buildEditor() {
  const dialog = el('dialog', {
    class: 'dialog',
    id: 'editor-dialog',
    'aria-labelledby': 'editor-title',
  });

  const titleHeading = el('h2', { id: 'editor-title', text: '添加书签' });
  const sub = el('span', { class: 'sub' });
  const closeBtn = el('button', { type: 'button', class: 'icon-btn', 'aria-label': '关闭' }, icon('x', { size: 16, stroke: 2.2 }));
  const head = el('header', { class: 'dialog-head' }, titleHeading, sub, closeBtn);

  const urlInput = el('input', {
    class: 'input',
    id: 'field-url',
    type: 'url',
    inputmode: 'url',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: 'https://example.com',
    'aria-label': '网址',
  });
  const fetchMetaBtn = el(
    'button',
    {
      type: 'button',
      class: 'btn btn-ghost btn-sm fetch-meta-btn',
      id: 'fetch-meta-btn',
      title: '自动抓取网页标题和描述',
    },
    icon('sparkle', { size: 14 }),
    el('span', { class: 'fetch-meta-label', text: '抓取信息' }),
  );
  const urlRow = el('div', { class: 'url-row' }, urlInput, fetchMetaBtn);
  const preview = el('div', { class: 'url-preview' });

  /* ---- v1.6 自定义图标工具栏（藏在编辑/添加书签弹窗里） ---- */
  const iconFileInput = el('input', {
    type: 'file',
    accept: 'image/png,image/jpeg,image/webp,image/gif,image/x-icon,image/vnd.microsoft.icon,image/svg+xml,.ico,.png,.jpg,.jpeg,.webp,.svg,.gif',
    hidden: '',
  });
  const uploadIconBtn = el(
    'button',
    {
      type: 'button',
      class: 'btn btn-ghost btn-sm icon-tool-btn',
      id: 'upload-icon-btn',
      title: '上传本地图片作为此书签的图标（也可直接 Ctrl+V 粘贴图片）',
    },
    icon('upload', { size: 13 }),
    '上传图标',
  );
  const browserIconBtn = el(
    'button',
    {
      type: 'button',
      class: 'btn btn-ghost btn-sm icon-tool-btn',
      id: 'browser-icon-btn',
      title: '尝试直接从当前浏览器抓取目标站点的 favicon 并上传',
    },
    icon('globe', { size: 13 }),
    el('span', { class: 'browser-icon-label', text: '浏览器抓取' }),
  );
  const clearIconBtn = el(
    'button',
    {
      type: 'button',
      class: 'btn btn-ghost btn-sm icon-tool-btn is-muted',
      id: 'clear-icon-btn',
      title: '清除自定义图标，恢复默认',
      hidden: '',
    },
    '恢复默认',
  );
  const helperLink = el(
    'a',
    {
      class: 'icon-helper-link',
      id: 'lan-helper-link',
      href: '/bookmarks-lan-helper.user.js',
      target: '_blank',
      rel: 'noopener',
      title: '安装脚本猫 / 油猴助手后即可绕过浏览器 CORS/混合内容限制，一键抓取内网图标',
    },
    '安装脚本助手',
  );
  const iconTools = el('div', { class: 'icon-tools' }, iconFileInput, uploadIconBtn, browserIconBtn, clearIconBtn, helperLink);

  const altUrlInput = el('input', {
    class: 'input',
    id: 'field-alt-url',
    type: 'url',
    inputmode: 'url',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: '可选，填写另一条内网或公网地址（如 https://app.example.com）',
    'aria-label': '备用网址',
  });

  const titleInput = el('input', {
    class: 'input',
    id: 'field-title',
    type: 'text',
    maxlength: '300',
    autocomplete: 'off',
    placeholder: '留空则自动用域名',
    'aria-label': '标题',
  });

  const groupInput = el('input', {
    class: 'input',
    id: 'field-group',
    type: 'text',
    maxlength: String(store.GROUP_MAX || 32),
    autocomplete: 'off',
    placeholder: '留空 = 未分组',
    'aria-label': '分组',
    list: 'group-options',
  });
  const groupOptions = el('datalist', { id: 'group-options' });

  const descInput = el('textarea', {
    class: 'textarea',
    id: 'field-desc',
    rows: '3',
    maxlength: '2000',
    placeholder: '一句备注，比如「公司 VPN 入口」（可选）',
    'aria-label': '描述',
  });

  const tagInput = createTagInput();

  const urlField = el(
    'div',
    { class: 'field' },
    el('label', { class: 'field-label', for: 'field-url' }, '网址'),
    urlRow,
    preview,
    iconTools,
  );
  const altUrlField = el(
    'div',
    { class: 'field' },
    el(
      'label',
      { class: 'field-label', for: 'field-alt-url' },
      '备用网址',
      el('span', { class: 'opt' }, '可选，内网/公网双地址'),
    ),
    altUrlInput,
    el('p', { class: 'hint', text: '同时填内网与公网地址后，会自动识别内网/公网，并支持自动判断或一键切换。' }),
  );
  const titleField = el(
    'div',
    { class: 'field' },
    el('label', { class: 'field-label', for: 'field-title' }, '标题', el('span', { class: 'opt' }, '可留空')),
    titleInput,
  );
  const groupField = el(
    'div',
    { class: 'field' },
    el(
      'label',
      { class: 'field-label', for: 'field-group' },
      '分组',
      el('span', { class: 'opt' }, '可选，一个书签最多 1 个分组'),
    ),
    groupInput,
    groupOptions,
    el('p', { class: 'hint', text: '输入已有分组名可直接归类，留空表示未分组。' }),
  );

  const descField = el(
    'div',
    { class: 'field' },
    el('label', { class: 'field-label', for: 'field-desc' }, '描述', el('span', { class: 'opt' }, '可选')),
    descInput,
  );
  const tagsField = el(
    'div',
    { class: 'field' },
    el('label', { class: 'field-label' }, '标签', el('span', { class: 'opt' }, '最多 20 个')),
    tagInput.wrap,
    el('p', { class: 'hint', text: '按回车或逗号确认一个标签；标签用来在左侧分类浏览。' }),
  );

  const body = el('div', { class: 'dialog-body' }, urlField, altUrlField, titleField, groupField, descField, tagsField);

  const formError = el('span', { class: 'form-error', role: 'alert' });
  const cancelBtn = el('button', { type: 'button', class: 'btn btn-ghost' }, '取消');
  const saveBtn = el(
    'button',
    { type: 'submit', class: 'btn btn-primary' },
    el('span', { class: 'save-label', text: '保存' }),
    el('kbd', { text: 'Ctrl ↵' }),
  );
  const foot = el('footer', { class: 'dialog-foot' }, formError, el('span', { class: 'spacer' }), cancelBtn, saveBtn);

  const form = el('form', { class: 'dialog-form', novalidate: '' }, head, body, foot);
  dialog.append(form);

  /* ---- 网址预览：只在域名变化时更新，避免每次按键都打 favicon ---- */
  const iconDraft = { action: 'keep', dataUrl: '' }; // keep | upload | delete

  const currentPreviewCustomIcon = () => {
    if (iconDraft.action === 'upload') return iconDraft.dataUrl;
    if (iconDraft.action === 'delete') return '';
    return ctx.mode === 'edit' && ctx.item && ctx.item.customIcon ? ctx.item.customIcon : '';
  };

  const syncIconButtons = () => {
    const hasCustom = Boolean(currentPreviewCustomIcon());
    clearIconBtn.hidden = !hasCustom;
    helperLink.hidden = document.documentElement.dataset.bmLanHelper === '1';
  };

  const updatePreview = () => {
    clear(preview);
    syncIconButtons();
    const raw = urlInput.value.trim();
    const rawAlt = altUrlInput.value.trim();
    const altRes = rawAlt ? normalizeUrlInput(rawAlt) : { ok: false };
    const altUrl = altRes.ok ? altRes.url : '';
    const customIcon = currentPreviewCustomIcon();
    if (!raw) {
      if (customIcon) {
        preview.append(
          faviconFor({ url: 'https://local.invalid', title: titleInput.value || '图标', customIcon }),
          el('span', { class: 'host', text: '已选择自定义图标' }),
        );
      } else {
        preview.append(el('span', { text: '粘贴网址后这里会显示网站图标' }));
      }
      return;
    }
    const res = normalizeUrlInput(raw);
    if (!res.ok) {
      preview.append(icon('alert', { size: 14 }), el('span', { class: 'host', text: res.error }));
      return;
    }
    preview.append(
      faviconFor({ url: res.url, altUrl, title: titleInput.value || hostOf(res.url), customIcon }),
      el('span', { class: 'host', text: customIcon ? `${hostOf(res.url)} · 自定义图标` : hostOf(res.url) }),
    );
  };

  /** 把 File/Blob 转为合适的 DataURL（大图自动等比压到 128×128 PNG，SVG/ICO 原样保留） */
  function readBlobAsDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.readAsDataURL(blob);
    });
  }

  async function prepareIconDataUrl(blob) {
    if (!blob || !blob.size) throw new Error('图片文件为空');
    const type = String(blob.type || '').toLowerCase();
    const isSvgOrIco = type === 'image/svg+xml' || type === 'image/x-icon' || type === 'image/vnd.microsoft.icon';
    if (isSvgOrIco || (type.startsWith('image/') && blob.size <= 64 * 1024)) {
      if (blob.size > 512 * 1024) throw new Error('图标不能超过 512KB');
      return readBlobAsDataUrl(blob);
    }
    // 普通位图（PNG/JPG/WebP/GIF）：自动缩放到 128×128 以内，避免上传几 MB 截图
    const objectUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise((resolve, reject) => {
        const elImg = new Image();
        elImg.onload = () => resolve(elImg);
        elImg.onerror = () => reject(new Error('无法解析这张图片'));
        elImg.src = objectUrl;
      });
      const maxDim = 128;
      const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
      const w = Math.max(1, Math.round((img.naturalWidth || maxDim) * scale));
      const h = Math.max(1, Math.round((img.naturalHeight || maxDim) * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const c2d = canvas.getContext('2d');
      c2d.drawImage(img, 0, 0, w, h);
      return canvas.toDataURL('image/png');
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  async function applyIconBlob(blob, sourceLabel = '图标已就绪，点击保存生效') {
    try {
      const dataUrl = await prepareIconDataUrl(blob);
      if (!dataUrl.startsWith('data:image/')) {
        toast('请选择有效的图片文件', 'error');
        return;
      }
      iconDraft.action = 'upload';
      iconDraft.dataUrl = dataUrl;
      updatePreview();
      toast(sourceLabel, 'success', 2200);
    } catch (err) {
      toast((err && err.message) || '图标处理失败', 'error');
    }
  }

  uploadIconBtn.addEventListener('click', () => {
    iconFileInput.value = '';
    iconFileInput.click();
  });
  iconFileInput.addEventListener('change', () => {
    const file = iconFileInput.files && iconFileInput.files[0];
    if (file) applyIconBlob(file);
  });
  clearIconBtn.addEventListener('click', () => {
    iconDraft.action = 'delete';
    iconDraft.dataUrl = '';
    updatePreview();
    toast('已恢复默认图标，点击保存生效', 'info', 2000);
  });

  // 支持在编辑弹窗内直接 Ctrl+V 粘贴剪贴板图片
  dialog.addEventListener('paste', (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (const entry of items) {
      if (entry.kind === 'file' && entry.type.startsWith('image/')) {
        const file = entry.getAsFile();
        if (file) {
          e.preventDefault();
          applyIconBlob(file, '已从剪贴板粘贴图标，点击保存生效');
          return;
        }
      }
    }
  });

  /** 通过脚本猫 / 油猴助手（GM_xmlhttpRequest）绕过浏览器 CORS/混合内容抓取内网图标 */
  function fetchViaLanHelper(targetUrl) {
    return new Promise((resolve, reject) => {
      const id = `bm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        document.removeEventListener('bm:fetch-lan-icon-result', onResult);
        reject(new Error('脚本助手抓取超时'));
      }, 9000);
      const onResult = (ev) => {
        let d = ev && ev.detail;
        if (typeof d === 'string') {
          try {
            d = JSON.parse(d);
          } catch {
            return;
          }
        }
        d = d || {};
        if (d.id !== id || settled) return;
        settled = true;
        clearTimeout(timer);
        document.removeEventListener('bm:fetch-lan-icon-result', onResult);
        if (d.ok && typeof d.dataUrl === 'string' && d.dataUrl.startsWith('data:image/')) {
          resolve(d.dataUrl);
        } else {
          reject(new Error(d.error || '脚本助手未找到可用图标'));
        }
      };
      document.addEventListener('bm:fetch-lan-icon-result', onResult);
      document.dispatchEvent(new CustomEvent('bm:fetch-lan-icon', { detail: JSON.stringify({ id, url: targetUrl }) }));
    });
  }

  // 尝试从访问者浏览器抓取目标站点 favicon：
  // 1) 若已安装油猴助手 → 走 GM_xmlhttpRequest（无视 CORS/混合内容，支持解析页面 <link rel="icon">）
  // 2) 若填写了公网备用地址 → 走后端 /api/favicon 直接抓取公网图标
  // 3) 兜底尝试浏览器直连 CORS fetch
  browserIconBtn.addEventListener('click', async () => {
    const res = normalizeUrlInput(urlInput.value);
    if (!res.ok) {
      formError.textContent = res.error;
      urlInput.classList.add('is-invalid');
      urlInput.focus();
      return;
    }
    const rawAlt = altUrlInput.value.trim();
    const altRes = rawAlt ? normalizeUrlInput(rawAlt) : { ok: false };
    const publicFallback =
      !isLanUrl(res.url) ? res.url : (altRes.ok && !isLanUrl(altRes.url) ? altRes.url : '');

    const label = browserIconBtn.querySelector('.browser-icon-label');
    browserIconBtn.disabled = true;
    if (label) label.textContent = '抓取中…';
    try {
      // 1) 优先走脚本猫 / 油猴助手（支持所有内网 HTTP/HTTPS 服务）
      let helperErrMsg = '';
      const hasHelper = document.documentElement.dataset.bmLanHelper === '1';
      if (hasHelper) {
        try {
          const dataUrl = await fetchViaLanHelper(res.url);
          iconDraft.action = 'upload';
          iconDraft.dataUrl = dataUrl;
          updatePreview();
          toast('已通过脚本助手抓取图标，点击保存生效', 'success', 2400);
          return;
        } catch (helperErr) {
          helperErrMsg = (helperErr && helperErr.message) || '脚本助手未能抓取到图标';
        }
      }

      // 2) 若有公网地址，直接通过服务端 /api/favicon 抓取（无 CORS 限制）
      if (publicFallback) {
        try {
          const resp = await fetch(faviconUrl(publicFallback), { credentials: 'same-origin' });
          if (resp.ok) {
            const blob = await resp.blob();
            if (blob && blob.size > 0) {
              await applyIconBlob(blob, '已通过公网地址抓取图标，点击保存生效');
              return;
            }
          }
        } catch {
          /* 继续尝试 */
        }
        if (hasHelper && publicFallback !== res.url) {
          try {
            const dataUrl = await fetchViaLanHelper(publicFallback);
            iconDraft.action = 'upload';
            iconDraft.dataUrl = dataUrl;
            updatePreview();
            toast('已通过脚本助手从公网地址抓取图标，点击保存生效', 'success', 2400);
            return;
          } catch {
            /* 继续 */
          }
        }
      }

      if (hasHelper) {
        toast(`${helperErrMsg}，请点「上传图标」或 Ctrl+V 粘贴图片`, 'error', 4000);
        return;
      }

      // 3) 兜底：尝试浏览器 CORS 直连
      let origin;
      try {
        origin = new URL(res.url).origin;
      } catch {
        return;
      }
      const candidates = [`${origin}/favicon.ico`, `${origin}/favicon.png`, `${origin}/favicon.svg`];
      let grabbed = null;
      for (const candidate of candidates) {
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 3000);
          const resp = await fetch(candidate, { mode: 'cors', credentials: 'omit', signal: ctrl.signal });
          clearTimeout(timer);
          if (!resp.ok) continue;
          const blob = await resp.blob();
          if (blob && blob.size > 0 && (blob.type.startsWith('image/') || candidate.endsWith('.ico'))) {
            grabbed = blob.type.startsWith('image/')
              ? blob
              : new Blob([blob], { type: 'image/x-icon' });
            break;
          }
        } catch {
          /* 尝试下一个候选 */
        }
      }
      if (grabbed) {
        await applyIconBlob(grabbed, '已从浏览器抓取图标，点击保存生效');
      } else {
        toast('浏览器拦截了内网抓取：请点「安装油猴助手」一键抓取，或点「上传图标」/ Ctrl+V 粘贴', 'info', 4500);
      }
    } finally {
      browserIconBtn.disabled = false;
      if (label) label.textContent = '浏览器抓取';
    }
  });
  const previewLater = debounce(updatePreview, 260);
  let lastHost = '';
  urlInput.addEventListener('input', () => {
    const raw = urlInput.value.trim();
    const res = raw ? normalizeUrlInput(raw) : { ok: false };
    const host = res.ok ? hostOf(res.url) : '';
    if (host !== lastHost) {
      lastHost = host;
      previewLater();
    }
  });
  titleInput.addEventListener('input', previewLater);
  altUrlInput.addEventListener('input', previewLater);

  /* ---- 自动抓取网页标题与描述（v1.5） ---- */
  let metaReqSeq = 0;
  async function runFetchMeta({ silent = false } = {}) {
    const res = normalizeUrlInput(urlInput.value);
    if (!res.ok) {
      if (!silent) {
        formError.textContent = res.error;
        urlInput.classList.add('is-invalid');
        urlInput.focus();
      }
      return;
    }
    const seq = ++metaReqSeq;
    const label = fetchMetaBtn.querySelector('.fetch-meta-label');
    fetchMetaBtn.disabled = true;
    if (label) label.textContent = '抓取中…';
    try {
      const meta = await api.fetchMeta(res.url);
      if (seq !== metaReqSeq || !dialog.open) return;
      let filled = false;
      if (meta && meta.title && (!silent || !titleInput.value.trim())) {
        titleInput.value = meta.title;
        filled = true;
      }
      if (meta && meta.description && (!silent || !descInput.value.trim())) {
        descInput.value = meta.description;
        filled = true;
      }
      if (filled) previewLater();
      if (!silent) {
        toast(filled ? '已抓取网页标题与描述' : '未能从该网页提取到标题或描述', filled ? 'success' : 'info');
      }
    } catch (err) {
      if (seq !== metaReqSeq) return;
      if (!silent) toast(errorMessage(err), 'error');
    } finally {
      if (seq === metaReqSeq) {
        fetchMetaBtn.disabled = false;
        if (label) label.textContent = '抓取信息';
      }
    }
  }
  fetchMetaBtn.addEventListener('click', () => runFetchMeta({ silent: false }));
  urlInput.addEventListener('paste', () => {
    setTimeout(() => {
      if (ctx.mode === 'create' && !titleInput.value.trim()) {
        runFetchMeta({ silent: true });
      }
    }, 60);
  });

  /* ---- 开合 ---- */
  const ctx = { mode: 'create', item: null, onSaved: null };

  /** 用当前已有分组刷新 datalist 建议 */
  const refreshGroupOptions = () => {
    clear(groupOptions);
    for (const group of store.state.groups) {
      groupOptions.append(el('option', { value: group.name }));
    }
  };

  const reset = () => {
    formError.textContent = '';
    urlInput.classList.remove('is-invalid');
    altUrlInput.classList.remove('is-invalid');
    titleInput.classList.remove('is-invalid');
    groupInput.classList.remove('is-invalid');
    iconDraft.action = 'keep';
    iconDraft.dataUrl = '';
    refreshGroupOptions();
    if (ctx.mode === 'edit' && ctx.item) {
      titleHeading.textContent = '编辑书签';
      sub.textContent = '修改后立刻生效';
      saveBtn.querySelector('.save-label').textContent = '保存';
      urlInput.value = ctx.item.url;
      altUrlInput.value = ctx.item.altUrl || '';
      titleInput.value = ctx.item.title;
      groupInput.value = ctx.item.group || '';
      descInput.value = ctx.item.description || '';
      tagInput.setTags(ctx.item.tags);
    } else {
      titleHeading.textContent = '添加书签';
      sub.textContent = '';
      saveBtn.querySelector('.save-label').textContent = '添加';
      urlInput.value = '';
      altUrlInput.value = '';
      titleInput.value = '';
      groupInput.value = '';
      descInput.value = '';
      tagInput.setTags([]);
    }
    lastHost = hostOf(urlInput.value);
    updatePreview();
  };

  const showError = (message) => {
    clear(formError);
    formError.append(icon('alert', { size: 13 }), el('span', { text: message }));
  };

  const setBusy = (busy) => {
    saveBtn.disabled = busy;
    cancelBtn.disabled = busy;
    saveBtn.querySelector('.save-label').textContent = busy
      ? '保存中…'
      : ctx.mode === 'edit' ? '保存' : '添加';
  };

  let submitting = false;
  const submit = async () => {
    if (submitting) return; // 防连点 / Ctrl+Enter 连发造成重复创建
    formError.textContent = '';
    const urlRes = normalizeUrlInput(urlInput.value);
    if (!urlRes.ok) {
      urlInput.classList.add('is-invalid');
      urlInput.focus();
      showError(urlRes.error);
      return;
    }
    urlInput.classList.remove('is-invalid');
    altUrlInput.classList.remove('is-invalid');

    let altUrl = '';
    const rawAlt = altUrlInput.value.trim();
    if (rawAlt) {
      const altRes = normalizeUrlInput(rawAlt);
      if (!altRes.ok) {
        altUrlInput.classList.add('is-invalid');
        altUrlInput.focus();
        showError(`备用网址：${altRes.error}`);
        return;
      }
      altUrl = altRes.url;
    }

    const title = titleInput.value.trim();
    if (title.length > 300) {
      titleInput.classList.add('is-invalid');
      showError('标题最多 300 个字符');
      return;
    }
    const group = String(store.normalizeGroupName(groupInput.value) || '');
    if (Array.from(group).length > (store.GROUP_MAX || 32)) {
      groupInput.classList.add('is-invalid');
      showError(`分组名最多 ${store.GROUP_MAX || 32} 个字符`);
      return;
    }
    const payload = {
      url: urlRes.url,
      altUrl,
      title,
      group,
      description: descInput.value.trim(),
      tags: tagInput.getTags(),
    };

    submitting = true;
    setBusy(true);
    try {
      const res = ctx.mode === 'edit' ? await api.update(ctx.item.id, payload) : await api.create(payload);
      let savedItem = res && res.item;
      if (savedItem && iconDraft.action === 'upload' && iconDraft.dataUrl) {
        const iconRes = await api.uploadIcon(savedItem.id, iconDraft.dataUrl);
        if (iconRes && iconRes.item) savedItem = iconRes.item;
      } else if (savedItem && iconDraft.action === 'delete' && ctx.mode === 'edit') {
        const iconRes = await api.deleteIcon(savedItem.id);
        if (iconRes && iconRes.item) savedItem = iconRes.item;
      }
      if (savedItem) store.upsertItem(savedItem);
      toast(ctx.mode === 'edit' ? '已保存修改' : '书签已添加', 'success');
      if (typeof ctx.onSaved === 'function') ctx.onSaved(savedItem);
      closeDialog(dialog);
    } catch (err) {
      if (err && err.status === 409) {
        urlInput.classList.add('is-invalid');
        urlInput.focus();
        showError('这个网址已经在书签里了');
      } else {
        showError(errorMessage(err));
      }
    } finally {
      submitting = false;
      saveBtn.disabled = false;
      cancelBtn.disabled = false;
      saveBtn.querySelector('.save-label').textContent = ctx.mode === 'edit' ? '保存' : '添加';
    }
  };

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submit();
  });
  dialog.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submit();
    }
  });
  closeBtn.addEventListener('click', () => closeDialog(dialog));
  cancelBtn.addEventListener('click', () => closeDialog(dialog));
  dialog.addEventListener('close', unlockScroll);
  dialog.addEventListener('cancel', () => {
    /* 原生 Esc 关闭 */
  });

  document.body.append(dialog);

  return { dialog, reset, ctx, urlInput, titleInput, tagInput, form };
}

function ensureEditor() {
  if (!editor) editor = buildEditor();
  return editor;
}

/**
 * 打开添加/编辑弹窗
 * @param {{item?: object|null, onSaved?: Function}} [opts]
 */
export function openEditor({ item = null, onSaved = null } = {}) {
  const ui = ensureEditor();
  ui.ctx.mode = item ? 'edit' : 'create';
  ui.ctx.item = item;
  ui.ctx.onSaved = onSaved;
  ui.reset();
  if (!ui.dialog.open) {
    ui.dialog.showModal();
    lockScroll();
  }
  // 新增时聚焦网址，编辑时聚焦标题（改标题更常见）。
  // 必须同步聚焦：异步 setTimeout 会在用户/测试快速输入时把焦点从目标输入框抢走，
  // 导致后面的字符被输进上一个聚焦的框（曾让 e2e 出现 ~20% 的偶发失败）。
  focusInput(item ? ui.titleInput : ui.urlInput);
  return ui.dialog;
}

/* =========================================================
   导入
   ========================================================= */
let importUi = null;

function buildImport() {
  const dialog = el('dialog', { class: 'dialog', id: 'import-dialog', 'aria-labelledby': 'import-title' });
  const closeBtn = el('button', { type: 'button', class: 'icon-btn', 'aria-label': '关闭' }, icon('x', { size: 16, stroke: 2.2 }));
  const head = el(
    'header',
    { class: 'dialog-head' },
    el('h2', { id: 'import-title', text: '导入书签' }),
    el('span', { class: 'sub', text: '支持浏览器导出的 HTML / JSON' }),
    closeBtn,
  );

  const fileInput = el('input', {
    type: 'file',
    accept: '.html,.htm,.json,text/html,application/json',
    'aria-label': '选择书签文件',
  });
  const drop = el(
    'div',
    { class: 'file-drop' },
    icon('file', { size: 22 }),
    el('strong', { text: '选择文件或拖进来' }),
    el('span', { text: 'Chrome / Edge / Firefox / Safari 导出的书签 HTML' }),
    fileInput,
  );

  const textarea = el('textarea', {
    class: 'textarea',
    id: 'import-data',
    rows: '5',
    spellcheck: 'false',
    placeholder: '也可以直接粘贴书签 HTML 或 JSON 内容…',
    'aria-label': '书签内容',
  });

  const seg = el('div', { class: 'seg', role: 'group', 'aria-label': '格式' });
  const formats = [
    ['auto', '自动识别'],
    ['html', 'HTML'],
    ['json', 'JSON'],
  ];
  const segButtons = new Map();
  for (const [value, label] of formats) {
    const btn = el('button', { type: 'button', text: label, 'data-format': value });
    btn.addEventListener('click', () => setFormat(value));
    segButtons.set(value, btn);
    seg.append(btn);
  }
  let format = 'auto';
  function setFormat(value) {
    format = value;
    for (const [key, btn] of segButtons) {
      btn.classList.toggle('is-on', key === value);
      btn.setAttribute('aria-pressed', String(key === value));
    }
  }
  setFormat('auto');

  const body = el(
    'div',
    { class: 'dialog-body' },
    drop,
    el('div', { class: 'field' }, el('label', { class: 'field-label', for: 'import-data' }, '或粘贴内容'), textarea),
    el('div', { class: 'field' }, el('label', { class: 'field-label' }, '格式'), seg),
    el('p', { class: 'hint', text: '导入时会自动跳过重复网址和 javascript: 之类的伪链接；单次最多 5000 条。' }),
  );

  const formError = el('span', { class: 'form-error', role: 'alert' });
  const cancelBtn = el('button', { type: 'button', class: 'btn btn-ghost' }, '取消');
  const submitBtn = el('button', { type: 'submit', class: 'btn btn-primary' }, '开始导入');
  const foot = el('footer', { class: 'dialog-foot' }, formError, el('span', { class: 'spacer' }), cancelBtn, submitBtn);
  const form = el('form', { class: 'dialog-form', novalidate: '' }, head, body, foot);
  dialog.append(form);

  const fileLabel = (file) => {
    if (!file) return;
    const name = file.name || '';
    const strong = drop.querySelector('strong');
    strong.textContent = name;
    // 根据扩展名推荐格式
    if (/\.json$/i.test(name)) setFormat('json');
    else if (/\.html?$/i.test(name)) setFormat('html');
  };

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    fileLabel(file);
    try {
      const text = await file.text();
      textarea.value = text;
      showError('');
    } catch {
      showError('读取文件失败，请重试或直接粘贴内容');
    }
  });

  for (const evt of ['dragenter', 'dragover']) {
    drop.addEventListener(evt, (e) => {
      e.preventDefault();
      drop.classList.add('is-over');
    });
  }
  for (const evt of ['dragleave', 'drop']) {
    drop.addEventListener(evt, (e) => {
      e.preventDefault();
      drop.classList.remove('is-over');
    });
  }
  drop.addEventListener('drop', async (e) => {
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!file) return;
    fileLabel(file);
    try {
      textarea.value = await file.text();
    } catch {
      showError('读取文件失败，请重试或直接粘贴内容');
    }
  });

  function showError(message) {
    clear(formError);
    if (message) formError.append(icon('alert', { size: 13 }), el('span', { text: message }));
  }

  const detectFormat = (data) => {
    if (format !== 'auto') return format;
    const head = data.trimStart().slice(0, 1);
    if (head === '{' || head === '[') return 'json';
    return 'html';
  };

  let importing = false;
  const submit = async () => {
    if (importing) return;
    showError('');
    const data = textarea.value;
    if (!data.trim()) {
      showError('请先选择文件或粘贴书签内容');
      textarea.focus();
      return;
    }
    importing = true;
    submitBtn.disabled = true;
    submitBtn.textContent = '导入中…';
    try {
      const res = await api.importData(detectFormat(data), data);
      const imported = Number(res && res.imported) || 0;
      const skipped = Number(res && res.skipped) || 0;
      await store.reload();
      toast(
        skipped > 0 ? `导入 ${imported} 条，跳过 ${skipped} 条` : `成功导入 ${imported} 条书签`,
        imported > 0 ? 'success' : 'info',
        3200,
      );
      closeDialog(dialog);
    } catch (err) {
      showError(errorMessage(err));
    } finally {
      importing = false;
      submitBtn.disabled = false;
      submitBtn.textContent = '开始导入';
    }
  };

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submit();
  });
  closeBtn.addEventListener('click', () => closeDialog(dialog));
  cancelBtn.addEventListener('click', () => closeDialog(dialog));
  dialog.addEventListener('close', unlockScroll);

  document.body.append(dialog);
  return { dialog, textarea, fileInput, setFormat, drop, showError };
}

export function openImport() {
  if (!importUi) importUi = buildImport();
  importUi.textarea.value = '';
  importUi.fileInput.value = '';
  importUi.setFormat('auto');
  importUi.showError('');
  const strong = importUi.drop.querySelector('strong');
  if (strong) strong.textContent = '选择文件或拖进来';
  if (!importUi.dialog.open) {
    importUi.dialog.showModal();
    lockScroll();
  }
  focusInput(importUi.textarea);
  return importUi.dialog;
}

/* =========================================================
   通用确认弹窗（删除等）
   ========================================================= */
let confirmUi = null;

function buildConfirm() {
  const dialog = el('dialog', { class: 'dialog is-narrow', id: 'confirm-dialog', 'aria-labelledby': 'confirm-title' });
  const titleNode = el('h2', { id: 'confirm-title', text: '确认操作' });
  const head = el('header', { class: 'dialog-head' }, titleNode);
  const body = el('div', { class: 'dialog-body' });
  const cancelBtn = el('button', { type: 'button', class: 'btn btn-ghost' }, '取消');
  const okBtn = el('button', { type: 'button', class: 'btn btn-danger' }, '删除');
  const foot = el('footer', { class: 'dialog-foot' }, el('span', { class: 'spacer' }), cancelBtn, okBtn);
  const form = el('form', { class: 'dialog-form' }, head, body, foot);
  dialog.append(form);
  document.body.append(dialog);

  let resolver = null;
  const finish = (value) => {
    if (!resolver) return;
    const resolve = resolver;
    resolver = null;
    resolve(value);
    closeDialog(dialog);
  };

  cancelBtn.addEventListener('click', () => finish(false));
  okBtn.addEventListener('click', () => finish(true));
  dialog.addEventListener('close', () => {
    unlockScroll();
    if (resolver) {
      const resolve = resolver;
      resolver = null;
      resolve(false);
    }
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    finish(true);
  });

  return {
    dialog,
    titleNode,
    body,
    okBtn,
    cancelBtn,
    open({ title, message, target, confirmText = '确定', danger = true }) {
      titleNode.textContent = title || '确认操作';
      clear(body);
      if (message) body.append(el('p', { class: 'confirm-text', text: message }));
      if (target) {
        body.append(
          el(
            'div',
            { class: 'confirm-target' },
            faviconFor(target),
            el(
              'div',
              { style: { minWidth: '0' } },
              el('div', { class: 'title', text: target.title || hostOf(target.url) }),
              el('div', { class: 'host', text: hostOf(target.url) }),
            ),
          ),
        );
      }
      okBtn.textContent = confirmText;
      okBtn.className = danger ? 'btn btn-danger' : 'btn btn-primary';
      if (!dialog.open) {
        dialog.showModal();
        lockScroll();
      }
      cancelBtn.focus();
      return new Promise((resolve) => {
        resolver = resolve;
      });
    },
  };
}

/**
 * 通用二次确认（默认按钮叫「删除」，danger 样式）
 * @param {{title?:string, message?:string, target?:object|null, confirmText?:string, danger?:boolean}} options
 * @returns {Promise<boolean>}
 */
export async function askConfirm({ title, message, target = null, confirmText = '确定', danger = true } = {}) {
  if (!confirmUi) confirmUi = buildConfirm();
  return confirmUi.open({ title, message, target, confirmText, danger });
}

/** 删除书签：二次确认 → 调接口 → 本地移除 */
export async function confirmDelete(item) {
  if (!confirmUi) confirmUi = buildConfirm();
  const ok = await confirmUi.open({
    title: '删除这个书签？',
    message: '删除后无法恢复。如果只是不想看到它，可以取消收藏或换个标签。',
    target: item,
    confirmText: '删除',
  });
  if (!ok) return false;
  // 乐观更新：先从列表里拿掉，失败再回滚（v1.2 §18.2）
  const snapshot = item;
  store.removeItem(item.id);
  try {
    await api.remove(item.id);
    toast('已删除书签', 'success');
    return true;
  } catch (err) {
    store.upsertItem(snapshot);
    toast(errorMessage(err), 'error');
    return false;
  }
}

/* =========================================================
   4. 修改密码弹窗（v1.5）
   ========================================================= */
let passwordUi = null;

function buildChangePassword() {
  const dialog = el('dialog', {
    class: 'dialog dialog-sm',
    id: 'password-dialog',
    'aria-labelledby': 'password-dialog-title',
  });

  const closeBtn = el('button', { type: 'button', class: 'icon-btn', 'aria-label': '关闭' }, icon('x', { size: 16, stroke: 2.2 }));
  const head = el(
    'header',
    { class: 'dialog-head' },
    el('h2', { id: 'password-dialog-title', text: '修改密码' }),
    el('span', { class: 'sub', text: '修改后其他设备会自动退出登录' }),
    closeBtn,
  );

  const curInput = el('input', {
    class: 'input',
    id: 'field-cur-pass',
    type: 'password',
    autocomplete: 'current-password',
    placeholder: '输入当前密码',
    'aria-label': '当前密码',
  });
  const nextInput = el('input', {
    class: 'input',
    id: 'field-next-pass',
    type: 'password',
    autocomplete: 'new-password',
    placeholder: '至少 8 个字符',
    'aria-label': '新密码',
  });
  const confirmInput = el('input', {
    class: 'input',
    id: 'field-confirm-pass',
    type: 'password',
    autocomplete: 'new-password',
    placeholder: '再次输入新密码',
    'aria-label': '确认新密码',
  });

  const body = el(
    'div',
    { class: 'dialog-body' },
    el('div', { class: 'field' }, el('label', { class: 'field-label', for: 'field-cur-pass', text: '当前密码' }), curInput),
    el('div', { class: 'field' }, el('label', { class: 'field-label', for: 'field-next-pass', text: '新密码' }), nextInput),
    el('div', { class: 'field' }, el('label', { class: 'field-label', for: 'field-confirm-pass', text: '确认新密码' }), confirmInput),
  );

  const formError = el('span', { class: 'form-error', role: 'alert' });
  const cancelBtn = el('button', { type: 'button', class: 'btn btn-ghost' }, '取消');
  const saveBtn = el('button', { type: 'submit', class: 'btn btn-primary' }, '确认修改');
  const foot = el('footer', { class: 'dialog-foot' }, formError, el('span', { class: 'spacer' }), cancelBtn, saveBtn);

  const form = el('form', { class: 'dialog-form', novalidate: '' }, head, body, foot);
  dialog.append(form);

  const close = () => closeDialog(dialog);
  closeBtn.addEventListener('click', close);
  cancelBtn.addEventListener('click', close);
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) close();
  });

  let saving = false;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (saving) return;
    formError.textContent = '';
    const cur = curInput.value;
    const next = nextInput.value;
    const confirm = confirmInput.value;
    if (!cur) {
      formError.textContent = '请输入当前密码';
      curInput.focus();
      return;
    }
    if (next.length < 8) {
      formError.textContent = '新密码至少 8 个字符';
      nextInput.focus();
      return;
    }
    if (next !== confirm) {
      formError.textContent = '两次输入的新密码不一致';
      confirmInput.focus();
      return;
    }
    saving = true;
    saveBtn.disabled = true;
    try {
      await api.changePassword(cur, next);
      close();
      toast('密码已修改，其他设备已退出登录', 'success');
    } catch (err) {
      formError.textContent = errorMessage(err);
    } finally {
      saving = false;
      saveBtn.disabled = false;
    }
  });

  document.body.append(dialog);
  return {
    open() {
      formError.textContent = '';
      curInput.value = '';
      nextInput.value = '';
      confirmInput.value = '';
      lockScroll();
      dialog.showModal();
      focusInput(curInput);
    },
  };
}

export function openChangePassword() {
  if (!passwordUi) passwordUi = buildChangePassword();
  passwordUi.open();
}

/* =========================================================
   5. 批量移到分组 / 批量加标签弹窗（v1.5）
   ========================================================= */
let batchGroupUi = null;

function buildBatchGroup() {
  const dialog = el('dialog', {
    class: 'dialog dialog-sm',
    id: 'batch-group-dialog',
    'aria-labelledby': 'batch-group-title',
  });

  const titleEl = el('h2', { id: 'batch-group-title', text: '批量移到分组' });
  const closeBtn = el('button', { type: 'button', class: 'icon-btn', 'aria-label': '关闭' }, icon('x', { size: 16, stroke: 2.2 }));
  const head = el('header', { class: 'dialog-head' }, titleEl, closeBtn);

  const input = el('input', {
    class: 'input',
    id: 'field-batch-group',
    type: 'text',
    maxlength: String(store.GROUP_MAX || 32),
    autocomplete: 'off',
    placeholder: '输入已有或新分组名（留空 = 设为未分组）',
    list: 'batch-group-options',
    'aria-label': '目标分组',
  });
  const options = el('datalist', { id: 'batch-group-options' });

  const body = el(
    'div',
    { class: 'dialog-body' },
    el(
      'div',
      { class: 'field' },
      el('label', { class: 'field-label', for: 'field-batch-group', text: '目标分组' }),
      input,
      options,
      el('p', { class: 'hint', text: '可直接选择已有分组，或输入新分组名；留空则移出分组。' }),
    ),
  );

  const cancelBtn = el('button', { type: 'button', class: 'btn btn-ghost' }, '取消');
  const okBtn = el('button', { type: 'submit', class: 'btn btn-primary' }, '确定移动');
  const foot = el('footer', { class: 'dialog-foot' }, el('span', { class: 'spacer' }), cancelBtn, okBtn);
  const form = el('form', { class: 'dialog-form', novalidate: '' }, head, body, foot);
  dialog.append(form);

  let resolver = null;
  const finish = (val) => {
    closeDialog(dialog);
    const fn = resolver;
    resolver = null;
    if (fn) fn(val);
  };

  closeBtn.addEventListener('click', () => finish(null));
  cancelBtn.addEventListener('click', () => finish(null));
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    finish(null);
  });
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) finish(null);
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    finish(store.normalizeGroupName(input.value));
  });

  document.body.append(dialog);
  return {
    open(count) {
      titleEl.textContent = `将 ${count} 条书签移到分组`;
      input.value = '';
      clear(options);
      for (const g of store.state.groups) options.append(el('option', { value: g.name }));
      lockScroll();
      dialog.showModal();
      focusInput(input);
      return new Promise((resolve) => {
        resolver = resolve;
      });
    },
  };
}

export function openBatchGroupDialog(count) {
  if (!batchGroupUi) batchGroupUi = buildBatchGroup();
  return batchGroupUi.open(count);
}

let batchTagsUi = null;

function buildBatchTags() {
  const dialog = el('dialog', {
    class: 'dialog dialog-sm',
    id: 'batch-tags-dialog',
    'aria-labelledby': 'batch-tags-title',
  });

  const titleEl = el('h2', { id: 'batch-tags-title', text: '批量添加标签' });
  const closeBtn = el('button', { type: 'button', class: 'icon-btn', 'aria-label': '关闭' }, icon('x', { size: 16, stroke: 2.2 }));
  const head = el('header', { class: 'dialog-head' }, titleEl, closeBtn);

  const tagInput = createTagInput();
  const body = el(
    'div',
    { class: 'dialog-body' },
    el(
      'div',
      { class: 'field' },
      el('label', { class: 'field-label', text: '要追加的标签' }),
      tagInput.wrap,
      el('p', { class: 'hint', text: '按回车或逗号确认标签；已有相同标签会自动去重，不会覆盖原有标签。' }),
    ),
  );

  const formError = el('span', { class: 'form-error', role: 'alert' });
  const cancelBtn = el('button', { type: 'button', class: 'btn btn-ghost' }, '取消');
  const okBtn = el('button', { type: 'submit', class: 'btn btn-primary' }, '确定添加');
  const foot = el('footer', { class: 'dialog-foot' }, formError, el('span', { class: 'spacer' }), cancelBtn, okBtn);
  const form = el('form', { class: 'dialog-form', novalidate: '' }, head, body, foot);
  dialog.append(form);

  let resolver = null;
  const finish = (val) => {
    closeDialog(dialog);
    const fn = resolver;
    resolver = null;
    if (fn) fn(val);
  };

  closeBtn.addEventListener('click', () => finish(null));
  cancelBtn.addEventListener('click', () => finish(null));
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    finish(null);
  });
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) finish(null);
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    tagInput.flush();
    const tags = tagInput.getTags();
    if (!tags.length) {
      formError.textContent = '请至少输入一个标签';
      tagInput.input.focus();
      return;
    }
    finish(tags);
  });

  document.body.append(dialog);
  return {
    open(count) {
      titleEl.textContent = `为 ${count} 条书签添加标签`;
      formError.textContent = '';
      tagInput.setTags([]);
      lockScroll();
      dialog.showModal();
      focusInput(tagInput.input);
      return new Promise((resolve) => {
        resolver = resolve;
      });
    },
  };
}

export function openBatchTagsDialog(count) {
  if (!batchTagsUi) batchTagsUi = buildBatchTags();
  return batchTagsUi.open(count);
}
