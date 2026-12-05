#!/usr/bin/env node
// tools/users.js — 列出所有用户（id / 用户名 / 注册时间 / 书签数），不打印任何密码信息
import { DEFAULT_DATA_DIR, fail, formatTime, openStore, printTable } from './cli-utils.js';

const USAGE = `  node tools/users.js

环境变量：DATA_DIR（默认 ${DEFAULT_DATA_DIR}）`;

if (process.argv.length > 2) fail('该命令不接受参数', USAGE);

const store = openStore();
try {
  const users = store.listUsers();
  if (users.length === 0) {
    console.log('还没有任何用户。');
  } else {
    printTable(
      ['ID', '用户名', '注册时间', '书签数'],
      users.map((user) => [user.id, user.name, formatTime(user.createdAt), user.bookmarkCount]),
    );
    console.log(`\n共 ${users.length} 个用户`);
  }
} finally {
  store.close();
}
