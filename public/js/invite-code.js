/**
 * invite-code.js — 邀请码的纯函数（格式化 / 完整性判断 / 错误文案）
 *
 * 契约：SPEC v1.1 §12 —— 8 位、4 位 + "-" + 4 位、大写，
 * 字符集 `ABCDEFGHJKMNPQRSTUVWXYZ23456789`（32 个，去掉易混的 0 O 1 I L）。
 * 服务端接受大小写、允许省略横杠；存储与展示统一为「大写 + 横杠」。
 *
 * 本文件不碰 DOM，方便直接单测。
 */

export const INVITE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const INVITE_LENGTH = 8;

/** 只留字母数字并转大写（顺带去掉横杠/空格/全角符号），最多 8 位 */
export function inviteCodeChars(raw) {
  return String(raw ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, INVITE_LENGTH);
}

/** 规范展示/提交格式：ABCD-EFGH（不足 5 位不加横杠） */
export function formatInviteCode(raw) {
  const chars = inviteCodeChars(raw);
  if (chars.length > 4) return `${chars.slice(0, 4)}-${chars.slice(4)}`;
  return chars;
}

/**
 * 输入框边打边格式化。
 * 刚敲完 4 位再敲横杠（或空格）时保留尾部横杠，光标不会「跳回去」。
 */
export function formatInviteCodeWhileTyping(raw) {
  const text = String(raw ?? '');
  const chars = inviteCodeChars(text);
  if (chars.length === 4 && /[-\s]$/.test(text)) return `${chars}-`;
  return formatInviteCode(chars);
}

/** 是否已经输满 8 位（字符集是否正确交给提示函数判断） */
export function isInviteCodeComplete(raw) {
  return inviteCodeChars(raw).length === INVITE_LENGTH;
}

/** 是否含字符集之外的字符（例如用户把 0 看成 O 打进来） */
export function inviteCodeHasAmbiguousChars(raw) {
  return [...inviteCodeChars(raw)].some((ch) => !INVITE_ALPHABET.includes(ch));
}

/** 提交给后端的值：ABCD-EFGH */
export function inviteCodeForSubmit(raw) {
  const chars = inviteCodeChars(raw);
  return chars.length === INVITE_LENGTH ? `${chars.slice(0, 4)}-${chars.slice(4)}` : chars;
}

/** 注册接口错误码 → 中文文案（界面上不出现原始 code） */
const REGISTER_ERROR_TEXT = {
  invite_required: '请填写邀请码',
  invite_invalid: '邀请码无效或已被使用，请向站长确认',
  register_closed: '本站已关闭注册',
  user_exists: '这个用户名已经被注册了，换一个吧',
  name_taken: '这个用户名已经被注册了，换一个吧',
  invalid_name: '用户名要 3–32 个字符，只能用字母、数字、下划线或中文',
  invalid_pass: '密码至少 8 个字符，安全一点',
  rate_limited: '操作太频繁，请等一分钟再试',
};

/** 错误码映射到中文；没有映射返回 ''（调用方可以再兜底） */
export function registerErrorText(code) {
  return REGISTER_ERROR_TEXT[String(code || '')] || '';
}

/** 是否属于「邀请码」类错误（决定把提示挂到邀请码输入框上） */
export function isInviteErrorCode(code) {
  return code === 'invite_required' || code === 'invite_invalid';
}

/** 注册模式合法值收敛，非法/缺失一律回退 invite（安全侧默认） */
export function normalizeRegisterMode(value) {
  return value === 'open' || value === 'closed' ? value : 'invite';
}
