// #474 B1 会话水位：C1–C13 机器判据（真 stat、真找日志，不 mock fs）。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, truncateSync, rmSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveWatermarkConfig, readSessionWatermark, watermarkLine, watermarkAnchorLine,
} from '../lib/concerto-watermark.js';
import { findDshSessionLog, findDshSessionLogs } from '../lib/session-classify.js';
import { heartbeat } from '../lib/concerto-roles.js';
import { buildRoleHeartbeatTool } from '../lib/tools-introspect.js';
import { sessionIdOf as wsSessionIdOf } from '../lib/concerto-workspace.js';
import { sessionIdOf as roleSessionIdOf } from '../lib/session-roles.js';
import { prepareIssue, commitWorktreePending, mergeWorkspace } from '../lib/concerto-dispatch.js';
import { recordReview, stampReviewStart } from '../lib/concerto-review-record.js';
import { getIssue } from '../lib/concerto-store.js';
import { runCommand } from '../lib/runner.js';

const MB = 1024 * 1024;

// 临时 DSH_HOME：dshSessionsRoot() 读 process.env.DSH_HOME → <home>/sessions
function makeHome() {
  const root = mkdtempSync(join(tmpdir(), 'watermark-'));
  const sessions = join(root, 'sessions');
  mkdirSync(sessions, { recursive: true });
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  return {
    root,
    sessions,
    restore() {
      if (prev === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prev;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function writeLog(sessions, space, sid, { size, bytes, name = 'session.v4.jsonl.zstd' } = {}) {
  const dir = join(sessions, space, `session-${sid}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  if (Buffer.isBuffer(bytes)) writeFileSync(file, bytes);
  else {
    writeFileSync(file, '');
    truncateSync(file, size); // 稀疏文件：60MB 也是瞬时
  }
  return file;
}

function toolFor(dir, watermark) {
  const tool = buildRoleHeartbeatTool({ workDir: () => dir, watermark });
  const run = (agent) => tool.execute({}, { agent });
  return { run, agent: { session: { header: { id: 'S1' } } } };
}

test('C1/C4：缺省 60MB 日志 → 回执带水位 ≈ tokensPerMB 与建议，锚点带 ISO 时间戳', async () => {
  const home = makeHome();
  const ws = mkdtempSync(join(tmpdir(), 'watermark-ws-'));
  try {
    writeLog(home.sessions, 'ws-a', 'S1', { size: 60 * MB });
    const { run, agent } = toolFor(ws);
    const out = await run(agent);
    const report = String(out.report ?? '');
    assert.ok(report.includes('水位：'), report);
    assert.ok(report.includes('≈'), report);
    assert.ok(report.includes('tokensPerMB'), report);
    assert.ok(report.includes('tokensSource'), report);
    assert.ok(report.includes('未标定'), '缺省 token 比必须标未标定: ' + report);
    assert.ok(report.includes('建议先写锚点'), report);
    assert.match(report, /建议先写锚点.*再考虑换代/);
    assert.ok(!/必须|立即|马上/.test(report), '文案不暗含强制');
    const stateMd = readFileSync(join(ws, '.Concerto', 'memory', 'roles', 'director', 'state.md'), 'utf8');
    const wmLine = stateMd.split('\n').find((l) => l.startsWith('- 水位：'));
    assert.ok(wmLine, 'state.md 有水位锚点行: ' + stateMd);
    assert.match(wmLine, /@\d{4}-\d{2}-\d{2}T/, '锚点行带 ISO 时间戳');
    assert.equal(stateMd.split('\n').filter(Boolean).length, 7, '6 行锚点 + 1 行水位');
  } finally {
    home.restore();
    rmSync(ws, { recursive: true, force: true });
  }
});

test('C2：1MB 日志（未超阈值）有读数、无建议句', async () => {
  const home = makeHome();
  const ws = mkdtempSync(join(tmpdir(), 'watermark-ws-'));
  try {
    writeLog(home.sessions, 'ws-a', 'S1', { size: 1 * MB });
    const { run, agent } = toolFor(ws);
    const report = String((await run(agent)).report ?? '');
    assert.ok(report.includes('水位：'), report);
    assert.ok(!report.includes('建议先写锚点'), 'ok 水位不给建议: ' + report);
    const wm = readSessionWatermark({ sid: 'S1' });
    assert.equal(wm.level, 'ok');
    assert.equal(watermarkLine(wm).includes('建议先写锚点'), false);
  } finally {
    home.restore();
    rmSync(ws, { recursive: true, force: true });
  }
});

test('C3：无 sid → state.md 仍 6 行、回执含 NO_SID；有读数 7 行仍 ≤10', async () => {
  const home = makeHome();
  const ws = mkdtempSync(join(tmpdir(), 'watermark-ws-'));
  try {
    const { run } = toolFor(ws);
    const report = String((await run({})).report ?? '');
    assert.ok(report.includes('NO_SID'), report);
    assert.ok(report.includes('水位：'), report);
    const stateMd = readFileSync(join(ws, '.Concerto', 'memory', 'roles', 'director', 'state.md'), 'utf8');
    assert.equal(stateMd.split('\n').filter(Boolean).length, 6, '未读数不占行: ' + stateMd);

    writeLog(home.sessions, 'ws-a', 'S1', { size: 2 * MB });
    const beat = await heartbeat(ws, { role: 'director', sid: 'S1', watermark: readSessionWatermark({ sid: 'S1' }) });
    assert.equal(beat.block.split('\n').filter(Boolean).length, 7);
    assert.ok(beat.block.split('\n').length <= 10);
    assert.ok(beat.watermark && beat.watermark.state === 'measured', '返回体带 watermark');
  } finally {
    home.restore();
    rmSync(ws, { recursive: true, force: true });
  }
});

test('C5/C6/C7：多空间同名 ambiguous、找不到 LOG_NOT_FOUND+searchedRoot、截断帧仍 measured', () => {
  const home = makeHome();
  try {
    // C6：空根
    const none = readSessionWatermark({ sid: 'nobody' });
    assert.equal(none.state, 'unproven');
    assert.equal(none.reason, 'LOG_NOT_FOUND');
    assert.equal(none.searchedRoot, home.sessions, 'searchedRoot 等于 DSH_HOME/sessions');

    // C7：截断/半帧 zstd
    writeLog(home.sessions, 'ws-a', 'S2', { bytes: Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]) });
    const trunc = readSessionWatermark({ sid: 'S2' });
    assert.equal(trunc.state, 'measured');
    assert.equal(trunc.bytes, 5, 'bytes 等于实际文件大小');
    assert.equal(trunc.bytes, statSync(trunc.logPath).size);

    // C5：两 space 同 sid → 2 候选 → ambiguous，无 estTokens、无水位行
    writeLog(home.sessions, 'ws-a', 'S1', { size: 1 * MB });
    writeLog(home.sessions, 'ws-b', 'S1', { size: 2 * MB });
    assert.equal(findDshSessionLogs('S1').length, 2);
    const amb = readSessionWatermark({ sid: 'S1' });
    assert.equal(amb.state, 'ambiguous');
    assert.equal(amb.candidates.length, 2);
    assert.equal(amb.estTokens, undefined);
    assert.equal(watermarkLine(amb), '');
    assert.equal(watermarkAnchorLine(amb), '');
  } finally {
    home.restore();
  }
});

test('C8：warn 水位是提示不是闸 —— code_role_heartbeat 正常返回，同夹具 code_op merge 照常成功', async () => {
  const home = makeHome();
  const dir = mkdtempSync(join(tmpdir(), 'watermark-merge-'));
  try {
    writeLog(home.sessions, 'ws-a', 'S1', { size: 60 * MB });
    const { run, agent } = toolFor(dir);
    const report = String((await run(agent)).report ?? '');
    assert.ok(report.includes('建议先写锚点'), report);

    // 真建仓 + 真合并（同 test/merge-abandoned.test.mjs 夹具）
    const git = async (args) => {
      assert(Array.isArray(args));
      const r = await runCommand(['git', '-C', dir, ...args], { cwd: dir, timeoutMs: 60000 });
      assert.equal(r.code, 0, `git ${args.join(' ')} 失败：${r.stderr || r.stdout}`);
      return r;
    };
    const init = await runCommand(['git', 'init', '-q', '-b', 'main', dir], { cwd: tmpdir(), timeoutMs: 60000 });
    assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
    writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
    writeFileSync(join(dir, 'README.md'), 'BASE\n');
    await git(['add', '-A']);
    await git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']);

    const prepared = await prepareIssue({ dir, issue: { id: '9201', title: 'watermark-not-a-gate', folders: ['src'] }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    mkdirSync(join(prepared.worktree, 'src'), { recursive: true });
    writeFileSync(join(prepared.worktree, 'src', 'a.txt'), 'CHANGED\n');
    assert.equal((await commitWorktreePending(prepared.worktree, '9201', runCommand)).ok, true);
    await stampReviewStart(dir, '9201');
    assert.equal((await recordReview(dir, '9201', { verdict: 'PASS', by: 'rv-474', byRole: 'reviewer' })).ok, true);

    const res = await mergeWorkspace({ issue: await getIssue(dir, '9201'), dir, runCommand });
    assert.equal(res.ok, true, `warn 水位不得影响合并：${JSON.stringify(res)}`);
  } finally {
    home.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C9：配置生效且来源分列 —— 标定/未标定/只配阈值/非法值回落', async () => {
  const home = makeHome();
  const ws = mkdtempSync(join(tmpdir(), 'watermark-ws-'));
  try {
    writeLog(home.sessions, 'ws-a', 'S1', { size: 1 * MB });
    const def = resolveWatermarkConfig(undefined);
    assert.equal(def.tokensSource, 'default');
    assert.equal(def.bytesSource, 'default');
    const calibrated = resolveWatermarkConfig({ tokensPerMB: 5e6 });
    assert.equal(calibrated.tokensSource, 'config');
    assert.equal(calibrated.bytesSource, 'default');
    const onlyWarn = resolveWatermarkConfig({ warnBytes: 1 });
    assert.equal(onlyWarn.bytesSource, 'config');
    assert.equal(onlyWarn.tokensSource, 'default', '只配阈值 ≠ 标定 token 比');
    const bad = resolveWatermarkConfig({ tokensPerMB: -1 });
    assert.equal(bad.tokensSource, 'default');
    assert.equal(bad.tokensPerMB, 11.1e6, '非法值回落缺省');

    const wmDef = readSessionWatermark({ sid: 'S1' });
    const wmCal = readSessionWatermark({ sid: 'S1', ...calibrated });
    assert.equal(wmDef.estTokens, 11100000, '1MB × 缺省 11.1e6');
    assert.equal(wmCal.estTokens, 5000000, 'estTokens 随 tokensPerMB 变化（5e6）');
    assert.ok(wmCal.estTokens < wmDef.estTokens);
    assert.equal(wmCal.level, 'ok', 'level 只看字节，不看 token 比');
    assert.equal(wmCal.tokensSource, 'config');
    assert.equal(wmDef.tokensSource, 'default');
    assert.ok(watermarkLine(wmDef).includes('未标定'));
    assert.ok(!watermarkLine(wmCal).includes('未标定'), '标定过无未标定字样');
    assert.ok(watermarkLine(wmDef).includes('tokensSource=default'));
    assert.ok(watermarkLine(wmCal).includes('tokensSource=config'));

    const ws2 = mkdtempSync(join(tmpdir(), 'watermark-ws-'));
    try {
      // 只配阈值：工具回执仍带未标定
      const onlyWarnTool = toolFor(ws2, onlyWarn);
      const report = String((await onlyWarnTool.run(onlyWarnTool.agent)).report ?? '');
      assert.ok(report.includes('未标定'), '只配 warnBytes 仍标未标定: ' + report);
      assert.ok(report.includes('tokensSource=default'), report);
      // 不传 config：默认 min 也带未标定
      const defaultTool = toolFor(ws2);
      const report2 = String((await defaultTool.run(defaultTool.agent)).report ?? '');
      assert.ok(report2.includes('未标定'));
      assert.ok(report2.includes('tokensSource=default'));
      // 标定了 token 比：不带未标定
      const calTool = toolFor(ws2, calibrated);
      const report3 = String((await calTool.run(calTool.agent)).report ?? '');
      assert.ok(!report3.includes('未标定'), report3);
      assert.ok(report3.includes('tokensSource=config'), report3);
    } finally {
      rmSync(ws2, { recursive: true, force: true });
    }
  } finally {
    home.restore();
    rmSync(ws, { recursive: true, force: true });
  }
});

test('C10/C11：readSessionWatermark 唯一调用点在 tools-introspect；ops.js 无 watermark', () => {
  const libDir = fileURLToPath(new URL('../lib/', import.meta.url));
  const files = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.name.endsWith('.js')) files.push(p);
    }
  };
  walk(libDir);
  const hits = [];
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    if (text.includes('readSessionWatermark(')) hits.push(f);
  }
  assert.equal(hits.length, 1, `readSessionWatermark( 应只有一处调用：${hits.join(', ')}`);
  assert.ok(hits[0].replace(/\\/g, '/').endsWith('lib/tools-introspect.js'), hits[0]);

  const ops = readFileSync(join(libDir, 'ops.js'), 'utf8');
  assert.ok(!ops.includes('watermark'), 'ops.js 不得新增 watermark op / 错误码');
});

test('C13：findDshSessionLog 单命中逐字符不变，复数版顺序与旧实现一致', () => {
  const home = makeHome();
  try {
    const zstd = writeLog(home.sessions, 'ws-b', 'S9', { size: 4 * MB });
    const plain = writeLog(home.sessions, 'ws-a', 'S9', { name: 'session.v4.jsonl', bytes: Buffer.from('{}\n') });
    // 旧实现先按文件名优先级（zstd 先）再按 space → zstd 命中，明文不遮蔽
    assert.equal(findDshSessionLog('S9'), zstd);
    assert.deepEqual(findDshSessionLogs('S9'), [zstd, plain]);
    assert.equal(readSessionWatermark({ sid: 'S9' }).state, 'ambiguous', '两候选不猜');
    const only = writeLog(home.sessions, 'ws-c', 'S7', { size: 1 * MB });
    assert.equal(findDshSessionLog('S7'), only);
    assert.equal(readSessionWatermark({ sid: 'S7' }).logPath, findDshSessionLog('S7'));
    assert.equal(findDshSessionLog(''), '');
    assert.equal(findDshSessionLog('a/b'), '');
    assert.deepEqual(findDshSessionLogs('a/b'), []);
  } finally {
    home.restore();
  }
});

test('H8：两处 sessionIdOf 对两种形状口径一致；回执含 sid', async () => {
  const a = { session: { header: { id: 'S1' } }, id: 'A1' };
  const b = { id: 'A1' };
  assert.equal(wsSessionIdOf(a), 'S1');
  assert.equal(roleSessionIdOf(a), 'S1');
  assert.equal(wsSessionIdOf(b), 'A1');
  assert.equal(roleSessionIdOf(b), 'A1');
  const home = makeHome();
  const ws = mkdtempSync(join(tmpdir(), 'watermark-ws-'));
  try {
    const { run, agent } = toolFor(ws);
    const report = String((await run(agent)).report ?? '');
    assert.ok(report.includes('会话 S1'), '回执带 sid: ' + report);
  } finally {
    home.restore();
    rmSync(ws, { recursive: true, force: true });
  }
});
