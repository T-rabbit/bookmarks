// src/auth.js — 密码散列、会话 Cookie、登录失败限速（全部 node:crypto 内置实现）
import crypto from 'node:crypto';
import { HttpError } from './http.js';

export const SESSION_COOKIE = 'bm_session';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 天

const SALT_BYTES = 16;
const KEY_LENGTH = 64;
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 200;

/** scrypt 散列，格式 "<saltHex>:<hashHex>" */
export function hashPassword(pass) {
  const salt = crypto.randomBytes(SALT_BYTES);
  const hash = crypto.scryptSync(pass, salt, KEY_LENGTH);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

/** 常量时间比较；任何格式异常都按“验证失败”处理，不抛错 */
export function verifyPassword(pass, stored) {
  if (typeof pass !== 'string' || typeof stored !== 'string') return false;
  const [saltHex, hashHex] = stored.split(':');
  if (!saltHex || !hashHex) return false;
  let expected;
  try {
    expected = Buffer.from(hashHex, 'hex');
  } catch {
    return false;
  }
  if (expected.length !== KEY_LENGTH) return false;
  let actual;
  try {
    actual = crypto.scryptSync(pass, Buffer.from(saltHex, 'hex'), KEY_LENGTH);
  } catch {
    return false;
  }
  return crypto.timingSafeEqual(actual, expected);
}

/** 用户名：3–32 字符，中文/字母/数字/下划线 */
export function validateName(input) {
  if (typeof input !== 'string') throw new HttpError(400, 'invalid_name', '用户名不合法');
  const name = input.trim();
  const length = Array.from(name).length;
  if (length < 3 || length > 32 || !/^[\p{Script=Han}A-Za-z0-9_]+$/u.test(name)) {
    throw new HttpError(400, 'invalid_name', '用户名需 3–32 个字符，只能包含中文、字母、数字或下划线');
  }
  return name;
}

/** 密码：≥ 8 字符（上限 200，避免超长输入拖慢 scrypt） */
export function validatePassword(input) {
  if (typeof input !== 'string') throw new HttpError(400, 'invalid_password', '密码不合法');
  if (input.length < PASSWORD_MIN_LENGTH) {
    throw new HttpError(400, 'invalid_password', `密码至少 ${PASSWORD_MIN_LENGTH} 个字符`);
  }
  if (input.length > PASSWORD_MAX_LENGTH) {
    throw new HttpError(400, 'invalid_password', `密码最长 ${PASSWORD_MAX_LENGTH} 个字符`);
  }
  return input;
}

/** 解析 Cookie 头 */
export function parseCookies(header) {
  const cookies = Object.create(null);
  if (typeof header !== 'string' || !header) return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    if (!key) continue;
    let value = part.slice(index + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      cookies[key] = decodeURIComponent(value);
    } catch {
      cookies[key] = value;
    }
  }
  return cookies;
}

/** 是否 HTTPS（直连 TLS 或反向代理 X-Forwarded-Proto） */
export function isSecureRequest(req) {
  if (req.socket && req.socket.encrypted) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

/** 生成会话 Cookie（HttpOnly/SameSite=Lax/30 天，HTTPS 时加 Secure） */
export function sessionCookie(req, token) {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  return parts.join('; ');
}

/** 清除会话 Cookie */
export function clearSessionCookie(req) {
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isSecureRequest(req)) parts.push('Secure');
  return parts.join('; ');
}

/**
 * 登录失败限速（内存计数，单进程足够）。
 * 同一 IP 在 windowMs 内失败 max 次后，后续尝试直接 429；成功登录会清零。
 */
export function createLoginLimiter({ max = 10, windowMs = 60 * 1000 } = {}) {
  const buckets = new Map();

  function prune(now) {
    for (const [ip, bucket] of buckets) {
      if (bucket.resetAt <= now) buckets.delete(ip);
    }
  }

  return {
    isBlocked(ip, now = Date.now()) {
      const bucket = buckets.get(ip);
      if (!bucket) return false;
      if (now >= bucket.resetAt) {
        buckets.delete(ip);
        return false;
      }
      return bucket.count >= max;
    },
    recordFailure(ip, now = Date.now()) {
      let bucket = buckets.get(ip);
      if (!bucket || now >= bucket.resetAt) {
        bucket = { count: 0, resetAt: now + windowMs };
        buckets.set(ip, bucket);
      }
      bucket.count += 1;
      if (buckets.size > 5000) prune(now);
      return bucket;
    },
    reset(ip) {
      buckets.delete(ip);
    },
    get size() {
      return buckets.size;
    },
  };
}
