// src/version.js — 前端资源指纹（给 Service Worker 当缓存版本号）
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const API_VERSION = '1.2';

function collectFiles(dir, prefix, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue; // 不把隐藏文件算进指纹
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(absolute, relative, out);
    } else if (entry.isFile()) {
      try {
        const stat = fs.statSync(absolute);
        out.push({ relative, size: stat.size, mtimeMs: Math.floor(stat.mtimeMs) });
      } catch {
        /* 文件刚被删除，忽略 */
      }
    }
  }
}

/**
 * public/ 目录聚合指纹：遍历所有文件，对「相对路径 + 大小 + mtime」排序后做 sha256。
 * 每次调用重新计算（public 只有几十个文件，stat 成本可忽略），
 * 这样 `touch public/js/x.js` 后 /api/version 立即变化，无需重启服务，发版即生效。
 */
export function computeAssetsFingerprint(publicDir) {
  const files = [];
  collectFiles(path.resolve(publicDir), '', files);
  files.sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0));
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(`${file.relative}\0${file.size}\0${file.mtimeMs}\n`);
  }
  return hash.digest('base64');
}
