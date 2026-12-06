// #97 静态守卫：lib/ 里的 saveIssues( 调用点收口。
// saveIssues 是整表替换写，绕过 upsertIssue 的终态守卫（#94）；常规状态变更必须走 upsertIssue。
// 新增裸调用必须先在 ALLOWED 里加一行 { file, why } 写明理由，否则本测试红。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const LIB = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib');

const ALLOWED = [
  { file: 'studio-store.js', why: '唯一写口的实现本身：saveIssues 内部 saveQueue + upsertIssue 落盘' },
  { file: 'remote-store.js', why: '远端导入/墓碑/publish 快照：整表替换写 seq/tombstones/remote 映射，执行状态原样带回，不改执行状态' },
  { file: 'studio-reconcile.js', why: '启动恢复：只把本进程不可能在跑的孤儿 RUNNING 收回 READY，无并发写入者' },
  { file: 'remote-outbox.js', why: 'demo 构造「本地映射缺失」场景，不写执行状态' },
  { file: 'tools-studio-regress.js', why: 'regress/promote 先落新分配的 seq（否则 upsertIssue 会用旧 seq 覆盖），status 随后由 upsertIssue 写' },
];
const EXEMPT = new Set(ALLOWED.map((entry) => entry.file));

const isCodeLine = (line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line);

function bareCallSites(file) {
  const text = readFileSync(join(LIB, file), 'utf8');
  const hits = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (isCodeLine(line) && /\bsaveIssues\s*\(/.test(line)) hits.push(`${file}:${i + 1}`);
  });
  return hits;
}

test('lib/ 里不允许未经白名单声明的裸 saveIssues 调用（状态写入权收口，#97）', () => {
  const offenders = [];
  for (const file of readdirSync(LIB).filter((f) => f.endsWith('.js'))) {
    if (EXEMPT.has(file)) continue;
    offenders.push(...bareCallSites(file));
  }
  assert.deepEqual(offenders, [], [
    '以下调用点绕过 upsertIssue 终态守卫，必须改走 upsertIssue，',
    '或在 ALLOWED 里补一行 { file, why } 说明为什么它不是执行状态写入：',
    offenders.join('\n'),
  ].join('\n'));
});

test('白名单里的文件也必须是整表替换型写入，不许新增状态写路径（人工对账点）', () => {
  // 白名单不是垃圾桶：每个条目都要有 why，且文件真实存在
  for (const entry of ALLOWED) {
    assert.ok(entry.why?.trim(), `白名单 ${entry.file} 缺 why 理由`);
    assert.ok(existsSync(join(LIB, entry.file)), `白名单文件不存在：${entry.file}`);
  }
});

test('#97 验收：watcher 远端回写不再出现裸 saveIssues(', () => {
  const text = readFileSync(join(LIB, 'watcher.js'), 'utf8');
  const hits = text.split(/\r?\n/).filter(isCodeLine).filter((line) => /\bsaveIssues\s*\(/.test(line));
  assert.deepEqual(hits, [], 'watcher.js 必须全部走 upsertIssue');
});
