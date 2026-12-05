/**
 * login.js — 登录 / 注册页（v1.1 支持邀请码注册）
 *
 * 注册模式来自 `GET /api/auth/config`（公开接口，SPEC v1.1 §12）：
 *   invite  → 注册表单多一个必填「邀请码」（默认值；拿不到 config 也按这个处理）
 *   open    → 不显示邀请码
 *   closed  → 隐藏注册入口，显示「本站已关闭注册」，登录照常可用
 */

import { api, errorMessage } from './js/api.js';
import { el, clear, focusInput } from './js/dom.js';
import { icon } from './js/icons.js';
import { initTheme } from './js/theme.js';
import { toast } from './js/toast.js';
import {
  formatInviteCodeWhileTyping,
  inviteCodeForSubmit,
  inviteCodeHasAmbiguousChars,
  isInviteCodeComplete,
  isInviteErrorCode,
  normalizeRegisterMode,
  registerErrorText,
} from './js/invite-code.js';

initTheme();

/**
 * v1.2 Service Worker：**load 之后再动态加载并注册**。
 * 静态 import 会让 sw-client.js 进入首屏模块图（HTTP/1.1 下多占一个连接、多一轮 RTT），
 * 而 install 又要预缓存 17 个文件，首访因此变慢；放到 load 之后完全不影响首屏。
 */
function setupServiceWorker() {
  const start = () => {
    import('./js/sw-client.js')
      .then((mod) => mod.registerServiceWorker())
      .catch(() => {});
  };
  if (document.readyState === 'complete') start();
  else window.addEventListener('load', start, { once: true });
}

setupServiceWorker();

const $ = (id) => document.getElementById(id);
const NAME_RE = /^[A-Za-z0-9_\p{Script=Han}]{3,32}$/u;

const form = $('auth-form');
const nameInput = $('name');
const passInput = $('pass');
const pwToggle = $('pw-toggle');
const submitBtn = $('submit');
const errorBox = $('auth-error');
const titleEl = $('auth-title');
const descEl = $('auth-desc');
const inviteField = $('invite-field');
const inviteInput = $('invite');
const inviteHint = $('invite-hint');
const footHint = $('foot-hint');
const passHint = $('pass-hint');
const tabsWrap = document.querySelector('.auth-tabs');
const tabs = [...document.querySelectorAll('.auth-tab')];
const regTab = tabs.find((tab) => tab.dataset.mode === 'register') || null;

/** 注册模式：先按安全默认 invite 渲染，拿到 config 再纠正 */
let registerMode = 'invite';
let mode = 'login';
let busy = false;

/* 关闭注册时，注册 tab 的位置换成一句说明 */
const closedNote = el('span', {
  class: 'auth-tab is-closed',
  id: 'register-closed',
  role: 'note',
  text: '本站已关闭注册',
  hidden: true,
});
if (tabsWrap) tabsWrap.append(closedNote);

/* ---------- 回跳地址：只允许站内路径 ---------- */
function safeNext() {
  const raw = new URLSearchParams(location.search).get('next') || '/';
  if (raw.startsWith('/') && !raw.startsWith('//')) return raw;
  return '/';
}

/* ---------- 错误展示 ---------- */
const FIELDS = () => [nameInput, passInput, inviteInput].filter(Boolean);

function showError(message, field) {
  clear(errorBox);
  if (message) {
    errorBox.append(icon('alert', { size: 14 }), el('span', { text: message }));
  }
  for (const input of FIELDS()) input.classList.remove('is-invalid');
  if (field) {
    field.classList.add('is-invalid');
    field.focus();
  }
  if (message && form) {
    form.animate?.(
      [
        { transform: 'translateX(0)' },
        { transform: 'translateX(-4px)' },
        { transform: 'translateX(4px)' },
        { transform: 'translateX(0)' },
      ],
      { duration: 180, easing: 'ease-out' },
    );
  }
}

function clearError() {
  clear(errorBox);
  for (const input of FIELDS()) input.classList.remove('is-invalid');
}

/* ---------- 文案与可见性 ---------- */
function updateChrome() {
  const isRegister = mode === 'register';
  const isClosed = registerMode === 'closed';
  const withInvite = isRegister && registerMode === 'invite';

  titleEl.textContent = isRegister ? '创建你的账号' : '欢迎回来';
  descEl.textContent = isClosed
    ? '本站已关闭注册，请直接用已有账号登录'
    : isRegister
      ? '注册后即可导入、添加并管理自己的书签'
      : '登录后继续使用你的书签';
  submitBtn.textContent = isRegister ? '注册并进入' : '登录';
  if (footHint) {
    footHint.textContent = isClosed
      ? '注册已关闭，如需账号请联系站长。'
      : isRegister
        ? '已经有账号了？切到登录。'
        : '第一次来？先注册一个账号。';
  }
  if (passHint) passHint.hidden = !isRegister;
  passInput.setAttribute('autocomplete', isRegister ? 'new-password' : 'current-password');
  passInput.placeholder = isRegister ? '至少 8 个字符' : '输入密码';

  if (inviteField) inviteField.hidden = !withInvite;
  if (inviteHint) {
    inviteHint.textContent = withInvite ? '向站长索取邀请码，注册时填一次就行。' : '';
  }

  if (regTab) regTab.hidden = isClosed;
  if (closedNote) closedNote.hidden = !isClosed;
}

/* ---------- 模式切换 ---------- */
function setMode(next, { focus = true } = {}) {
  const wanted = next === 'register' ? 'register' : 'login';
  if (wanted === 'register' && registerMode === 'closed') return; // 关闭注册时不进入注册态
  mode = wanted;

  for (const tab of tabs) {
    const on = tab.dataset.mode === mode;
    tab.classList.toggle('is-on', on);
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
  }

  updateChrome();
  clearError();
  if (focus) focusInput(nameInput);
}

/** 应用后端下发的注册模式；非法值/异常一律回退 invite */
function applyRegisterMode(next) {
  const resolved = normalizeRegisterMode(next);
  registerMode = resolved;
  if (resolved === 'closed' && mode === 'register') {
    mode = 'login';
    for (const tab of tabs) {
      const on = tab.dataset.mode === mode;
      tab.classList.toggle('is-on', on);
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
    }
  }
  updateChrome();
}

/** 拉取注册模式；失败不阻塞表单，按 invite 处理（安全侧默认） */
async function loadRegisterConfig() {
  let modeValue = 'invite';
  try {
    const res = await api.authConfig();
    modeValue = normalizeRegisterMode(res && res.registerMode);
  } catch {
    modeValue = 'invite';
  }
  applyRegisterMode(modeValue);
}

/* ---------- 密码可见性 ---------- */
function renderPwToggle() {
  const visible = passInput.type === 'text';
  clear(pwToggle);
  pwToggle.append(icon(visible ? 'eye-off' : 'eye', { size: 16 }));
  pwToggle.setAttribute('aria-label', visible ? '隐藏密码' : '显示密码');
  pwToggle.setAttribute('title', visible ? '隐藏密码' : '显示密码');
  pwToggle.setAttribute('aria-pressed', String(visible));
}

/* ---------- 错误码 → 中文字段提示 ---------- */
function mapError(err) {
  if (!err) return { message: '出了点问题，请重试' };
  if (err.status === 401) return { message: '用户名或密码不对，检查一下大小写再试' };
  if (err.status === 429) {
    return { message: registerErrorText('rate_limited') || '尝试次数太多了，请等一分钟再试' };
  }

  const byCode = registerErrorText(err.code);
  if (byCode) {
    if (isInviteErrorCode(err.code)) return { message: byCode, field: inviteInput, code: err.code };
    if (err.code === 'user_exists' || err.code === 'name_taken') {
      return { message: byCode, field: nameInput, code: err.code };
    }
    if (err.code === 'invalid_name') return { message: byCode, field: nameInput, code: err.code };
    if (err.code === 'invalid_pass') return { message: byCode, field: passInput, code: err.code };
    return { message: byCode, code: err.code };
  }

  if (err.status === 409) {
    return { message: '这个用户名已经被注册了，换一个吧', field: nameInput };
  }
  if (err.status === 400) return { message: err.message || '填写的信息不符合要求' };
  return { message: errorMessage(err) };
}

/* ---------- 提交 ---------- */
async function onSubmit(e) {
  e.preventDefault();
  if (busy) return;
  clearError();

  const name = nameInput.value.trim();
  const pass = passInput.value;
  const isRegister = mode === 'register';

  if (!name) return showError('先填个用户名吧', nameInput);
  if (isRegister && !NAME_RE.test(name)) {
    return showError('用户名要 3–32 个字符，只能用字母、数字、下划线或中文', nameInput);
  }
  if (!pass) return showError('密码还没填', passInput);
  if (isRegister && pass.length < 8) return showError('密码至少 8 个字符，安全一点', passInput);

  // invite 模式：邀请码必填（前端先做一次友好校验，最终以后端为准）
  let code = '';
  if (isRegister && registerMode === 'invite') {
    code = inviteCodeForSubmit(inviteInput.value);
    if (!isInviteCodeComplete(code)) {
      return showError('请填写 8 位邀请码，例如 AB3D-7K9P', inviteInput);
    }
    if (inviteCodeHasAmbiguousChars(code)) {
      return showError('邀请码里不会出现 0、O、1、I、L，请核对一下', inviteInput);
    }
  }

  busy = true;
  submitBtn.disabled = true;
  const label = submitBtn.textContent;
  submitBtn.textContent = isRegister ? '注册中…' : '登录中…';

  try {
    if (isRegister) await api.register(name, pass, code);
    else await api.login(name, pass);
    toast(isRegister ? '注册成功，正在进入…' : '登录成功', 'success', 1200);
    location.replace(safeNext());
  } catch (err) {
    const mapped = mapError(err);
    // 后端说注册已关闭：立刻把界面切成 closed，避免用户反复试
    if (mapped.code === 'register_closed') {
      applyRegisterMode('closed');
      showError(mapped.message);
    } else {
      showError(mapped.message, mapped.field);
      if (mapped.code === 'invite_invalid' && inviteInput) inviteInput.select?.();
      else passInput.select?.();
    }
  } finally {
    busy = false;
    submitBtn.disabled = false;
    submitBtn.textContent = label;
  }
}

/* ---------- 绑定 ---------- */
tabs.forEach((tab) => {
  tab.addEventListener('click', () => setMode(tab.dataset.mode));
});

pwToggle.addEventListener('click', () => {
  passInput.type = passInput.type === 'password' ? 'text' : 'password';
  renderPwToggle();
  passInput.focus();
});

// 邀请码输入：自动大写、去掉横杠/空格、补横杠；粘贴「ab3d 7k9p」也能直接变成 AB3D-7K9P
if (inviteInput) {
  inviteInput.addEventListener('input', () => {
    const formatted = formatInviteCodeWhileTyping(inviteInput.value);
    if (inviteInput.value !== formatted) {
      inviteInput.value = formatted;
      try {
        inviteInput.setSelectionRange(formatted.length, formatted.length);
      } catch {
        /* 某些输入法下不支持，忽略 */
      }
    }
    inviteInput.classList.remove('is-invalid');
    if (errorBox.textContent) clearError();
  });
  inviteInput.addEventListener('blur', () => {
    // 失焦时把残留的尾部横杠去掉，保持整洁
    const formatted = formatInviteCodeWhileTyping(inviteInput.value).replace(/-$/, '');
    if (inviteInput.value !== formatted) inviteInput.value = formatted;
  });
}

form.addEventListener('submit', onSubmit);

for (const input of FIELDS()) {
  input.addEventListener('input', () => {
    input.classList.remove('is-invalid');
    if (errorBox.textContent) clearError();
  });
}

// 已经登录过就直接进站
(async () => {
  try {
    const res = await api.me();
    if (res && res.user) location.replace(safeNext());
  } catch {
    /* 未登录是常态，忽略 */
  }
})();

// 1) 先按安全默认（invite）渲染，保证表单立刻可用
// 2) 再拉配置纠正（open/closed）
const wanted = new URLSearchParams(location.search).get('mode');
setMode(wanted === 'register' ? 'register' : 'login', { focus: false });
renderPwToggle();
focusInput(nameInput);
loadRegisterConfig();
