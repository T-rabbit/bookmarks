// src/db.js — SQLite 数据访问层（node:sqlite DatabaseSync）
// 隔离铁律：bookmarks 的每条 SQL 都带 user_id 条件，user_id 只由调用方（会话）传入。
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { SESSION_TTL_MS } from './auth.js';
import { generateInviteCode } from './invites.js';

/** 邀请码在事务里被别人用掉（并发双击）时抛出，server 层转成 400 invite_invalid */
export class InviteUnavailableError extends Error {
  constructor() {
    super('邀请码无效或已被使用');
    this.name = 'InviteUnavailableError';
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bookmarks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  group_name TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_favorite INTEGER NOT NULL DEFAULT 0,
  click_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_clicked_at INTEGER
);

CREATE TABLE IF NOT EXISTS invites (
  code       TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  created_by INTEGER,
  note       TEXT NOT NULL DEFAULT '',
  used_by    INTEGER,
  used_at    INTEGER
);

CREATE INDEX IF NOT EXISTS idx_bookmarks_user ON bookmarks(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_bookmarks_user_url ON bookmarks(user_id, url);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_invites_used ON invites(used_by);
`;

/** 是否唯一约束冲突（用于把「重复 URL」转成 409） */
export function isUniqueConstraintError(err) {
  return Boolean(err && typeof err.message === 'string' && err.message.includes('UNIQUE constraint failed'));
}

function parseTagsJson(raw) {
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((tag) => typeof tag === 'string') : [];
  } catch {
    return [];
  }
}

/** 数据库行 → API Bookmark（camelCase，绝不包含 user_id） */
export function serializeBookmark(row) {
  const id = Number(row.id);
  const iconHash = typeof row.icon_hash === 'string' ? row.icon_hash : '';
  return {
    id,
    url: row.url,
    title: row.title,
    description: row.description,
    tags: parseTagsJson(row.tags),
    group: typeof row.group_name === 'string' ? row.group_name : '',
    sortOrder: Number(row.sort_order) || 0,
    isFavorite: Number(row.is_favorite) === 1,
    clickCount: Number(row.click_count),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastClickedAt: row.last_clicked_at === null || row.last_clicked_at === undefined ? null : Number(row.last_clicked_at),
    customIcon: iconHash ? `/api/bookmarks/${id}/icon?v=${iconHash}` : '',
    altUrl: typeof row.alt_url === 'string' ? row.alt_url : '',
  };
}

/** 数据库行 → API Invite（不含用户名，usedBy 只给 id） */
export function serializeInvite(row) {
  return {
    code: row.code,
    createdAt: Number(row.created_at),
    note: row.note ?? '',
    usedBy: row.used_by === null || row.used_by === undefined ? null : Number(row.used_by),
    usedAt: row.used_at === null || row.used_at === undefined ? null : Number(row.used_at),
  };
}

/**
 * 幂等迁移：按版本补齐 bookmarks 的新列（v1.3 group_name / v1.4 sort_order）。
 * 用 PRAGMA table_info 检查，缺列才 ALTER；索引单独建，保证重复启动安全。
 */
function migrateBookmarksSchema(database) {
  const columns = new Set(database.prepare('PRAGMA table_info(bookmarks)').all().map((column) => column.name));
  if (!columns.has('group_name')) {
    database.exec("ALTER TABLE bookmarks ADD COLUMN group_name TEXT NOT NULL DEFAULT ''");
    console.error('[bookmarks] 数据库迁移：bookmarks 表已新增 group_name 列（旧数据自动归为未分组）');
  }
  if (!columns.has('sort_order')) {
    database.exec('ALTER TABLE bookmarks ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0');
    console.error('[bookmarks] 数据库迁移：bookmarks 表已新增 sort_order 列（旧数据全部为 0，前端按 createdAt DESC 兜底）');
  }
  if (!columns.has('icon_hash')) {
    database.exec("ALTER TABLE bookmarks ADD COLUMN icon_hash TEXT NOT NULL DEFAULT ''");
    console.error('[bookmarks] 数据库迁移：bookmarks 表已新增 icon_hash 列（支持自定义图标）');
  }
  if (!columns.has('icon_mime')) {
    database.exec("ALTER TABLE bookmarks ADD COLUMN icon_mime TEXT NOT NULL DEFAULT ''");
  }
  if (!columns.has('alt_url')) {
    database.exec("ALTER TABLE bookmarks ADD COLUMN alt_url TEXT NOT NULL DEFAULT ''");
    console.error('[bookmarks] 数据库迁移：bookmarks 表已新增 alt_url 列（支持内网/公网双地址）');
  }
  database.exec('CREATE INDEX IF NOT EXISTS idx_bookmarks_group ON bookmarks(user_id, group_name)');
  database.exec('CREATE INDEX IF NOT EXISTS idx_bookmarks_sort ON bookmarks(user_id, sort_order)');
}

/**
 * 打开（必要时创建）数据库并建表。
 * 启动即建目录、开 WAL、开外键，保证幂等可重复启动。
 */
export function createStore(dataDir) {
  const dir = path.resolve(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'favicons'), { recursive: true });

  const db = new DatabaseSync(path.join(dir, 'app.db'));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec(SCHEMA);
  migrateBookmarksSchema(db);

  const stmt = {
    userByName: db.prepare('SELECT id, name, pass_hash, created_at FROM users WHERE name = ? COLLATE NOCASE'),
    userById: db.prepare('SELECT id, name, pass_hash, created_at FROM users WHERE id = ?'),
    firstUserId: db.prepare('SELECT MIN(id) AS id FROM users'),
    countUsers: db.prepare('SELECT COUNT(*) AS count FROM users'),
    insertUser: db.prepare('INSERT INTO users (name, pass_hash, created_at) VALUES (?, ?, ?)'),
    insertSession: db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
    sessionUser: db.prepare(
      'SELECT u.id AS id, u.name AS name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ?',
    ),
    deleteSession: db.prepare('DELETE FROM sessions WHERE token = ?'),
    deleteExpiredSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
    listBookmarks: db.prepare('SELECT * FROM bookmarks WHERE user_id = ? ORDER BY sort_order ASC, created_at DESC, id DESC'),
    exportBookmarks: db.prepare('SELECT * FROM bookmarks WHERE user_id = ? ORDER BY sort_order ASC, created_at DESC, id DESC'),
    bookmarkById: db.prepare('SELECT * FROM bookmarks WHERE id = ? AND user_id = ?'),
    insertBookmark: db.prepare(
      `INSERT INTO bookmarks (user_id, url, alt_url, title, description, tags, group_name, sort_order, is_favorite, click_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    ),
    insertBookmarkIgnore: db.prepare(
      `INSERT OR IGNORE INTO bookmarks (user_id, url, alt_url, title, description, tags, group_name, sort_order, is_favorite, click_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    ),
    deleteBookmark: db.prepare('DELETE FROM bookmarks WHERE id = ? AND user_id = ?'),
    visitBookmark: db.prepare(
      'UPDATE bookmarks SET click_count = click_count + 1, last_clicked_at = ? WHERE id = ? AND user_id = ?',
    ),
    bookmarkTags: db.prepare('SELECT tags FROM bookmarks WHERE user_id = ?'),
    stats: db.prepare('SELECT COUNT(*) AS total, COALESCE(SUM(click_count), 0) AS clicks FROM bookmarks WHERE user_id = ?'),
    /** v1.3：分组从 bookmarks.group_name 派生，不单独建表 */
    listGroups: db.prepare(
      `SELECT group_name AS name, COUNT(*) AS count FROM bookmarks
       WHERE user_id = ? AND group_name != ''
       GROUP BY group_name ORDER BY count DESC, group_name ASC`,
    ),
    groupCount: db.prepare('SELECT COUNT(*) AS count FROM bookmarks WHERE user_id = ? AND group_name = ?'),
    renameGroup: db.prepare('UPDATE bookmarks SET group_name = ?, updated_at = ? WHERE user_id = ? AND group_name = ?'),
    clearGroup: db.prepare("UPDATE bookmarks SET group_name = '', updated_at = ? WHERE user_id = ? AND group_name = ?"),
    /** v1.4：新建取 min-1（放最前），导入取 max+1 递增（追加末尾） */
    minSortOrder: db.prepare('SELECT MIN(sort_order) AS m FROM bookmarks WHERE user_id = ?'),
    maxSortOrder: db.prepare('SELECT MAX(sort_order) AS m FROM bookmarks WHERE user_id = ?'),
    setSortOrder: db.prepare('UPDATE bookmarks SET sort_order = ? WHERE id = ? AND user_id = ?'),
    setBookmarkGroup: db.prepare('UPDATE bookmarks SET group_name = ?, updated_at = ? WHERE id = ? AND user_id = ?'),
    setBookmarkTags: db.prepare('UPDATE bookmarks SET tags = ?, updated_at = ? WHERE id = ? AND user_id = ?'),
    setBookmarkIcon: db.prepare('UPDATE bookmarks SET icon_hash = ?, icon_mime = ?, updated_at = ? WHERE id = ? AND user_id = ?'),
    bookmarkIconMeta: db.prepare('SELECT icon_hash, icon_mime FROM bookmarks WHERE id = ? AND user_id = ?'),
    /** v1.2：rev 指纹只取关键列，必须按 user_id 过滤（隔离铁律） */
    revRows: db.prepare(
      'SELECT id, updated_at, is_favorite, click_count, group_name, sort_order, icon_hash, alt_url FROM bookmarks WHERE user_id = ? ORDER BY id ASC',
    ),
    // ---- v1.1 邀请码 / 站长工具 ----
    insertInvite: db.prepare('INSERT INTO invites (code, created_at, created_by, note) VALUES (?, ?, ?, ?)'),
    inviteByCode: db.prepare('SELECT * FROM invites WHERE code = ?'),
    listInvites: db.prepare('SELECT * FROM invites ORDER BY created_at DESC, rowid DESC'),
    deleteUnusedInvite: db.prepare('DELETE FROM invites WHERE code = ? AND used_by IS NULL'),
    useInvite: db.prepare('UPDATE invites SET used_by = ?, used_at = ? WHERE code = ? AND used_by IS NULL'),
    updateUserPassword: db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?'),
    deleteUserSessions: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
    listUsers: db.prepare(
      `SELECT u.id AS id, u.name AS name, u.created_at AS created_at, COUNT(b.id) AS bookmark_count
       FROM users u LEFT JOIN bookmarks b ON b.user_id = u.id
       GROUP BY u.id ORDER BY u.id ASC`,
    ),
  };

  const updateStatements = new Map();

  /** 动态 UPDATE 语句：列名只来自白名单，值全部参数化 */
  function buildUpdate(fields) {
    const columns = Object.keys(fields);
    const sql = `UPDATE bookmarks SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ? AND user_id = ?`;
    let prepared = updateStatements.get(sql);
    if (!prepared) {
      prepared = db.prepare(sql);
      updateStatements.set(sql, prepared);
    }
    return { prepared, values: columns.map((column) => fields[column]) };
  }

  function getBookmark(userId, id) {
    const row = stmt.bookmarkById.get(id, userId);
    return row ? serializeBookmark(row) : null;
  }

  /** 是否站长（第一个注册的用户） */
  function isOwner(userId) {
    const owner = stmt.firstUserId.get();
    return Boolean(owner && Number(owner.id) === Number(userId));
  }

  /** 标签汇总（按小写归并，保留首次出现的原文） */
  function listTagsFor(userId) {
    const counts = new Map();
    for (const row of stmt.bookmarkTags.all(userId)) {
      for (const tag of parseTagsJson(row.tags)) {
        const key = tag.toLowerCase();
        const entry = counts.get(key);
        if (entry) entry.count += 1;
        else counts.set(key, { name: tag, count: 1 });
      }
    }
    return [...counts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN'));
  }

  function listGroupsFor(userId) {
    return stmt.listGroups.all(userId).map((row) => ({ name: row.name, count: Number(row.count) }));
  }

  function statsFor(userId) {
    const totals = stmt.stats.get(userId) ?? { total: 0, clicks: 0 };
    const distinctTags = new Set();
    for (const row of stmt.bookmarkTags.all(userId)) {
      for (const tag of parseTagsJson(row.tags)) distinctTags.add(tag.toLowerCase());
    }
    return {
      total: Number(totals.total) || 0,
      tags: distinctTags.size,
      clicks: Number(totals.clicks) || 0,
      users: Number(stmt.countUsers.get().count) || 0,
    };
  }

  /**
   * v1.2 内容指纹 rev：该用户全部书签的 (id, updatedAt, isFavorite, clickCount) 排序
   * + 标签汇总做 sha256(base64)。SQL 带 user_id，A 的 rev 不可能混入 B 的数据。
   * 覆盖：增删改、收藏切换、点击计数、导入（导入会改变 id 集合）。
   */
  function computeRev(userId) {
    const rows = stmt.revRows.all(userId);
    const tags = listTagsFor(userId);
    const payload = JSON.stringify({
      bookmarks: rows.map((row) => [
        Number(row.id),
        Number(row.updated_at),
        Number(row.is_favorite),
        Number(row.click_count),
        typeof row.group_name === 'string' ? row.group_name : '',
        Number(row.sort_order) || 0,
      ]),
      tags: tags.map((tag) => [tag.name, tag.count]),
    });
    return createHash('sha256').update(payload).digest('base64');
  }

  return {
    db,

    // ---- 用户 / 会话 ----
    findUserByName(name) {
      return stmt.userByName.get(name) ?? null;
    },
    findUserById(userId) {
      return stmt.userById.get(userId) ?? null;
    },
    /** 网页端自助改密：更新哈希 + 清除该用户所有旧会话 + 签发新会话令牌（同事务） */
    changeUserPassword(userId, passHash) {
      const now = Date.now();
      const token = randomBytes(32).toString('hex');
      db.exec('BEGIN IMMEDIATE');
      try {
        stmt.updateUserPassword.run(passHash, userId);
        stmt.deleteUserSessions.run(userId);
        stmt.insertSession.run(token, userId, now, now + SESSION_TTL_MS);
        db.exec('COMMIT');
        return token;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* 事务已回滚 */
        }
        throw err;
      }
    },
    createUser(name, passHash) {
      const now = Date.now();
      const info = stmt.insertUser.run(name, passHash, now);
      return { id: Number(info.lastInsertRowid), name, createdAt: now };
    },
    /** 对外用户信息：只含 id/name/isOwner，绝不泄露 pass_hash */
    publicUser(user) {
      return { id: Number(user.id), name: user.name, isOwner: isOwner(user.id) };
    },
    isOwner,
    /**
     * 注册落库（v1.1）：邀请码标记已用 + 建用户 + 建会话，同一事务。
     * 并发双击同一码时，后到的事务 useInvite.changes=0 → 抛 InviteUnavailableError 并回滚。
     */
    createAccount({ name, passHash, inviteCode = null }) {
      const now = Date.now();
      db.exec('BEGIN IMMEDIATE');
      try {
        const info = stmt.insertUser.run(name, passHash, now);
        const userId = Number(info.lastInsertRowid);
        if (inviteCode) {
          const used = stmt.useInvite.run(userId, now, inviteCode);
          if (Number(used.changes) === 0) throw new InviteUnavailableError();
        }
        const token = randomBytes(32).toString('hex');
        stmt.insertSession.run(token, userId, now, now + SESSION_TTL_MS);
        db.exec('COMMIT');
        return { user: { id: userId, name, createdAt: now }, token };
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* 事务已回滚 */
        }
        throw err;
      }
    },
    /** 邀请码是否可用（存在 + 未使用 + 常量时间比较） */
    isInviteUsable(code) {
      if (typeof code !== 'string' || !code) return false;
      const row = stmt.inviteByCode.get(code);
      if (!row) return false;
      const expected = Buffer.from(String(row.code), 'utf8');
      const actual = Buffer.from(code, 'utf8');
      if (expected.length !== actual.length) return false;
      if (!timingSafeEqual(expected, actual)) return false;
      return row.used_by === null || row.used_by === undefined;
    },
    createInvite({ createdBy = null, note = '' } = {}) {
      const now = Date.now();
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const code = generateInviteCode();
        try {
          stmt.insertInvite.run(code, now, createdBy, note);
          return { code, createdAt: now, note, usedBy: null, usedAt: null };
        } catch (err) {
          if (isUniqueConstraintError(err)) continue; // 码碰撞，重试
          throw err;
        }
      }
      throw new Error('邀请码生成失败：连续碰撞次数过多');
    },
    listInvites() {
      return stmt.listInvites.all().map(serializeInvite);
    },
    /** 撤销邀请码：只允许未使用的；返回 deleted | used | not_found */
    deleteInvite(code) {
      const info = stmt.deleteUnusedInvite.run(code);
      if (Number(info.changes) > 0) return 'deleted';
      return stmt.inviteByCode.get(code) ? 'used' : 'not_found';
    },
    /** 重置密码并清掉该用户全部会话（事务），返回删除的会话数 */
    resetPassword(userId, passHash) {
      db.exec('BEGIN IMMEDIATE');
      try {
        stmt.updateUserPassword.run(passHash, userId);
        const info = stmt.deleteUserSessions.run(userId);
        db.exec('COMMIT');
        return { sessionsDeleted: Number(info.changes) };
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* 事务已回滚 */
        }
        throw err;
      }
    },
    /** 站长工具用：用户列表（id/用户名/注册时间/书签数），不含密码散列 */
    listUsers() {
      return stmt.listUsers.all().map((row) => ({
        id: Number(row.id),
        name: row.name,
        createdAt: Number(row.created_at),
        bookmarkCount: Number(row.bookmark_count),
      }));
    },
    createSession(userId) {
      const token = randomBytes(32).toString('hex');
      const now = Date.now();
      stmt.insertSession.run(token, userId, now, now + SESSION_TTL_MS);
      return token;
    },
    getSessionUser(token) {
      if (typeof token !== 'string' || !token) return null;
      const row = stmt.sessionUser.get(token, Date.now());
      return row ? { id: Number(row.id), name: row.name } : null;
    },
    deleteSession(token) {
      stmt.deleteSession.run(token);
    },
    deleteExpiredSessions() {
      stmt.deleteExpiredSessions.run(Date.now());
    },

    // ---- 书签（全部按 user_id 过滤）----
    listBookmarks(userId) {
      return stmt.listBookmarks.all(userId).map(serializeBookmark);
    },
    exportBookmarks(userId) {
      return stmt.exportBookmarks.all(userId).map(serializeBookmark);
    },
    getBookmark,
    createBookmark(userId, fields) {
      const now = Date.now();
      const minRow = stmt.minSortOrder.get(userId);
      const sortOrder = minRow && minRow.m !== null ? Number(minRow.m) - 1 : -1;
      const info = stmt.insertBookmark.run(
        userId,
        fields.url,
        fields.altUrl ?? '',
        fields.title,
        fields.description,
        JSON.stringify(fields.tags ?? []),
        fields.group ?? '',
        sortOrder,
        fields.isFavorite ? 1 : 0,
        now,
        now,
      );
      return getBookmark(userId, Number(info.lastInsertRowid));
    },
    updateBookmark(userId, id, patch) {
      if (!getBookmark(userId, id)) return null;
      const fields = {};
      if (patch.url !== undefined) fields.url = patch.url;
      if (patch.altUrl !== undefined) fields.alt_url = patch.altUrl;
      if (patch.title !== undefined) fields.title = patch.title;
      if (patch.description !== undefined) fields.description = patch.description;
      if (patch.tags !== undefined) fields.tags = JSON.stringify(patch.tags);
      if (patch.group !== undefined) fields.group_name = patch.group;
      if (patch.isFavorite !== undefined) fields.is_favorite = patch.isFavorite ? 1 : 0;
      if (Object.keys(fields).length === 0) return getBookmark(userId, id);
      fields.updated_at = Date.now();
      const { prepared, values } = buildUpdate(fields);
      prepared.run(...values, id, userId);
      return getBookmark(userId, id);
    },
    deleteBookmark(userId, id) {
      return Number(stmt.deleteBookmark.run(id, userId).changes) > 0;
    },
    setBookmarkIcon(userId, id, { hash, mime }) {
      const info = stmt.setBookmarkIcon.run(hash, mime, Date.now(), id, userId);
      if (Number(info.changes) === 0) return null;
      return getBookmark(userId, id);
    },
    clearBookmarkIcon(userId, id) {
      const info = stmt.setBookmarkIcon.run('', '', Date.now(), id, userId);
      if (Number(info.changes) === 0) return null;
      return getBookmark(userId, id);
    },
    getBookmarkIconMeta(userId, id) {
      const row = stmt.bookmarkIconMeta.get(id, userId);
      if (!row || !row.icon_hash) return null;
      return { hash: String(row.icon_hash), mime: String(row.icon_mime || 'image/png') };
    },
    visitBookmark(userId, id) {
      if (!getBookmark(userId, id)) return null;
      stmt.visitBookmark.run(Date.now(), id, userId);
      return getBookmark(userId, id);
    },
    listTags(userId) {
      return listTagsFor(userId);
    },
    stats(userId) {
      return statsFor(userId);
    },
    /** v1.3：分组列表（count 降序、同数按名称，不含未分组） */
    listGroups(userId) {
      return listGroupsFor(userId);
    },
    groupCount(userId, name) {
      const row = stmt.groupCount.get(userId, name);
      return Number(row?.count) || 0;
    },
    /** 重命名该用户全部分组，返回受影响书签数 */
    renameGroup(userId, from, to) {
      return Number(stmt.renameGroup.run(to, Date.now(), userId, from).changes) || 0;
    },
    /** 删除分组 = 把该书签全部变未分组，返回受影响书签数 */
    clearGroup(userId, name) {
      return Number(stmt.clearGroup.run(Date.now(), userId, name).changes) || 0;
    },
    /**
     * v1.4 拖拽排序：数组下标即新 sort_order。
     * 只更新当前用户且存在的 id；别人的/不存在的静默忽略，不计入 updated；重复 id 只取首次下标。
     */
    reorderBookmarks(userId, order) {
      const seen = new Set();
      let updated = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (let index = 0; index < order.length; index += 1) {
          const id = order[index];
          if (seen.has(id)) continue;
          seen.add(id);
          const info = stmt.setSortOrder.run(index, id, userId);
          if (Number(info.changes) > 0) updated += 1;
        }
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* 事务已回滚 */
        }
        throw err;
      }
      return updated;
    },
    /** v1.5 批量操作：删除 / 移动分组 / 追加标签（同事务、严格按 user_id 隔离） */
    batchDeleteBookmarks(userId, ids) {
      const unique = [...new Set(ids)];
      let affected = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const id of unique) {
          const info = stmt.deleteBookmark.run(id, userId);
          if (Number(info.changes) > 0) affected += 1;
        }
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* ignore */
        }
        throw err;
      }
      return affected;
    },
    batchMoveGroup(userId, ids, group) {
      const unique = [...new Set(ids)];
      const now = Date.now();
      let affected = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const id of unique) {
          const info = stmt.setBookmarkGroup.run(group, now, id, userId);
          if (Number(info.changes) > 0) affected += 1;
        }
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* ignore */
        }
        throw err;
      }
      return affected;
    },
    batchAddTags(userId, ids, tagsToAdd) {
      const unique = [...new Set(ids)];
      const now = Date.now();
      let affected = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const id of unique) {
          const row = stmt.bookmarkById.get(id, userId);
          if (!row) continue;
          const existing = parseTagsJson(row.tags);
          const seen = new Set(existing.map((t) => t.toLowerCase()));
          const merged = [...existing];
          let changed = false;
          for (const tag of tagsToAdd) {
            if (merged.length >= 20) break;
            const key = tag.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            merged.push(tag);
            changed = true;
          }
          if (changed) {
            stmt.setBookmarkTags.run(JSON.stringify(merged), now, id, userId);
            affected += 1;
          }
        }
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* ignore */
        }
        throw err;
      }
      return affected;
    },
    /** v1.2：当前内容指纹（写操作与 bootstrap 共用） */
    bookmarkRev(userId) {
      return computeRev(userId);
    },
    /** v1.2 bootstrap 聚合：一次返回首屏所需的全部数据 */
    bootstrap(userId) {
      return {
        items: stmt.listBookmarks.all(userId).map(serializeBookmark),
        tags: listTagsFor(userId),
        groups: listGroupsFor(userId),
        stats: statsFor(userId),
        rev: computeRev(userId),
      };
    },

    /**
     * 批量导入：单事务写入，重复 URL 由唯一索引忽略并计入 skipped。
     * items 已由调用方校验/规范化。
     */
    importBookmarks(userId, items) {
      let imported = 0;
      let skipped = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        const maxRow = stmt.maxSortOrder.get(userId);
        let sortOrder = (maxRow && maxRow.m !== null ? Number(maxRow.m) : -1) + 1;
        for (const item of items) {
          const info = stmt.insertBookmarkIgnore.run(
            userId,
            item.url,
            item.altUrl ?? '',
            item.title,
            item.description,
            JSON.stringify(item.tags ?? []),
            item.group ?? '',
            sortOrder,
            item.isFavorite ? 1 : 0,
            item.createdAt,
            item.createdAt,
          );
          if (Number(info.changes) > 0) {
            imported += 1;
            sortOrder += 1; // 重复/被忽略的条目不吃排序位，保持文件内顺序
          } else {
            skipped += 1;
          }
        }
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* 事务已回滚 */
        }
        throw err;
      }
      return { imported, skipped };
    },

    close() {
      db.close();
    },
  };
}
