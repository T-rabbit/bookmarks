#!/usr/bin/env node
// 造一个 v1.2 结构的旧库（bookmarks 无 group_name），用于复现/验证 v1.3 迁移。
// 用法：
//   node tests/make-v12-db.mjs [目标目录=/tmp/qa-legacy-v12]
// 然后用它起服务验证迁移：
//   PORT=8097 DATA_DIR=<目标目录> CONFIG_FILE=<目标目录>/config.json node server.js
// 输出含：旧会话 Cookie、用户名/密码、旧书签 id —— 可直接 curl 验证旧会话还能用。
import { createV12Database } from './lib/legacy-db.mjs';

const dir = process.argv[2] || '/tmp/qa-legacy-v12';
try {
  const info = createV12Database(dir);
  console.log(`已生成 v1.2 结构旧库：${dir}/app.db`);
  console.log(`用户名：${info.name}`);
  console.log(`密码：${info.pass}`);
  console.log(`旧会话 Cookie：bm_session=${info.token}`);
  console.log(`旧书签 id：${info.bookmarkIds.join(', ')}`);
  console.log(`旧邀请码：${info.inviteCodes.join(', ')}`);
  console.log('\n验证迁移：');
  console.log(`  PORT=8097 DATA_DIR=${dir} CONFIG_FILE=${dir}/config.json node server.js &`);
  console.log(`  curl -s -b 'bm_session=${info.token}' localhost:8097/api/bookmarks | head -c 500`);
  process.exit(0);
} catch (err) {
  console.error(`生成失败：${err.message}`);
  process.exit(1);
}
