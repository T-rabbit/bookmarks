// tests/lib/legacy-db.mjs — 造一个「v1.2 结构」的旧库（bookmarks 没有 group_name 列），
// 用于验证 v1.3 启动时的 ALTER TABLE 迁移。
//
// 除测试用外，也可给 Lead/运维复现线上迁移问题用：
//   node tests/make-v12-db.mjs /tmp/my-legacy-db
//   PORT=8097 DATA_DIR=/tmp/my-legacy-db CONFIG_FILE=/tmp/my-legacy-db/config.json node server.js
// 生成物：app.db + legacy-info.json（含会话 token / 用户名密码 / 书签 id）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** 默认落在 /tmp 下的模板目录（Lead 要求保留，便于复现线上迁移） */
export const LEGACY_TEMPLATE_PATH = '/tmp/qa-v13-legacy-v12-template';

const V12_SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE bookmarks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  is_favorite INTEGER NOT NULL DEFAULT 0,
  click_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_clicked_at INTEGER
);
CREATE INDEX idx_bookmarks_user ON bookmarks(user_id);
CREATE UNIQUE INDEX idx_bookmarks_user_url ON bookmarks(user_id, url);
CREATE TABLE invites (
  code TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  created_by INTEGER,
  note TEXT NOT NULL DEFAULT '',
  used_by INTEGER,
  used_at INTEGER
);
CREATE INDEX idx_invites_used ON invites(used_by);
`;

/**
 * 在 dataDir 下造一个 v1.2 结构的库（幂等：已存在 app.db 时直接返回已有信息）。
 * 返回 { userId, token, pass, name, bookmarkIds, inviteCodes }，并写 legacy-info.json。
 */
export function createV12Database(dataDir, opts = {}) {
  const dir = path.resolve(dataDir);
  assertUnderTmp(dir, 'dataDir');
  const infoPath = path.join(dir, 'legacy-info.json');
  if (fs.existsSync(infoPath)) {
    return JSON.parse(fs.readFileSync(infoPath, 'utf8'));
  }
  fs.mkdirSync(dir, { recursive: true });

  const name = opts.name || 'legacy_user';
  const pass = opts.pass || 'legacyPass123';
  const now = Date.now();
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pass, salt, 64);
  const token = crypto.randomBytes(32).toString('hex');

  const db = new DatabaseSync(path.join(dir, 'app.db'));
  try {
    db.exec(V12_SCHEMA);
    const user = db
      .prepare('INSERT INTO users (name, pass_hash, created_at) VALUES (?, ?, ?)')
      .run(name, `${salt.toString('hex')}:${hash.toString('hex')}`, now - 86_400_000);
    const userId = Number(user.lastInsertRowid);
    db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
      token,
      userId,
      now,
      now + 30 * 86_400_000,
    );
    const b1 = db
      .prepare(
        `INSERT INTO bookmarks (user_id, url, title, description, tags, is_favorite, click_count, created_at, updated_at, last_clicked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(userId, 'https://legacy1.example.com/', '旧书签一', '旧描述', '["旧标签"]', 1, 7, now - 90_000_000, now - 90_000_000, now - 80_000_000);
    const b2 = db
      .prepare(
        `INSERT INTO bookmarks (user_id, url, title, description, tags, is_favorite, click_count, created_at, updated_at, last_clicked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(userId, 'https://legacy2.example.com/', '旧书签二', '', '[]', 0, 0, now - 80_000_000, now - 80_000_000, null);
    db.prepare('INSERT INTO invites (code, created_at, created_by, note, used_by, used_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      'LEGA-CY22',
      now - 70_000_000,
      userId,
      '迁移前生成',
      null,
      null,
    );
    db.prepare('INSERT INTO invites (code, created_at, created_by, note, used_by, used_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      'LEGA-CY33',
      now - 70_000_000,
      null,
      '已用',
      userId,
      now - 60_000_000,
    );
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');

    const info = {
      userId,
      token,
      pass,
      name,
      bookmarkIds: [Number(b1.lastInsertRowid), Number(b2.lastInsertRowid)],
      inviteCodes: ['LEGA-CY22', 'LEGA-CY33'],
    };
    fs.writeFileSync(infoPath, `${JSON.stringify(info, null, 2)}\n`);
    return info;
  } finally {
    db.close();
  }
}

/** 生产安全护栏：只允许在 /tmp 下造库，绝不误碰 /root/bookmarks/data */
function assertUnderTmp(target, label) {
  const resolved = path.resolve(target);
  const tmpRoot = path.resolve('/tmp');
  if (!(resolved === tmpRoot || resolved.startsWith(`${tmpRoot}${path.sep}`))) {
    throw new Error(`[QA 安全护栏] ${label} 必须位于 /tmp 下，实际 ${resolved}`);
  }
  return resolved;
}

/** 确保 /tmp 下的模板库存在（幂等，供 Lead 复现线上迁移用） */
export function ensureLegacyTemplate(dir = LEGACY_TEMPLATE_PATH) {
  return createV12Database(dir);
}

// ---------------------------------------------------------------------------
// v1.3 结构旧库（有 group_name，无 sort_order）—— v1.4 迁移用例专用
// ---------------------------------------------------------------------------

export const LEGACY_V13_TEMPLATE_PATH = '/tmp/qa-v14-legacy-v13-template';

/**
 * 造一个 v1.3 结构的库：bookmarks 有 group_name，但**没有 sort_order** 列。
 * 幂等（已存在 legacy-info.json 直接返回）。
 */
export function createV13Database(dataDir, opts = {}) {
  const dir = path.resolve(dataDir);
  assertUnderTmp(dir, 'dataDir');
  const infoPath = path.join(dir, 'legacy-info.json');
  if (fs.existsSync(infoPath)) {
    const existing = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
    // 已经是 v1.3 结构就直接复用，避免重复 ALTER 报 duplicate column
    if (existing.schemaVersion === 'v1.3') return existing;
  }

  const info = createV12Database(dir, opts); // 先造 v1.2 结构
  const db = new DatabaseSync(path.join(dir, 'app.db'));
  try {
    db.exec("ALTER TABLE bookmarks ADD COLUMN group_name TEXT NOT NULL DEFAULT ''");
    db.exec('CREATE INDEX IF NOT EXISTS idx_bookmarks_group ON bookmarks(user_id, group_name)');
    // 给旧书签补分组（v1.3 才有的字段）
    db.prepare("UPDATE bookmarks SET group_name = '工作' WHERE url = 'https://legacy1.example.com/'").run();
    db.prepare("UPDATE bookmarks SET group_name = '工作' WHERE url = 'https://legacy2.example.com/'").run();
    // 再加一条带分组、且有点击记录的旧书签
    const now = Date.now();
    db.prepare(
      `INSERT INTO bookmarks (user_id, url, title, description, tags, is_favorite, click_count, created_at, updated_at, last_clicked_at, group_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(info.userId, 'https://legacy3.example.com/', '旧书签三', '', '[]', 0, 3, now - 70_000_000, now - 70_000_000, null, '');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const enriched = {
      ...info,
      schemaVersion: 'v1.3',
      bookmarkUrls: ['https://legacy1.example.com/', 'https://legacy2.example.com/', 'https://legacy3.example.com/'],
    };
    fs.writeFileSync(infoPath, `${JSON.stringify(enriched, null, 2)}\n`);
    return enriched;
  } finally {
    db.close();
  }
}

/** 确保 /tmp 下的 v1.3 模板库存在（幂等，保留给 Lead 复现 v1.4 迁移） */
export function ensureV13Template(dir = LEGACY_V13_TEMPLATE_PATH) {
  return createV13Database(dir);
}
