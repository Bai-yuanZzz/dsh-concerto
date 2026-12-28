// test/session-classify.test.mjs — #172 状态机 A 的运行时断言
// （§14.1 三行顺序 + E4 污染 + 入口收敛 + §1 契约形状 + runtime 坏盘不抛 + 心跳根同源）
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';

import {
  BOOT_ID, DEFAULT_FRESH_MS, LIVE_DIR, MARK_READ_ALLOWED, classify, liveFile,
  findDshSessionLog, livenessRoot, logClassify, readLiveEvidence, readSessionEnd, scanClassifyBypass,
} from '../lib/session-classify.js';
import { makeCliExecutor } from '../lib/executor.js';

const blind = { kind: 'cli', async liveness() { return 'unknown'; } };
const now = 1_700_000_000_000;

/** 造一个带 runtime/ 与 .Concerto/ 的临时仓库，可选预写一份 §1 形状的心跳文件。 */
async function scene(live = {}, { boot, brokenRuntime } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'classify-'));
  await mkdir(join(root, '.Concerto'), { recursive: true });
  if (brokenRuntime) {
    // 反证 ③ 的现场：runtime 是普通文件（readdir 会 ENOTDIR）
    await writeFile(join(root, LIVE_DIR), 'not a directory');
  } else {
    await mkdir(join(root, LIVE_DIR), { recursive: true });
    if (Object.keys(live).length) {
      await writeFile(join(root, LIVE_DIR, liveFile('cli', boot ?? BOOT_ID)), JSON.stringify(live));
    }
  }
  return root;
}

test('§14.1 三行顺序：live 每项自带 at 且新鲜 → LIVE；gone 新鲜 → DEAD；两者都没有（崩溃）→ UNKNOWN', async () => {
  const root = await scene({
    live: [{ sid: 'cli-alive', parentId: '', at: now }],
    gone: [{ sid: 'cli-settled', parentId: '', at: now }],
  });
  assert.equal((await classify(blind, 'cli-alive', { root, now })).verdict, 'alive');
  assert.equal((await classify(blind, 'cli-settled', { root, now })).verdict, 'dead');
  // 反例：进程崩了没来得及写 gone —— 缺失不是死亡证据，自动路径不许回收
  assert.equal((await classify(blind, 'cli-crashed', { root, now })).verdict, 'unknown');
});

test('§1 契约：只有顶层 at、live 项没有 at 的文件 ⇒ 恒 stale ⇒ UNKNOWN（读侧只认每项自己的 at）', async () => {
  // 手写文件（不是本仓写者的产出）：写者恒填 parentId=''，但 §1 允许该键带值，读侧不许压平丢弃。
  const root = await scene({ at: now, live: [{ sid: 'cli-1', parentId: 'p-1' }] });
  assert.equal((await classify(blind, 'cli-1', { root, now })).verdict, 'unknown');
  const mine = readLiveEvidence(root, 'cli');
  assert.equal(mine.mine.sessions[0].at, null, 'live 项缺 at 归一化成 null，不猜');
  assert.equal(mine.mine.sessions[0].parentId, 'p-1', 'parentId 原样保留（不再压平丢弃）');
});

test('live 与 gone 同一按条口径：过期的 live 条与过期的 gone 条都降 UNKNOWN，不判死', async () => {
  const root = await scene({
    live: [{ sid: 'cli-old', parentId: '', at: now }],
    gone: [{ sid: 'cli-settled', parentId: '', at: now }],
  });
  const later = now + DEFAULT_FRESH_MS + 1;
  assert.equal((await classify(blind, 'cli-old', { root, now: later })).verdict, 'unknown');
  assert.equal((await classify(blind, 'cli-settled', { root, now: later })).verdict, 'unknown');
});

test('反证 ③：runtime 是普通文件（ENOTDIR）→ 不抛，结构化 UNKNOWN', async () => {
  const root = await scene({}, { brokenRuntime: true });
  const hit = await classify(blind, 'cli-1', { root, now });
  assert.equal(hit.verdict, 'unknown', '判不出 ≠ 抛异常');
  assert.equal(hit.evidence.code, 'E1-unreadable', '读不了心跳目录要留痕，不混同「没有文件」');
  assert.ok(hit.evidence.inputs.length > 0, '证据快照仍然生成');
});

test('bootId 运行时断言：别的进程（含伪造）的 live 文件不作证据，记 E4 且仍是 UNKNOWN', async () => {
  const root = await scene(
    { live: [{ sid: 'cli-forged', parentId: '', at: now }] },
    { boot: 'boot-from-another-process' },
  );
  const hit = await classify(blind, 'cli-forged', { root, now });
  assert.equal(hit.verdict, 'unknown', '伪造文件里的 sid 不许把 UNKNOWN 抬成 alive');
  assert.equal(hit.evidence.code, 'E4');
  // E4 落既有观测通道 tool-gate.log（§12.4：不新开通道）
  logClassify(root, hit.evidence);
  const line = (await readFile(join(root, '.Concerto', 'tool-gate.log'), 'utf8'))
    .split('\n').find((l) => l.includes('\tclassify:unknown\t'));
  assert.ok(line, '判活快照落在 tool-gate.log');
  assert.equal(line.split('\t').length, 8, '与闸观测日志同格式（8 列）');
});

test('E1 写者：CLI 执行器起会话写 live（§1 形状、每项自带 at）、退出写 gone；classify 全程闭环', async () => {
  const root = await mkdtemp(join(tmpdir(), 'classify-writer-'));
  await mkdir(join(root, '.Concerto'), { recursive: true });
  const cli = makeCliExecutor({
    command: process.execPath,
    // 跑 5 秒再退出：留出「活着」的读窗口
    args: ['-e', 'setTimeout(() => {}, 5000)'],
  });
  const exited = new Promise((resolve) => { cli.onEnd(resolve); });
  await cli.start({ childId: 'cli-w1', prompt: '', cwd: root });
  const livePath = join(root, LIVE_DIR, liveFile('cli'));
  const whileRunning = JSON.parse(await readFile(livePath, 'utf8'));
  assert.ok(Array.isArray(whileRunning.live) && whileRunning.live.some((e) => e.sid === 'cli-w1'),
    '写者写出的 live 区含该会话');
  assert.equal(typeof whileRunning.live[0].at, 'number', '每项自带毫秒 at');
  assert.ok(Array.isArray(whileRunning.gone), 'gone 区存在（哪怕为空）');
  // 写者的形状就是读者认的形状：活着 → LIVE
  assert.equal((await classify(blind, 'cli-w1', { root })).verdict, 'alive');
  // kill 之：结算/中止显式写 gone（禁止由「live 里消失」推断 —— 这里走真实退出事件）
  await cli.stop('cli-w1');
  await exited;
  const afterExit = JSON.parse(await readFile(livePath, 'utf8'));
  assert.ok(afterExit.gone.some((e) => e.sid === 'cli-w1'), '退出后 gone 区显式声明');
  assert.ok(!afterExit.live.some((e) => e.sid === 'cli-w1'), 'live 区已清掉');
  assert.equal((await classify(blind, 'cli-w1', { root })).verdict, 'dead', 'gone 显式声明 → DEAD');
});

test('心跳根同源：副本 cwd 写出的心跳落在主仓，读者按主仓读得到（写者 cwd ≠ 读者 root）', async () => {
  // 真实派单布局：主仓 repo/，副本 repo/.Concerto/worktrees/issue-1/（副本自带 .Concerto/）。
  // 旧实现从 cwd 往上找第一个带 .Concerto 的目录 ⇒ 落副本；读者按主仓读 ⇒ 恒 UNKNOWN。
  const root = await mkdtemp(join(tmpdir(), 'classify-layout-'));
  const worktree = join(root, '.Concerto', 'worktrees', 'issue-1');
  await mkdir(join(worktree, '.Concerto'), { recursive: true });
  const cli = makeCliExecutor({ command: process.execPath, args: ['-e', 'setTimeout(() => {}, 5000)'] });
  const exited = new Promise((resolve) => { cli.onEnd(resolve); });
  await cli.start({ childId: 'cli-wt', prompt: '', cwd: worktree });

  const inRepo = join(root, LIVE_DIR, liveFile('cli'));
  const inCopy = join(worktree, LIVE_DIR, liveFile('cli'));
  assert.ok(await readFile(inRepo, 'utf8'), '心跳落在主仓（写者剥回主仓根）');
  await assert.rejects(readFile(inCopy, 'utf8'), '副本里不再产生心跳文件（否则 DIRTY_COPY 拒合自己的单）');
  assert.equal(join(livenessRoot(worktree), LIVE_DIR), join(livenessRoot(root), LIVE_DIR), '读写两侧落点同一个');
  // 读者从两个方向都得出同一个 LIVE（root 传主仓、cwd 传副本都对）
  assert.equal((await classify(blind, 'cli-wt', { root })).verdict, 'alive', '按主仓读 → LIVE');
  assert.equal((await classify(blind, 'cli-wt', { root: worktree })).verdict, 'alive', '按副本读也归一 → LIVE');
  await cli.stop('cli-wt');
  await exited;
});

test('心跳目录在 .gitignore 覆盖范围内：LIVE_DIR 必须落在 .Concerto/ 下，否则副本被自己的心跳弄脏', async () => {
  assert.ok(LIVE_DIR.startsWith('.Concerto/'), `LIVE_DIR=${LIVE_DIR} 必须在 .Concerto/ 下`);
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
  const ignore = await readFile(join(repoRoot, '.gitignore'), 'utf8');
  const covers = ignore.split('\n').map((l) => l.trim())
    .some((l) => l === '.Concerto/' || l === '**/.Concerto/');
  assert.ok(covers, '.gitignore 必须忽略 .Concerto/（心跳在其中才不会被 git status 看见）');
});

test('入口收敛：lib/**（含 adapters 子目录）里判活只有一个读口，读 marks 只许白名单模块', async () => {
  const libDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib');
  assert.deepEqual(await scanClassifyBypass(libDir), [], '真实 lib 干净');
  // 反证：塞一个读 marks 的文件进临时 lib，闸必须红（证明它真能红，不是空闸）
  const fakeLib = await mkdtemp(join(tmpdir(), 'classify-gate-'));
  const adapters = join(fakeLib, 'adapters');
  await mkdir(adapters, { recursive: true });
  await writeFile(join(adapters, 'cli.js'), 'export function boot() { return readMarksFile(); }\n');
  const offenders = await scanClassifyBypass(fakeLib);
  assert.ok(offenders.some((o) => o === 'adapters/cli.js:readMarksFile'),
    `白名单外读 marks 必须红：${JSON.stringify(offenders)}`);
});

test('MARK_READ_ALLOWED 白名单只含判活入口与记账写入/归属模块', () => {
  assert.deepEqual(Object.keys(MARK_READ_ALLOWED).sort(), ['session-classify.js', 'session-roles.js']);
});

test('明文 session.v4.jsonl 兜底：findDshSessionLog 命中且 readSessionEnd 可读；同 sid 的 zstd 跨 workspace 优先于明文', async () => {
  const root = await mkdtemp(join(tmpdir(), 'classify-plain-'));
  const body = [
    { seq: 1, type: 'turn/start' },
    { seq: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ].map((e) => JSON.stringify(e)).join('\n') + '\n';

  // ws-a 的明文日志先被扫到，但同 sid 在 ws-b 有可读 zstd 日志 → 必须选 zstd
  const sid = 'dsh-plain';
  await mkdir(join(root, 'ws-a', sid), { recursive: true });
  await writeFile(join(root, 'ws-a', sid, 'session.v4.jsonl'), body);
  await mkdir(join(root, 'ws-b', `session-${sid}`), { recursive: true });
  const zstdLog = join(root, 'ws-b', `session-${sid}`, 'session.v4.jsonl.zstd');
  await writeFile(zstdLog, zstdCompressSync(Buffer.from(body)));
  assert.equal(findDshSessionLog(sid, { sessionRoot: root }), zstdLog, 'zstd 优先于明文（不被先扫到的明文遮蔽）');

  // 只有明文日志：find 命中明文，readSessionEnd 按普通文本解析 → settled
  const plainOnly = 'dsh-plain-only';
  await mkdir(join(root, 'ws-a', `session-${plainOnly}`), { recursive: true });
  const plainLog = join(root, 'ws-a', `session-${plainOnly}`, 'session.v4.jsonl');
  await writeFile(plainLog, body);
  assert.equal(findDshSessionLog(plainOnly, { sessionRoot: root }), plainLog);
  const end = readSessionEnd(plainOnly, { sessionRoot: root });
  assert.equal(end.kind, 'settled', '明文日志可读出结算式结束');
  assert.equal(end.file, plainLog);
});

test('findDshSessionLog 拒绝路径穿越/非法 sid：分隔符、..、绝对路径、盘符都返回空串；正常 sid 回归', async () => {
  const root = await mkdtemp(join(tmpdir(), 'classify-traversal-'));
  const home = join(root, 'home');
  const sid = 'good-sid-318';
  await mkdir(join(home, 'sessions', 'ws', `session-${sid}`), { recursive: true });
  const goodLog = join(home, 'sessions', 'ws', `session-${sid}`, 'session.v4.jsonl');
  await writeFile(goodLog, `${JSON.stringify({ seq: 1, type: 'turn/start' })}\n`);
  // 旧实现下 ../../../outside 会从 home/sessions/ws 逃到 root/outside
  await mkdir(join(root, 'outside'), { recursive: true });
  await writeFile(join(root, 'outside', 'session.v4.jsonl'), `${JSON.stringify({ seq: 1, type: 'turn/start' })}\n`);
  const opts = { sessionRoot: join(home, 'sessions') };
  for (const bad of ['../../../outside', '..\\..\\..\\outside', '..', '.', 'a/b', 'a\\b', join(root, 'outside'), 'C:\\outside']) {
    assert.equal(findDshSessionLog(bad, opts), '', `非法 sid 必须拒绝：${bad}`);
  }
  assert.equal(findDshSessionLog(sid, opts), goodLog, '正常 sid 仍能定位');
  assert.equal(findDshSessionLog('', opts), '');
});
