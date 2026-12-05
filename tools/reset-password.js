#!/usr/bin/env node
// tools/reset-password.js — 重置用户密码并清掉该用户全部会话（站长救命命令）
import { hashPassword, validatePassword } from '../src/auth.js';
import { DEFAULT_DATA_DIR, fail, openStore, randomPassword } from './cli-utils.js';

const USAGE = `  node tools/reset-password.js <用户名>            重置并生成 16 位随机密码
  node tools/reset-password.js <用户名> <新密码>   重置为指定密码（≥ 8 位）

说明：重置后该用户所有已登录会话立即失效，必须用新密码重新登录。
环境变量：DATA_DIR（默认 ${DEFAULT_DATA_DIR}）`;

const args = process.argv.slice(2);
if (args.length === 0) fail('缺少用户名', USAGE);
if (args.length > 2) fail('参数过多（最多：用户名 + 新密码）', USAGE);
const [name, providedPassword] = args;
if (!name || name.startsWith('-')) fail('用户名不合法', USAGE);

let password;
if (providedPassword !== undefined) {
  try {
    password = validatePassword(providedPassword);
  } catch (err) {
    fail(err.message || '新密码不合法', USAGE);
  }
} else {
  password = randomPassword(16);
}

const store = openStore();
try {
  const user = store.findUserByName(name);
  if (!user) {
    store.close();
    fail(`用户不存在：${name}`, USAGE);
  }
  const { sessionsDeleted } = store.resetPassword(user.id, hashPassword(password));
  console.log(`用户名：${user.name}`);
  console.log(`新密码：${password}`);
  console.log(`已清除该用户全部会话（${sessionsDeleted} 个），旧登录状态已失效。`);
} finally {
  store.close();
}
