// src/config.js — 注册模式解析：REGISTER_MODE 环境变量 > config.json > 默认 invite
import fs from 'node:fs';

export const REGISTER_MODES = Object.freeze(['open', 'invite', 'closed']);
export const DEFAULT_REGISTER_MODE = 'invite';
export const DEFAULT_CONFIG_FILE = '/root/bookmarks/config.json';

/** 合法模式返回小写值，非法返回 null */
export function normalizeRegisterMode(value) {
  if (typeof value !== 'string') return null;
  const mode = value.trim().toLowerCase();
  return REGISTER_MODES.includes(mode) ? mode : null;
}

/**
 * 解析注册模式（启动时调用一次）。
 * 配置缺失/损坏/值非法都只产生 warning，绝不抛错，最终回落默认 invite。
 * 返回 { mode, source, configFile, warnings }，source ∈ env|file|default。
 */
export function resolveRegisterMode({ env = process.env, warn = () => {} } = {}) {
  const warnings = [];
  const configFile = env.CONFIG_FILE || DEFAULT_CONFIG_FILE;
  const note = (message) => {
    warnings.push(message);
    warn(message);
  };

  const envRaw = env.REGISTER_MODE;
  if (envRaw !== undefined && String(envRaw).trim() !== '') {
    const fromEnv = normalizeRegisterMode(envRaw);
    if (fromEnv) return { mode: fromEnv, source: 'env', configFile, warnings };
    note(`[config] 环境变量 REGISTER_MODE=${JSON.stringify(envRaw)} 非法（只支持 open/invite/closed），继续读取 ${configFile}`);
  }

  let fileMode = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    fileMode = normalizeRegisterMode(parsed && parsed.registerMode);
    if (!fileMode) {
      note(`[config] ${configFile} 中 registerMode 缺失或非法，使用默认模式 ${DEFAULT_REGISTER_MODE}`);
    }
  } catch (err) {
    if (err.code === 'ENOENT') {
      note(`[config] 配置文件 ${configFile} 不存在，使用默认模式 ${DEFAULT_REGISTER_MODE}`);
    } else {
      note(`[config] 读取配置文件 ${configFile} 失败（${err.message}），使用默认模式 ${DEFAULT_REGISTER_MODE}`);
    }
  }

  if (fileMode) return { mode: fileMode, source: 'file', configFile, warnings };
  return { mode: DEFAULT_REGISTER_MODE, source: 'default', configFile, warnings };
}
