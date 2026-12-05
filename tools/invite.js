#!/usr/bin/env node
// tools/invite.js — 生成 / 查看邀请码（零依赖，服务运行时也可安全执行）
import { DEFAULT_DATA_DIR, fail, formatTime, openStore, printTable } from './cli-utils.js';

const USAGE = `  node tools/invite.js                     生成 1 个邀请码
  node tools/invite.js --count 3           一次生成 3 个
  node tools/invite.js --note "给老王"     生成并写备注
  node tools/invite.js --list              查看全部邀请码（码/状态/备注/时间）

环境变量：DATA_DIR（默认 ${DEFAULT_DATA_DIR}）`;

function parseArgs(argv) {
  const options = { help: false, list: false, count: 1, note: '' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--list') {
      options.list = true;
    } else if (arg === '--count' || arg.startsWith('--count=')) {
      const value = arg.startsWith('--count=') ? arg.slice('--count='.length) : argv[++index];
      const count = Number(value);
      if (!Number.isInteger(count) || count < 1 || count > 100) fail('--count 需要 1–100 的整数', USAGE);
      options.count = count;
    } else if (arg === '--note' || arg.startsWith('--note=')) {
      const value = arg.startsWith('--note=') ? arg.slice('--note='.length) : argv[++index];
      if (value === undefined) fail('--note 缺少参数', USAGE);
      options.note = value;
    } else {
      fail(`未知参数：${arg}`, USAGE);
    }
  }
  if ([...options.note].length > 200) fail('--note 最长 200 个字符', USAGE);
  return options;
}

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  console.log(`用法：\n${USAGE}`);
  process.exit(0);
}

const store = openStore();
try {
  if (options.list) {
    const invites = store.listInvites();
    if (invites.length === 0) {
      console.log('还没有邀请码。用 node tools/invite.js 生成一个。');
    } else {
      printTable(
        ['邀请码', '状态', '备注', '创建时间', '使用者'],
        invites.map((invite) => [
          invite.code,
          invite.usedBy ? '已使用' : '未使用',
          invite.note || '-',
          formatTime(invite.createdAt),
          invite.usedBy ? `uid=${invite.usedBy} @ ${formatTime(invite.usedAt)}` : '-',
        ]),
      );
      const unused = invites.filter((invite) => !invite.usedBy).length;
      console.log(`\n共 ${invites.length} 个邀请码（未使用 ${unused} 个）`);
    }
  } else {
    for (let index = 0; index < options.count; index += 1) {
      const invite = store.createInvite({ createdBy: null, note: options.note });
      console.log(invite.code); // 只输出码本身，方便脚本抓取
    }
  }
} finally {
  store.close();
}
