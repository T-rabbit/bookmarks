// 前端 XSS 静态审查（不需要后端，扫描 public/ 的危险渲染 sink）
// 结论会写进 tests/REPORT.md 第 7 条。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { PUBLIC_DIR } from './lib/harness.mjs';

const EXT = new Set(['.js', '.mjs', '.html', '.htm']);

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('_')) continue; // 跳过 _mock/_selfcheck 等前端自测文件
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...walk(p));
    else if (EXT.has(name.slice(name.lastIndexOf('.')))) out.push(p);
  }
  return out;
}

/** 粗略去掉行注释/块注释，减少误报 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (m, p1) => p1 + ' '.repeat(m.length - p1.length));
}

const DANGEROUS = [
  { re: /\.innerHTML\s*=/g, sink: 'innerHTML=' },
  { re: /\.outerHTML\s*=/g, sink: 'outerHTML=' },
  { re: /insertAdjacentHTML\s*\(/g, sink: 'insertAdjacentHTML(' },
  { re: /document\.write(ln)?\s*\(/g, sink: 'document.write(' },
  { re: /\beval\s*\(/g, sink: 'eval(' },
  { re: /new\s+Function\s*\(/g, sink: 'new Function(' },
  { re: /dangerouslySetInnerHTML/g, sink: 'dangerouslySetInnerHTML' },
];

const USER_DATA = /\$\{[^}]*(title|url|desc|tag|name|host|favicon|user|item|bm)/i;
const USER_DATA_CONCAT = /(title|url|description|tags?|host|favicon)\b/i;

const FRONTEND_READY = existsSync(PUBLIC_DIR) && walk(PUBLIC_DIR).some((f) => /(?:^|\/)app\.js$/.test(f));

test('13 前端渲染安全：public/ 无 innerHTML 拼接用户数据的 sink', { skip: FRONTEND_READY ? false : 'public/app.js 尚未提交（前端未就绪），静态审查待运行' }, async () => {
  const files = walk(PUBLIC_DIR);
  assert.ok(files.length > 0, 'public/ 目录为空');
  const findings = [];
  for (const f of files) {
    const raw = readFileSync(f, 'utf8');
    const src = stripComments(raw);
    const lines = src.split('\n');
    lines.forEach((line, i) => {
      for (const { re, sink } of DANGEROUS) {
        re.lastIndex = 0;
        if (re.test(line)) {
          const window = lines.slice(i, i + 6).join('\n');
          const highRisk = USER_DATA.test(window) || (USER_DATA_CONCAT.test(window) && /[+`]/.test(window));
          findings.push({
            file: relative(PUBLIC_DIR, f),
            line: i + 1,
            sink,
            highRisk,
            code: line.trim().slice(0, 160),
          });
        }
      }
    });
  }

  const high = findings.filter((f) => f.highRisk);
  if (findings.length) {
    console.log('   —— 静态审查发现的 HTML sink ——');
    for (const f of findings) {
      console.log(`   ${f.highRisk ? 'HIGH' : 'info'}  ${f.file}:${f.line}  ${f.sink}  ${f.code}`);
    }
  } else {
    console.log('   —— 未发现 innerHTML/insertAdjacentHTML/document.write/eval 等 sink ——');
  }
  assert.deepEqual(
    high.map((f) => `${f.file}:${f.line} ${f.sink} ${f.code}`),
    [],
    '存在把用户数据拼进 innerHTML 的高风险写法（应用 textContent / createElement）',
  );

  // 显式确认渲染路径用的是 textContent（有则更强）
  const appLike = files.filter((f) => /app\.js$|index\.html$/.test(f));
  const usesTextContent = appLike.some((f) => /textContent\s*=/.test(readFileSync(f, 'utf8')));
  console.log(`   —— 渲染主文件是否使用 textContent：${usesTextContent ? '是' : '未发现'}`);
});
