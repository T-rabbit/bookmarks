#!/usr/bin/env node
// tools/register-mode.js — 切换注册模式（open|invite|closed）
// 写入 config.json 后重启 bookmarks 服务；重启失败只告警，不影响已写入的配置。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { DEFAULT_CONFIG_FILE, REGISTER_MODES, normalizeRegisterMode } from '../src/config.js';
import { fail } from './cli-utils.js';

const USAGE = `  node tools/register-mode.js <open|invite|closed>

写入 ${DEFAULT_CONFIG_FILE} 并执行 systemctl restart bookmarks（失败只告警）。
环境变量：
  CONFIG_FILE                自定义配置文件路径（默认 ${DEFAULT_CONFIG_FILE}）
  BOOKMARKS_SKIP_RESTART=1   只写配置、不重启（测试用）
  BOOKMARKS_FORCE_RESTART=1  即使 CONFIG_FILE 非默认路径也尝试重启`;

function envFlag(name) {
  const value = String(process.env[name] || '').toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

const args = process.argv.slice(2);
if (args.length === 0) fail('缺少模式参数', USAGE);
if (args.length > 1) fail('只需要一个模式参数', USAGE);
const mode = normalizeRegisterMode(args[0]);
if (!mode) fail(`模式只能是 ${REGISTER_MODES.join(' / ')}`, USAGE);

const configFile = process.env.CONFIG_FILE || DEFAULT_CONFIG_FILE;

// 读取旧配置（坏掉就重建，只告警）
let config = {};
try {
  const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed;
} catch (err) {
  if (err.code !== 'ENOENT') {
    console.error(`[warn] 读取 ${configFile} 失败（${err.message}），将重建该文件`);
  }
}
config.registerMode = mode;

try {
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  const tempFile = `${configFile}.tmp-${process.pid}`;
  fs.writeFileSync(tempFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tempFile, configFile);
} catch (err) {
  fail(`写入 ${configFile} 失败：${err.message}`, USAGE);
}
console.log(`已写入 ${configFile}：registerMode=${mode}`);

// 重启服务。自定义 CONFIG_FILE（测试/多实例）默认不碰生产服务，避免误重启。
const isDefaultConfig = path.resolve(configFile) === path.resolve(DEFAULT_CONFIG_FILE);
const skipRestart =
  envFlag('BOOKMARKS_SKIP_RESTART') || (!isDefaultConfig && !envFlag('BOOKMARKS_FORCE_RESTART'));

if (skipRestart) {
  const reason = envFlag('BOOKMARKS_SKIP_RESTART')
    ? 'BOOKMARKS_SKIP_RESTART=1'
    : `CONFIG_FILE 不是默认生产路径（${DEFAULT_CONFIG_FILE}），跳过 systemctl restart`;
  console.log(`[info] 未重启服务（${reason}）。`);
} else {
  let restarted = false;
  let reason = '';
  try {
    const result = spawnSync('systemctl', ['restart', 'bookmarks'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
    if (result.error) {
      reason = result.error.code === 'ENOENT' ? '找不到 systemctl 命令' : result.error.message;
    } else if (result.status !== 0) {
      const stderr = String(result.stderr || '').trim();
      reason = `systemctl 退出码 ${result.status}${stderr ? `：${stderr}` : ''}`;
    } else {
      restarted = true;
    }
  } catch (err) {
    reason = err.message;
  }
  if (restarted) console.log('已执行 systemctl restart bookmarks，新进程启动时生效。');
  else console.log(`[warn] 自动重启失败（${reason || '未知原因'}）；配置已写入，请手动执行：systemctl restart bookmarks`);
}

console.log(`当前模式：${mode}`);
console.log('生效方式：注册模式在服务启动时读取一次；环境变量 REGISTER_MODE 优先级高于 config.json。');
if (String(process.env.REGISTER_MODE || '').trim()) {
  console.log(`[warn] 当前 shell 设置了 REGISTER_MODE=${process.env.REGISTER_MODE}，它会覆盖 config.json。`);
}
process.exit(0);
