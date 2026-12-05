// QA 测试脚手架（零依赖，只用 node: 内置模块）
// 用法：每个用例 startServer() 起一个独立 server.js 子进程（QA 端口段 8097 起，自动挑空闲端口）+ 独立临时 DATA_DIR，
//      用例结束 stop() 杀掉进程并删临时目录。
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { join, dirname, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SERVER_JS = join(ROOT, 'server.js');
export const PUBLIC_DIR = join(ROOT, 'public');
export const BACKEND_READY = existsSync(SERVER_JS);
export const PORT = Number(process.env.QA_PORT || 8097); // QA 标准端口 8097（可用 QA_PORT 覆盖）；8090 是后端/Lead，8099 曾与前端联调冲突
export const BASE = `http://127.0.0.1:${PORT}`;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tcpProbe(port) {
  return new Promise((done) => {
    const sock = net.connect({ port, host: '127.0.0.1' });
    const fin = (v) => {
      try {
        sock.destroy();
      } catch {}
      done(v);
    };
    sock.setTimeout(300);
    sock.once('connect', () => fin(true));
    sock.once('timeout', () => fin(false));
    sock.once('error', () => fin(false));
  });
}

/**
 * 启动被测服务；失败（端口占用/启动即退出/超时）会抛出带 stderr 的错误。
 * 端口策略：以 QA_PORT（默认 8097）为基准，在同段内挑空闲端口。
 * —— 因为 node --test 会并行跑多个测试文件，固定单一端口必然 EADDRINUSE；
 *    落在 8097+ 的 QA 段内既互不干扰，也绝不碰 8090 生产端口。
 */
export async function startServer(opts = {}) {
  const basePort = Number(opts.port ?? PORT);
  if (basePort === 8090) {
    throw new Error('[QA 安全护栏] 8090 是生产端口，禁止在其上启动测试实例；请用 QA_PORT（默认 8097）。');
  }
  let lastError = null;
  const attempts = opts.port ? 1 : 8;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const port = opts.port ? Number(opts.port) : pickPort(basePort, attempt);
    try {
      return await startOnPort(port, opts);
    } catch (err) {
      if (!isPortError(err)) throw err;
      lastError = err;
      await sleep(150);
    }
  }
  throw lastError || new Error(`无法在 ${basePort} 附近找到空闲端口`);
}

let portCursor = 0;
/**
 * 端口分段：node --test 并行跑多个测试文件，若各文件在同一段里随机取端口，
 * 极小概率两文件同时选中同一端口（一方 EADDRINUSE 退出 / 误连到对方实例）。
 * 这里按「测试文件名」把每个文件分到 40 个端口的独立小段（8097 起，共 12 段），
 * 文件之间几乎不可能撞，文件内部用例是串行的，撞了也有重试。
 */
const FILE_BAND = (() => {
  const file = String(process.argv[1] || '');
  const name = path.basename(file);
  // 已知测试文件显式分带（避免 hash 撞带）；新增文件走 hash 兜底
  const explicit = {
    'e2e.test.mjs': 0,
    'v11.test.mjs': 1,
    'v12.test.mjs': 2,
    'xss-static.test.mjs': 3,
  };
  if (name in explicit) return explicit[name];
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) % 997;
  return 4 + (hash % 8);
})();
const BAND_SIZE = 40;
function pickPort(basePort, attempt) {
  portCursor += 1;
  const offset = (portCursor * 13 + attempt * 7 + (process.pid % 37)) % BAND_SIZE;
  return basePort + FILE_BAND * BAND_SIZE + offset;
}

function isPortError(err) {
  const message = String(err?.message || '');
  return (
    message.includes('EADDRINUSE') ||
    message.includes('已被占用') ||
    message.includes('就绪后立即退出') ||
    message.includes('启动即退出')
  );
}

async function startOnPort(port, opts) {
  const base = `http://127.0.0.1:${port}`;
  // 预检：端口必须空闲，否则测试会误连到别人的实例上（isOwner/隔离类断言会被污染）。
  if (await tcpProbe(port)) {
    throw new Error(`测试端口 ${port} 已被占用（不是本次用例启动的进程），将换端口重试。`);
  }
  // 数据目录：调用方可复用（CLI 用例需要「同一个库」跨进程/跨重启），否则新建临时目录。
  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : mkdtempSync(join(tmpdir(), 'bm-qa-'));
  // 生产安全护栏：DATA_DIR 必须落在临时目录下，绝不碰 /root/bookmarks/data（站长真账号 duo0349）。
  assertTempPath(dataDir, 'DATA_DIR');
  // 配置文件：默认放临时目录（不存在 → 走默认 invite），绝不碰 /root/bookmarks/config.json。
  const configFile = opts.configFile ? path.resolve(opts.configFile) : join(dataDir, 'config.json');
  assertTempPath(configFile, 'CONFIG_FILE');

  const env = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    CONFIG_FILE: configFile,
    NODE_ENV: 'test',
  };
  // 注册模式：v1 回归用例固定 open（保持 v1 语义）；显式传 registerMode 决定 v1.1 各模式；
  // 传 null 表示「什么都不设」，用于验证「默认 invite / config.json 回落」。
  if (opts.registerMode === undefined) env.REGISTER_MODE = 'open';
  else if (opts.registerMode === null) delete env.REGISTER_MODE;
  else env.REGISTER_MODE = String(opts.registerMode);
  Object.assign(env, opts.env || {});

  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let out = '';
  let err = '';
  child.stdout?.on('data', (d) => (out += String(d)));
  child.stderr?.on('data', (d) => (err += String(d)));

  let exited = false;
  let exitInfo = null;
  child.once('exit', (code, signal) => {
    exited = true;
    exitInfo = { code, signal };
  });
  child.once('error', (e) => {
    exited = true;
    exitInfo = { error: e?.message || String(e) };
  });

  const deadline = Date.now() + (opts.timeoutMs ?? 10000);
  let ready = false;
  while (Date.now() < deadline) {
    if (exited) {
      await stopServer(child, dataDir);
      throw new Error(
        `server.js 启动即退出（code=${exitInfo?.code}, signal=${exitInfo?.signal}, error=${exitInfo?.error}）\n` +
          `stderr:\n${err || '(空)'}\nstdout:\n${out || '(空)'}`,
      );
    }
    if (await tcpProbe(port)) {
      try {
        const r = await fetch(`${base}/api/auth/me`, { headers: { accept: 'application/json' } });
        if (r.status) {
          ready = true;
          break;
        }
      } catch {
        /* 端口刚 listen，HTTP 还没就绪，继续等 */
      }
    }
    await sleep(80);
  }
  if (!ready) {
    await stopServer(child, dataDir);
    throw new Error(
      `server.js 在 ${opts.timeoutMs ?? 10000}ms 内未就绪（${base} 无响应）\n` +
        `stderr:\n${err || '(空)'}\nstdout:\n${out || '(空)'}`,
    );
  }
  // 就绪后再确认子进程仍存活：若立刻退出，说明刚才是连到了别人占用的端口。
  await sleep(120);
  if (exited) {
    await stopServer(child, dataDir);
    throw new Error(
      `server.js 就绪后立即退出（code=${exitInfo?.code}, signal=${exitInfo?.signal}），` +
        `端口 ${port} 很可能被其它进程占用：\nstderr:\n${err || '(空)'}`,
    );
  }

  return {
    base,
    port,
    dataDir,
    configFile,
    child,
    registerMode: env.REGISTER_MODE ?? '(unset)',
    logs: () => ({ stdout: out, stderr: err }),
    stop: () => stopServer(child, opts.cleanup === false ? null : dataDir),
  };
}

async function stopServer(child, dataDir) {
  if (!child) return;
  try {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  } catch {}
  const t0 = Date.now();
  while (child.exitCode === null && child.signalCode === null && Date.now() - t0 < 3000) {
    await sleep(50);
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {}
    await sleep(150);
  }
  if (dataDir) {
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch {}
  }
}

/** 起服务 → 跑用例 → 必定清理。 */
export async function withServer(fn, opts) {
  const s = await startServer(opts);
  try {
    return await fn(s);
  } catch (err) {
    // 用例失败时把被测服务的 stdout/stderr 附在错误里，便于判断"服务崩了"还是"断言不符"
    try {
      const logs = s.logs();
      if (logs.stderr || logs.stdout) {
        err.message =
          `${err.message}\n--- 被测服务 stderr ---\n${truncate(logs.stderr || '(空)', 3000)}` +
          `\n--- 被测服务 stdout ---\n${truncate(logs.stdout || '(空)', 1000)}`;
      }
    } catch {}
    throw err;
  } finally {
    await s.stop();
  }
}

/**
 * HTTP 请求封装。返回 {status, headers, text, json, buf, setCookies, cookie}
 * cookie：Set-Cookie 里第一个 bm_session 的 "bm_session=xxx" 片段，便于直接复用。
 */
export async function request(method, path, opts = {}) {
  const base = opts.base || BASE;
  const headers = { accept: 'application/json', ...(opts.headers || {}) };
  let body;
  if (opts.raw !== undefined) {
    body = opts.raw;
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    if (!headers['content-type']) headers['content-type'] = 'application/json';
  }
  if (opts.cookie) headers.cookie = opts.cookie;

  const res = await fetch(base + path, {
    method,
    headers,
    body,
    redirect: 'manual',
    signal: opts.signal,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString('utf8');
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  let cookie = null;
  for (const sc of setCookies) {
    const first = String(sc).split(';')[0].trim();
    if (first.startsWith('bm_session=')) cookie = first;
  }
  return { status: res.status, headers: res.headers, text, json, buf, setCookies, cookie };
}

/** 断言：统一错误格式 {"error":{"code","message"}}，状态码精确匹配。 */
export function assertError(res, status, code, label = '') {
  const where = label ? `[${label}] ` : '';
  if (res.status !== status) {
    throw new Error(
      `${where}期望 HTTP ${status}，实际 ${res.status}；body=${truncate(res.text)}`,
    );
  }
  const e = res.json?.error;
  if (!e || typeof e !== 'object') {
    throw new Error(`${where}错误响应缺少 {"error":{code,message}} 包装：${truncate(res.text)}`);
  }
  if (typeof e.code !== 'string' || !e.code) {
    throw new Error(`${where}error.code 不是非空字符串：${truncate(res.text)}`);
  }
  if (code && e.code !== code) {
    throw new Error(`${where}期望 error.code=${code}，实际 ${e.code}`);
  }
  if (typeof e.message !== 'string' || !e.message) {
    throw new Error(`${where}error.message 不是非空字符串：${truncate(res.text)}`);
  }
}

export function truncate(s, n = 400) {
  if (typeof s !== 'string') return String(s);
  return s.length > n ? `${s.slice(0, n)}…(${s.length}B)` : s;
}

// ---- 业务快捷方法 ----

export async function register(server, name, pass = 'Password123') {
  const res = await request('POST', '/api/auth/register', {
    base: server.base,
    body: { name, pass },
  });
  if (res.status !== 200) {
    throw new Error(`注册 ${name} 失败：HTTP ${res.status} ${truncate(res.text)}`);
  }
  return { user: res.json?.user, cookie: res.cookie, res };
}

export async function login(server, name, pass = 'Password123', headers = {}) {
  const res = await request('POST', '/api/auth/login', {
    base: server.base,
    body: { name, pass },
    headers,
  });
  return { res, cookie: res.cookie, user: res.json?.user };
}

export async function addBookmark(server, cookie, data) {
  const res = await request('POST', '/api/bookmarks', { base: server.base, cookie, body: data });
  if (res.status !== 201) {
    throw new Error(`新增书签失败：HTTP ${res.status} ${truncate(res.text)}`);
  }
  return res.json.item;
}

export async function listBookmarks(server, cookie) {
  const res = await request('GET', '/api/bookmarks', { base: server.base, cookie });
  if (res.status !== 200) {
    throw new Error(`列表失败：HTTP ${res.status} ${truncate(res.text)}`);
  }
  return res.json?.items ?? [];
}

/** 只保留契约定义的字段，用于跨用户/往返比对。 */
export function normalize(item) {
  return {
    url: item.url,
    title: item.title,
    description: item.description,
    tags: Array.isArray(item.tags) ? item.tags : null,
    isFavorite: item.isFavorite,
    clickCount: item.clickCount,
  };
}

export function sortedBy(items, key) {
  return [...items].sort((x, y) => String(x[key]).localeCompare(String(y[key])));
}

// ============ v1.1 增补：注册模式 / 邀请码 / CLI 工具 ============

const TMP_ROOT = resolve(tmpdir());

/** 生产安全护栏：任何 DATA_DIR/CONFIG_FILE 必须位于临时目录，绝不碰 /root/bookmarks/data 与 config.json */
export function assertTempPath(target, label = 'path') {
  const resolved = resolve(target);
  if (!(resolved === TMP_ROOT || resolved.startsWith(`${TMP_ROOT}${path.sep}`))) {
    throw new Error(
      `[QA 安全护栏] ${label} 必须位于临时目录 ${TMP_ROOT} 下，实际 ${resolved}。` +
        `拒绝执行（防止误改生产库 app.db / 站长账号 duo0349）。`,
    );
  }
  return resolved;
}

export function mkTempDir(prefix = 'bm-qa-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function cleanupDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
}

/** 跑一个 tools/ 下的 CLI；DATA_DIR/CONFIG_FILE 强制指向临时目录 */
export function runCli(script, args = [], opts = {}) {
  const dataDir = assertTempPath(opts.dataDir ?? mkTempDir(), 'DATA_DIR');
  const configFile = assertTempPath(opts.configFile ?? join(dataDir, 'config.json'), 'CONFIG_FILE');
  const res = spawnSync(process.execPath, [join(ROOT, 'tools', script), ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      CONFIG_FILE: configFile,
      ...(opts.env || {}),
    },
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 25000,
  });
  return {
    status: res.status,
    signal: res.signal,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error ? String(res.error.message || res.error) : '',
    dataDir,
    configFile,
  };
}

/** 只读打开测试库（临时目录），用于核对 invites/users/sessions 落库情况 */
export async function readDbRows(dataDir, sql, params = []) {
  const { DatabaseSync } = await import('node:sqlite');
  const file = join(assertTempPath(dataDir, 'DATA_DIR'), 'app.db');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

export function writeConfig(configFile, value) {
  const target = assertTempPath(configFile, 'CONFIG_FILE');
  writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  return target;
}

export function readConfigFile(configFile) {
  const target = assertTempPath(configFile, 'CONFIG_FILE');
  return JSON.parse(readFileSync(target, 'utf8'));
}

/** 邀请码字符集（SPEC §12 字面量：去掉 I/L/O/0/1，共 31 个字符） */
export const INVITE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const INVITE_CODE_RE = new RegExp(`[${INVITE_CHARS}]{4}-[${INVITE_CHARS}]{4}`, 'g');

/** 从 CLI 输出里提取邀请码（去重，保持出现顺序） */
export function extractCodes(text) {
  const found = String(text || '').toUpperCase().match(INVITE_CODE_RE) || [];
  return [...new Set(found)];
}

export async function getAuthConfig(server) {
  return request('GET', '/api/auth/config', { base: server.base });
}

export async function createInvite(server, cookie, note = '') {
  return request('POST', '/api/invites', { base: server.base, cookie, body: note ? { note } : {} });
}

export async function listInvites(server, cookie) {
  const res = await request('GET', '/api/invites', { base: server.base, cookie });
  return res;
}

export async function deleteInvite(server, cookie, code) {
  return request('DELETE', `/api/invites/${encodeURIComponent(code)}`, { base: server.base, cookie });
}

export async function registerWithCode(server, name, pass, code) {
  const body = { name, pass };
  if (code !== undefined) body.code = code;
  return request('POST', '/api/auth/register', { base: server.base, body });
}

/** 用 CLI 生成一个邀请码（要求 tools/invite.js 已就绪） */
export function cliInvite(dataDir, opts = {}) {
  const res = runCli('invite.js', opts.args ?? [], { dataDir });
  const codes = extractCodes(res.stdout);
  return { res, codes, code: codes[0] };
}
