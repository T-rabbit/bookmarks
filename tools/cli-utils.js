// tools/cli-utils.js — 站长 CLI 公共工具（零依赖，复用 src/）
import crypto from 'node:crypto';

import { createStore } from '../src/db.js';

export const DEFAULT_DATA_DIR = '/root/bookmarks/data';

/** 打开数据库（DATA_DIR 环境变量优先，与服务端一致；顺手建表，幂等） */
export function openStore() {
  return createStore(process.env.DATA_DIR || DEFAULT_DATA_DIR);
}

/** 参数错误：打印错误与用法后 exit 1 */
export function fail(message, usage) {
  console.error(`错误：${message}`);
  if (usage) console.error(`\n用法：\n${usage}`);
  process.exit(1);
}

/** 生成可读的随机密码（去掉易混字符，无模偏差） */
export function randomPassword(length = 16) {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  let password = '';
  for (let index = 0; index < length; index += 1) {
    password += alphabet[crypto.randomInt(alphabet.length)];
  }
  return password;
}

/** epoch ms → 本地时间字符串 */
export function formatTime(ms) {
  if (!ms) return '-';
  const date = new Date(Number(ms));
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 简易等宽表格输出 */
export function printTable(headers, rows) {
  const widths = headers.map((header, column) =>
    Math.max(String(header).length, ...rows.map((row) => String(row[column] ?? '').length)),
  );
  const render = (cells) => cells.map((cell, column) => String(cell ?? '').padEnd(widths[column])).join('  ');
  console.log(render(headers));
  console.log(widths.map((width) => '-'.repeat(width)).join('  '));
  for (const row of rows) console.log(render(row));
}
