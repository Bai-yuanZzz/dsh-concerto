/**
 * #318 记忆块接线：结算触发自动投影（plain/zstd/坏尾帧/缺日志/损坏日志）+ code_memory query 懒迁移。
 * 只跑：node --test --test-isolation=none test/memory-blocks-wiring.test.mjs
 */
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { runCommand } from '../lib/runner.js';
import { prepareIssue } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { clearMarks, markChild } from '../lib/session-roles.js';
import { createChildEnd } from '../lib/index-child-end.js';
import { resolveArchiveRoot } from '../lib/memory-blocks.js';
import { loadArchive, queryMemoryBlocks, readEventBySeq } from '../lib/memory-blocks-read.js';
import { projectHostSessionLog, readSessionLog, rebuild, sessionProjectionNeeded, writeProjection } from '../lib/memory-blocks-store.js';
import { createTools } from '../lib/tools.js';
import { realpathNative } from '../lib/path-canonical.js';

const SECRET = '机密正文_绝不落盘_318w';

async function withEnv(key, value, fn) {
  const before = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try { return await fn(); } finally {
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
  }
}

async function makeRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'cs-mem-wiring-'));
  // gate: safe dir 由上一行 mkdtempSync 现建，其余是写死字面量
  const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  writeFileSync(path.join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(path.join(dir, 'README.md'), 'BASE\n');
  // gate: safe dir 由本函数 mkdtempSync 现建，命令字符串是写死字面量
  const add = await runCommand(`git -C "${dir}" add -A`, { cwd: dir, timeoutMs: 60000 });
  assert.equal(add.code, 0, add.stderr);
  // gate: safe dir 由本函数 mkdtempSync 现建，命令字符串是写死字面量
  const commit = await runCommand(`git -C "${dir}" -c user.name=t -c user.email=t@t commit -q -m base`, { cwd: dir, timeoutMs: 60000 });
  assert.equal(commit.code, 0, commit.stderr);
  return dir;
}

function writeSessionLog(home, sid, events, { zstd = false, tailHalfFrame = false, raw } = {}) {
  const dir = path.join(home, 'sessions', 'ws-mem', `session-${sid}`);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, zstd ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl');
  if (raw !== undefined) {
    writeFileSync(file, raw);
    return file;
  }
  const jsonl = `${events.map((e) => JSON.stringify(e)).join('\n')}\n`;
  if (!zstd) {
    writeFileSync(file, jsonl, 'utf8');
    return file;
  }
  const frame = zlib.zstdCompressSync(Buffer.from(jsonl, 'utf8'));
  if (tailHalfFrame) {
    const half = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ seq: 99, ts: '2026-12-15T10:00:09.000Z', type: 'user/message', issue: '318', sid: 's-1', data: { message: { content: [{ type: 'text', text: '半帧' }] } } })}\n`, 'utf8')).subarray(0, 8);
    writeFileSync(file, Buffer.concat([frame, half]));
  } else {
    writeFileSync(file, frame);
  }
  return file;
}

function hostEvents() {
  return [
    { seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', issue: '318', sid: 's-1', terms: ['auto'], data: { message: { content: [{ type: 'text', text: SECRET }] } } },
    { seq: 2, ts: '2026-12-15T10:00:01.000Z', type: 'assistant/message', issue: '318', sid: 's-1', data: { message: { content: [{ type: 'text', text: `答 ${SECRET}` }] } } },
  ];
}

function workerHarness(dir, worktree, issueId, workerId, logs = []) {
  return createChildEnd({
    ctx: {
      get: () => undefined,
      logger: {
        info: (m) => logs.push({ level: 'info', m: String(m) }),
        debug: () => {},
        warn: (m) => logs.push({ level: 'warn', m: String(m) }),
      },
    },
    config: { autoMerge: false },
    CONCERTO_CHILDREN: new Map([[workerId, { dir, issueIds: [issueId], sessionId: workerId }]]),
    trackConcertoChild: () => {},
    executorFor: () => ({ adapter: 'fake', caps: {}, start: async () => ({}), send: async () => {}, list: async () => [], isLive: () => false }),
    makeMemoryFor: () => (async () => ''),
    autoMergeAfterPass: async () => {},
    writeBackIssue: async () => ({}),
  });
}

async function seedWorkerIssue(dir, issueId) {
  const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const workerId = `w-${issueId}`;
  markChild(workerId, { role: 'worker', issue: issueId, repo: dir, worktree: prepared.worktree });
  await upsertIssue(dir, {
    id: issueId, title: 't', folders: ['src'], status: 'RUNNING', worktree: prepared.worktree,
    childId: workerId, role: 'worker',
  });
  return { workerId, worktree: prepared.worktree };
}

test('① 结算自动投影：plain 宿主日志落进 archive/index（I1 无正文）、重复触发幂等、副本 cwd 与主仓读侧同根', async () => {
  const dir = await makeRepo();
  const home = mkdtempSync(path.join(tmpdir(), 'cs-mem-wiring-home-'));
  const issueId = '31801';
  try {
    const { workerId, worktree } = await seedWorkerIssue(dir, issueId);
    const logPath = writeSessionLog(home, workerId, hostEvents());
    await withEnv('DSH_HOME', home, async () => {
      const logs = [];
      const { handleChildEnd } = workerHarness(dir, worktree, issueId, workerId, logs);
      await handleChildEnd({ childId: workerId, lastAssistantMessage: '实现完成，单测全绿，无遗留。', stopReason: 'completed' });
      const row = await getIssue(dir, issueId);
      assert.equal(row.status, 'REVIEW', `结算应落 REVIEW，实际 ${row.status}`);
      const archiveRoot = resolveArchiveRoot(dir);
      assert.equal(existsSync(path.join(archiveRoot, 'index.jsonl')), true, '结算后 archive/index.jsonl 应存在');
      const loaded = loadArchive(dir);
      assert.ok(loaded.index.some((e) => path.resolve(e.logPath).replace(/\\/g, '/') === path.resolve(logPath).replace(/\\/g, '/')), '索引含结算会话 logPath');
      const firstIndex = readFileSync(path.join(archiveRoot, 'index.jsonl'), 'utf8');
      const firstBlock = readFileSync(path.resolve(archiveRoot, loaded.blocks[0].path), 'utf8');
      assert.equal(firstIndex.includes(SECRET) || firstBlock.includes(SECRET), false, 'I1：archive 不含正文');

      // 重复触发幂等（同 logPath 再投影逐字节一致、不追加重复行）
      const res1 = projectHostSessionLog(dir, workerId);
      const indexAfter1 = readFileSync(path.join(archiveRoot, 'index.jsonl'), 'utf8');
      const res2 = projectHostSessionLog(dir, workerId);
      assert.equal(res1.logPath, res2.logPath);
      assert.equal(readFileSync(path.join(archiveRoot, 'index.jsonl'), 'utf8'), indexAfter1, '重复触发索引逐字节一致');
      assert.equal(readFileSync(path.resolve(archiveRoot, loaded.blocks[0].path), 'utf8'), firstBlock, '块文件幂等');
      assert.equal(sessionProjectionNeeded(dir, logPath), false, '投影后未过期');

      // 写侧在副本 cwd、读侧主仓 root 仍同根
      assert.equal(realpathNative(resolveArchiveRoot(worktree)), realpathNative(archiveRoot), 'worktree cwd 剪回主仓同根');
      const fromCopy = projectHostSessionLog(worktree, workerId);
      assert.equal(realpathNative(fromCopy.root), realpathNative(archiveRoot), '副本 cwd 写侧落主仓 archive');
      const q = queryMemoryBlocks(dir, { q: 'auto' });
      const qFromCopy = queryMemoryBlocks(worktree, { q: 'auto' });
      assert.equal(q.layer, 'L1');
      assert.deepEqual(qFromCopy.hits.map((h) => h.seq), q.hits.map((h) => h.seq), '读写两侧同根同命中');
    });
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('② 结算自动投影：zstd 多帧半写尾帧只投影完整帧；无日志不报错；损坏日志只告警不阻断结算', async () => {
  const dir = await makeRepo();
  const home = mkdtempSync(path.join(tmpdir(), 'cs-mem-wiring-home-'));
  try {
    async function settle(issueId, prepareLog, expectStatus) {
      const { workerId, worktree } = await seedWorkerIssue(dir, issueId);
      prepareLog(workerId);
      const logs = [];
      const { handleChildEnd } = workerHarness(dir, worktree, issueId, workerId, logs);
      await handleChildEnd({ childId: workerId, lastAssistantMessage: '实现完成，单测全绿，无遗留。', stopReason: 'completed' });
      const row = await getIssue(dir, issueId);
      assert.equal(row.status, expectStatus, `#${issueId} 结算状态 ${row.status}（logs=${logs.map((x) => x.m).join('|')}）`);
      return { workerId, logs };
    }

    await withEnv('DSH_HOME', home, async () => {
      // zstd 多帧 + 半写尾帧
      const z = await settle('31802', (sid) => {
        assert.equal(typeof zlib.zstdCompressSync, 'function', 'Node 需支持 zstd');
        writeSessionLog(home, sid, hostEvents(), { zstd: true, tailHalfFrame: true });
      }, 'REVIEW');
      assert.equal(readSessionLog(path.join(home, 'sessions', 'ws-mem', `session-${z.workerId}`, 'session.v4.jsonl.zstd')).some((e) => e.seq === 1), true);
      const loaded = loadArchive(dir);
      assert.ok(loaded.index.some((e) => String(e.logPath ?? '').includes(`session-${z.workerId}`)), 'zstd 会话已投影');

      // 无日志：缺日志不是错误，不阻断结算，不告警
      const none = await settle('31803', () => {}, 'REVIEW');
      assert.equal(none.logs.some((x) => x.m.includes('自动投影失败')), false, '缺日志不算失败');

      // 损坏日志：只告警，不阻断结算
      const bad = await settle('31804', (sid) => {
        writeSessionLog(home, sid, [], { raw: Buffer.from('not-a-zstd-frame-garbage'), zstd: true });
      }, 'REVIEW');
      assert.ok(bad.logs.some((x) => x.level === 'warn' && x.m.includes('记忆块自动投影失败')), '损坏日志必须留告警');
    });
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('③ query 懒迁移：显式 sid / 当前会话 sid 首次查询补投影，再查不重复污染，不扫无关日志', async () => {
  const main = mkdtempSync(path.join(tmpdir(), 'cs-mem-wiring-lazy-'));
  const home = mkdtempSync(path.join(tmpdir(), 'cs-mem-wiring-home-'));
  try {
    const events = [
      { seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', issue: '318', sid: 's-lazy', terms: ['lazyterm'], data: { message: { content: [{ type: 'text', text: 'lazy 正文' }] } } },
      { seq: 2, ts: '2026-12-15T10:00:01.000Z', type: 'assistant/message', issue: '318', sid: 's-lazy', terms: ['lazyterm'], data: { message: { content: [{ type: 'text', text: '答 lazy' }] } } },
    ];
    const lazyLog = writeSessionLog(home, 's-lazy', events, { zstd: true });
    const otherLog = writeSessionLog(home, 's-other', [
      { seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', issue: '318', sid: 's-other', terms: ['otherterm'], data: { message: { content: [{ type: 'text', text: 'other 正文' }] } } },
    ]);

    await withEnv('DSH_HOME', home, async () => {
      const tools = createTools({ workDir: () => main, isAuthorizedWorkspace: () => true });
      const mem = tools.tools.find((x) => x.name === 'code_memory');
      const run = async (args, exec = {}) => String((await mem.execute({ action: 'query', ...args }, exec)).report ?? '');

      const first = await run({ q: 'lazyterm', sid: 's-lazy' });
      assert.match(first, /layer: L1/);
      assert.match(first, /块索引/);
      assert.ok(first.includes('lazyterm'), '懒迁移后命中');
      const archiveRoot = resolveArchiveRoot(main);
      const idx1 = readFileSync(path.join(archiveRoot, 'index.jsonl'), 'utf8');
      const loaded1 = loadArchive(main);
      const norm = (p) => path.resolve(p).replace(/\\/g, '/');
      assert.ok(loaded1.index.some((e) => norm(e.logPath) === norm(lazyLog)), '索引含显式 sid 的 logPath');
      assert.equal(loaded1.index.some((e) => norm(e.logPath) === norm(otherLog)), false, '无关会话日志不被扫描/投影');

      const second = await run({ q: 'lazyterm', sid: 's-lazy' });
      assert.ok(second.includes('lazyterm'));
      assert.equal(readFileSync(path.join(archiveRoot, 'index.jsonl'), 'utf8'), idx1, '再次查询不重复污染索引');

      // 当前会话 sid（exec.agent.session.header.id）也能触发懒迁移
      writeSessionLog(home, 's-cur', [
        { seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', issue: '318', sid: 's-cur', terms: ['curterm'], data: { message: { content: [{ type: 'text', text: 'cur 正文' }] } } },
      ]);
      const cur = await run({ q: 'curterm' }, { agent: { session: { header: { id: 's-cur' } } } });
      assert.match(cur, /layer: L1/);
      assert.ok(cur.includes('curterm'), '当前会话 sid 懒迁移后命中');
    });
  } finally {
    rmSync(main, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('④ 懒迁移过期刷新与降级：日志更新重投影；坏日志/坏索引不把查询打崩，显式 L0 + warning', async () => {
  const main = mkdtempSync(path.join(tmpdir(), 'cs-mem-wiring-degrade-'));
  const home = mkdtempSync(path.join(tmpdir(), 'cs-mem-wiring-home-'));
  try {
    const mk = (seq, term) => ({ seq, ts: `2026-12-15T10:00:0${seq}.000Z`, type: 'user/message', issue: '318', sid: 's-stale', terms: [term], data: { message: { content: [{ type: 'text', text: term }] } } });
    const log = writeSessionLog(home, 's-stale', [mk(1, 'firstterm')]);
    await withEnv('DSH_HOME', home, async () => {
      const tools = createTools({ workDir: () => main, isAuthorizedWorkspace: () => true });
      const mem = tools.tools.find((x) => x.name === 'code_memory');
      const run = async (args) => String((await mem.execute({ action: 'query', ...args }, {})).report ?? '');
      const r1 = await run({ q: 'firstterm', sid: 's-stale' });
      assert.match(r1, /layer: L1/);
      // 日志追加事件且 mtime 新于索引 → 下次 query 自动补投影
      await new Promise((r) => setTimeout(r, 20));
      writeSessionLog(home, 's-stale', [mk(1, 'firstterm'), mk(2, 'secondterm')]);
      const r2 = await run({ q: 'secondterm', sid: 's-stale' });
      assert.match(r2, /layer: L1/);
      assert.ok(r2.includes('secondterm'), '过期索引已自动刷新');
      assert.equal(sessionProjectionNeeded(main, log), false);

      // 坏日志：降级到 L0（显式 degraded + warning），不抛
      const badLog = writeSessionLog(home, 's-bad', [], { raw: Buffer.from('bad-zstd-bytes'), zstd: true });
      assert.ok(badLog);
      const bad = await run({ q: 'whatever', sid: 's-bad' });
      assert.match(bad, /layer: L0/);
      assert.match(bad, /degraded: "L0 only"/);
      assert.match(bad, /宿主日志自动投影失败/, '坏日志给出 warning');

      // 坏索引：不把查询打崩，降级 L0 + warning
      const idxPath = path.join(resolveArchiveRoot(main), 'index.jsonl');
      writeFileSync(idxPath, '{broken json\n', 'utf8');
      const broken = await run({ q: 'firstterm', sid: 's-stale' });
      assert.match(broken, /layer: L0/);
      assert.match(broken, /degraded: "L0 only"/);
      assert.match(broken, /块索引不可用|宿主日志自动投影失败/, '坏索引给出 warning');
    });
  } finally {
    rmSync(main, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('⑤ 反证：结算调用点接线自动投影、query 接线懒迁移与 seq 回取（源码断言）', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const childEnd = readFileSync(path.join(root, 'lib/index-child-end.js'), 'utf8');
  const tools = readFileSync(path.join(root, 'lib/tools-memory.js'), 'utf8');
  const read = readFileSync(path.join(root, 'lib/memory-blocks-read.js'), 'utf8');
  assert.match(childEnd, /projectHostSessionLog\(/);
  assert.match(tools, /ensureSessionProjection\(/);
  assert.match(tools, /readEventBySeq\(/);
  assert.match(read, /export function readEventBySeq\(/);
});


test('⑥ 仅元数据日志的懒迁移不重投影：query 首次投影登记水位，再次 query 不重写索引，seq+meta:true 可回取', async () => {
  const main = mkdtempSync(path.join(tmpdir(), 'cs-mem-wiring-metaonly-'));
  const home = mkdtempSync(path.join(tmpdir(), 'cs-mem-wiring-home-'));
  try {
    const sid = 's-metaonly';
    const events = [
      { seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'system/message', issue: '318', sid, data: { message: { content: [{ type: 'text', text: 'SYSTEM_META_LAZY' }] } } },
    ];
    const log = writeSessionLog(home, sid, events);
    await withEnv('DSH_HOME', home, async () => {
      const tools = createTools({ workDir: () => main, isAuthorizedWorkspace: () => true });
      const mem = tools.tools.find((x) => x.name === 'code_memory');
      const run = async (args) => String((await mem.execute({ action: 'query', ...args }, {})).report ?? '');

      await run({ q: 'nothing', sid });
      const root = resolveArchiveRoot(main);
      const idxPath = path.join(root, 'index.jsonl');
      assert.equal(existsSync(idxPath), true, '首次 query 懒迁移建出 index.jsonl');
      const stateBefore = readFileSync(path.join(root, '.projection-state.json'), 'utf8');
      assert.equal(sessionProjectionNeeded(main, log), false, '仅元数据日志投影后判最新');
      const mtimeBefore = statSync(idxPath).mtimeMs;
      await new Promise((r) => setTimeout(r, 30));
      await run({ q: 'nothing', sid });
      assert.equal(statSync(idxPath).mtimeMs, mtimeBefore, '再次 query 不再重写 index（不重复投影）');
      assert.equal(readFileSync(path.join(root, '.projection-state.json'), 'utf8'), stateBefore, '水位不变');

      const meta = await run({ seq: 1, meta: true, sid });
      assert.match(meta, /SYSTEM_META_LAZY/, '仅元数据日志 seq+meta:true 可回取原文');
    });
  } finally {
    rmSync(main, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('⑦ headerless 日志落 session-<sid> 目录：显式 sid 回取与定位 sid 对齐（旧归档别名 + 新投影显式 sid）', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cs-mem-wiring-home-'));
  const oldMain = mkdtempSync(path.join(tmpdir(), 'cs-mem-wiring-alias-old-'));
  const newMain = mkdtempSync(path.join(tmpdir(), 'cs-mem-wiring-alias-new-'));
  try {
    const events = [
      { seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', terms: ['alias'], data: { message: { content: [{ type: 'text', text: 'HEADERLESS_318' }] } } },
    ];
    const log = writeSessionLog(home, 'foo', events); // 目录 session-foo，事件无 sid/session 头
    await withEnv('DSH_HOME', home, async () => {
      // 旧归档：投影时没有显式 sid，目录兜底把 sid 记成 session-foo
      writeProjection(oldMain, events, { logPath: log });
      const oldIdx = readFileSync(path.join(resolveArchiveRoot(oldMain), 'index.jsonl'), 'utf8');
      assert.ok(oldIdx.includes('"session-foo"'), '旧归档按目录兜底登记 session-foo');
      // 直接读层（不带 logPath）也要按目录别名对齐，而非只在 tools 带 logPath 时生效。
      const direct = readEventBySeq(oldMain, { seq: 1, sid: 'foo' });
      assert.equal(direct.ok, true, `旧归档直接回取应成功：${JSON.stringify(direct)}`);
      assert.equal(direct.sid, 'foo');
      assert.ok(String(direct.text).includes('HEADERLESS_318'));
      const toolsOld = createTools({ workDir: () => oldMain, isAuthorizedWorkspace: () => true }).tools.find((x) => x.name === 'code_memory');
      const oldRep = String((await toolsOld.execute({ action: 'query', seq: 1, sid: 'foo' }, {})).report ?? '');
      assert.ok(oldRep.includes('HEADERLESS_318'), `旧归档显式 sid:foo 可回取：${oldRep}`);
      assert.match(oldRep, /sid: foo/);
      assert.ok(!/SEQ_NOT_FOUND/.test(oldRep));

      // 新懒迁移：显式 sid 投影优先，索引 sid 标签为 foo
      const toolsNew = createTools({ workDir: () => newMain, isAuthorizedWorkspace: () => true }).tools.find((x) => x.name === 'code_memory');
      const newRep = String((await toolsNew.execute({ action: 'query', seq: 1, sid: 'foo' }, {})).report ?? '');
      assert.ok(newRep.includes('HEADERLESS_318'), `新投影显式 sid:foo 可回取：${newRep}`);
      assert.match(newRep, /sid: foo/);
      const newIdx = readFileSync(path.join(resolveArchiveRoot(newMain), 'index.jsonl'), 'utf8');
      assert.ok(newIdx.includes('"foo"') && !newIdx.includes('"session-foo"'), `新投影 sid 与定位 sid 对齐：${newIdx}`);
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(oldMain, { recursive: true, force: true });
    rmSync(newMain, { recursive: true, force: true });
  }
});


test('⑧ 索引自愈：index.jsonl 清空 / rm blocks+rebuild 后 sessionProjectionNeeded=true，query 自动重投影恢复 L1，重复投影幂等', async () => {
  const main = mkdtempSync(path.join(tmpdir(), 'cs-mem-wiring-heal-'));
  const home = mkdtempSync(path.join(tmpdir(), 'cs-mem-wiring-home-'));
  try {
    const sid = 's-heal';
    const events = [
      { seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', issue: '318', sid, terms: ['healterm'], data: { message: { content: [{ type: 'text', text: 'heal 正文' }] } } },
      { seq: 2, ts: '2026-12-15T10:00:01.000Z', type: 'assistant/message', issue: '318', sid, terms: ['healterm'], data: { message: { content: [{ type: 'text', text: '答 heal' }] } } },
    ];
    const log = writeSessionLog(home, sid, events);
    await withEnv('DSH_HOME', home, async () => {
      const tools = createTools({ workDir: () => main, isAuthorizedWorkspace: () => true });
      const mem = tools.tools.find((x) => x.name === 'code_memory');
      const run = async (args) => String((await mem.execute({ action: 'query', ...args }, {})).report ?? '');

      const first = await run({ q: 'healterm', sid });
      assert.match(first, /layer: L1/, `首次 query 投影后应走 L1：${first}`);
      const root = resolveArchiveRoot(main);
      const idxPath = path.join(root, 'index.jsonl');
      const good = readFileSync(idxPath, 'utf8');
      assert.ok(good.length > 0, '首次投影产出非空 index.jsonl');
      assert.equal(sessionProjectionNeeded(main, log), false, '投影后未过期');

      // index.jsonl 存在但被清空（0 字节）：水位带 path 不够，entries>0 对不上 0 条索引 → 必须判需重投影
      writeFileSync(idxPath, '', 'utf8');
      assert.equal(sessionProjectionNeeded(main, log), true, '空索引判需重投影');
      const healed = await run({ q: 'healterm', sid });
      assert.match(healed, /layer: L1/, `清空索引后 query 应自动恢复 L1：${healed}`);
      assert.ok(healed.includes('healterm'));
      assert.equal(readFileSync(idxPath, 'utf8'), good, '重投影后索引恢复与首次一致');
      assert.equal(sessionProjectionNeeded(main, log), false, '自愈后不再判过期');

      // rm blocks + rebuild：有块内容的日志不得留下无索引水位
      rmSync(path.join(root, 'blocks'), { recursive: true, force: true });
      rebuild(root);
      const stateAfter = JSON.parse(readFileSync(path.join(root, '.projection-state.json'), 'utf8'));
      const logAbs = path.resolve(log).replace(/\\/g, '/');
      assert.equal(Object.values(stateAfter.logs).some((w) => w?.path === logAbs), false, 'rm blocks+rebuild 后内容日志水位被清掉');
      assert.equal(sessionProjectionNeeded(main, log), true, 'rm blocks+rebuild 后判需重投影');
      const healed2 = await run({ q: 'healterm', sid });
      assert.match(healed2, /layer: L1/, `rm blocks+rebuild 后 query 应自动重投影恢复 L1：${healed2}`);
      assert.equal(readFileSync(idxPath, 'utf8'), good, 'rm blocks+rebuild 后索引恢复一致');
      assert.equal(sessionProjectionNeeded(main, log), false);

      const snap = readFileSync(idxPath, 'utf8');
      const again = await run({ q: 'healterm', sid });
      assert.equal(readFileSync(idxPath, 'utf8'), snap, '重复投影幂等（不再改写索引）');
      assert.match(again, /layer: L1/);
    });
  } finally {
    rmSync(main, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
