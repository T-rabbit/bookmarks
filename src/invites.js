// src/invites.js — 邀请码生成与规范化（server.js 与 tools/ 共用）
import crypto from 'node:crypto';

/** 31 个不易混淆字符：A–Z 去掉 I/L/O 剩 23 个 + 数字 2–9 共 8 个 */
export const INVITE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const INVITE_RAW_LENGTH = 8;
export const INVITE_CODE_RE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/;

/** 生成 8 位随机码（crypto.randomInt 无模偏差），返回展示形式 XXXX-XXXX */
export function generateInviteCode() {
  let raw = '';
  for (let index = 0; index < INVITE_RAW_LENGTH; index += 1) {
    raw += INVITE_ALPHABET[crypto.randomInt(INVITE_ALPHABET.length)];
  }
  return formatInviteCode(raw);
}

/** 原始 8 位串 → 展示形式 XXXX-XXXX */
export function formatInviteCode(raw) {
  const value = String(raw ?? '').replace(/[\s-]+/g, '').toUpperCase();
  return `${value.slice(0, 4)}-${value.slice(4, 8)}`;
}

/**
 * 规范化用户输入的邀请码：忽略大小写、空格与横杠，校验长度/字符集。
 * 合法返回 XXXX-XXXX，非法返回 null（调用方统一按 invite_invalid 处理）。
 */
export function normalizeInviteCode(input) {
  if (typeof input !== 'string') return null;
  const raw = input.replace(/[\s-]+/g, '').toUpperCase();
  if (raw.length !== INVITE_RAW_LENGTH) return null;
  for (const char of raw) {
    if (!INVITE_ALPHABET.includes(char)) return null;
  }
  return formatInviteCode(raw);
}

/** 是否规范展示形式的邀请码 */
export function isInviteCode(value) {
  return typeof value === 'string' && INVITE_CODE_RE.test(value);
}
