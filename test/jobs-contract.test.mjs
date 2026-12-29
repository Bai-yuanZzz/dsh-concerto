/**
 * #429 派发与结果的机读契约：`runtime/jobs/<jobId>.json` 单一真相。
 *
 * 真文件系统 + 临时 `DSH_COORDINATE_DIR`（`helpers/coordinate-home.mjs` 第一条 import 就设好），
 * 所以断言的是盘上那份文件本身，不是内存对象。
 *
 * 反证（本轮实测）：把 `lib/concerto-jobs.js` 的 `writeJob` 里
 * `const merged = { ...defaults(), ...(existing ?? {}) }` 改成 `const merged = { ...defaults() }`
 * （即整体覆盖）→ 用例②「前半段未丢」立刻红；改回即绿。
 */
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

import { startJob, settleJob, listJobs, jobsDir, jobPath, jobLine, sha8 } from '../lib/concerto-jobs.js';

const read = (jobId) => JSON.parse(readFileSync(jobPath(jobId), 'utf8'));
const jobFiles = () => readdirSync(jobsDir()).filter((name) => name.endsWith('.json'));

test('① 建 job：文件在、前半段齐、status=running、endedAt=null', async () => {
  const { jobId, job } = await startJob({
    issueId: '901', role: 'worker', executor: 'dsh', prompt: '写点东西',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(jobId, `901-worker-${Date.parse('2026-01-01T00:00:00.000Z')}`, 'jobId = <issue>-<role>-<epoch ms>');
  const onDisk = read(jobId);
  assert.equal(onDisk.jobId, jobId);
  assert.equal(onDisk.issueId, '901');
  assert.equal(onDisk.role, 'worker');
  assert.equal(onDisk.executor, 'dsh');
  assert.equal(onDisk.startedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(onDisk.promptSha256, sha8('写点东西'));
  assert.match(onDisk.promptSha256, /^[0-9a-f]{8}$/, 'promptSha256 是 8 位十六进制前缀');
  assert.equal(onDisk.status, 'running');
  assert.equal(onDisk.endedAt, null);
  assert.equal(onDisk.verdict, null);
  assert.deepEqual(onDisk.artifacts, []);
  assert.equal(job.status, 'running', '返回值与盘上同一份');
});

test('② 补结算：后半段齐、前半段未丢、verdict 与报告里的 VERDICT 行一致', async () => {
  const { jobId } = await startJob({ issueId: '902', role: 'reviewer', prompt: '审它', startedAt: '2026-01-02T00:00:00.000Z' });
  const report = '# 审校\n\n看完了，没问题。\n\nVERDICT: PASS\n';
  const res = await settleJob({ jobId, role: 'reviewer', report, exitCode: 0, artifacts: ['lib/a.js'] });
  assert.equal(res.ok, true);
  const onDisk = read(jobId);
  // 后半段（结算端那半）
  assert.equal(onDisk.status, 'done');
  assert.equal(onDisk.verdict, 'PASS');
  assert.equal(onDisk.reportSha256, sha8(report));
  assert.equal(onDisk.exitCode, 0);
  assert.deepEqual(onDisk.artifacts, ['lib/a.js']);
  assert.ok(onDisk.endedAt && onDisk.endedAt !== 'null', 'endedAt 已盖章（ISO）');
  // 前半段（派发端那半）必须原样保留 —— 这是「读-改-写」而不是整体覆盖的全部意义
  assert.equal(onDisk.jobId, jobId);
  assert.equal(onDisk.issueId, '902');
  assert.equal(onDisk.role, 'reviewer');
  assert.equal(onDisk.executor, 'dsh');
  assert.equal(onDisk.startedAt, '2026-01-02T00:00:00.000Z');
  assert.equal(onDisk.promptSha256, sha8('审它'));
});

test('③ 报告没有 VERDICT 行 → verdict=null 且 status 不是 failed（「没结论」≠「崩了」）', async () => {
  const { jobId } = await startJob({ issueId: '903', role: 'reviewer', prompt: '审它', startedAt: '2026-01-03T00:00:00.000Z' });
  await settleJob({ jobId, role: 'reviewer', report: '看了一半，会话被掐了。' });
  const onDisk = read(jobId);
  assert.equal(onDisk.verdict, null);
  assert.equal(onDisk.status, 'unknown');
  // #430：`unknown` 必须自带「为什么没结论」—— 这份记录就是读侧能看到的全部证据，空串等于让人自己猜
  assert.match(onDisk.stderrTail, /VERDICT/, '没结论的 job 要在 stderrTail 里说清为什么');
  // 崩了才是 failed：同一份 job 补一次带 failure 的结算
  await settleJob({ jobId, role: 'reviewer', report: '看了一半。', failure: '子会话异常结束：boom' });
  const failed = read(jobId);
  assert.equal(failed.status, 'failed');
  assert.match(failed.stderrTail, /boom/);
});

test('④ 同一 job 补两次 → 幂等，不产生第二个文件', async () => {
  const { jobId } = await startJob({ issueId: '904', role: 'auditor', prompt: '审计', startedAt: '2026-01-04T00:00:00.000Z' });
  const before = jobFiles().length;
  await settleJob({ jobId, role: 'auditor', report: 'VERDICT: PASS' });
  await settleJob({ jobId, role: 'auditor', report: 'VERDICT: PASS' });
  assert.equal(jobFiles().length, before, '两次补写落在同一个文件上');
  assert.equal(read(jobId).verdict, 'PASS');
  // 没有派发记录时如实说「找不到」，不凭空造一份
  const orphan = await settleJob({ issueId: '999-nope', role: 'worker', report: 'x' });
  assert.equal(orphan.ok, false);
  assert.equal(orphan.code, 'JOB_NOT_FOUND');
});

test('⑤ listJobs({issueId}) 只回该单，按 startedAt 倒序；空结果给「无」', async () => {
  await startJob({ issueId: '905', role: 'worker', prompt: 'a', startedAt: '2026-01-05T00:00:00.000Z' });
  await startJob({ issueId: '905', role: 'reviewer', prompt: 'b', startedAt: '2026-01-05T01:00:00.000Z' });
  await startJob({ issueId: '906', role: 'worker', prompt: 'c', startedAt: '2026-01-05T02:00:00.000Z' });
  const mine = await listJobs({ issueId: '905' });
  assert.deepEqual(mine.map((job) => job.role), ['reviewer', 'worker'], '只回 905，且新的在前');
  assert.deepEqual((await listJobs({ issueId: '#905', role: 'worker' })).map((job) => job.jobId), [`905-worker-${Date.parse('2026-01-05T00:00:00.000Z')}`]);
  assert.equal((await listJobs({ issueId: '907' })).length, 0);
  assert.equal(jobLine(mine[0]).split(' ').length, 8, '一行八个字段');
});

test('⑥ op 表接线：`code_op op=jobs` 走的就是这个实现（注册表里有它，空库返回「无」）', async () => {
  const { buildOpRegistry } = await import('../lib/tools-op.js');
  const registry = buildOpRegistry({
    concertoTool: () => ({ ok: true, text: '' }),
    mergeTool: () => ({}),
    cancelIssue: async () => {},
    runCommand: async () => '',
  });
  assert.equal(registry.has('jobs'), true, '注册表必须登记 jobs');
  const empty = await registry.run('jobs', { issueId: 'nope-429' });
  assert.equal(empty.ok, true);
  assert.equal(empty.text, '无');
  await startJob({ issueId: '908', role: 'worker', prompt: 'x', startedAt: '2026-01-08T00:00:00.000Z' });
  const hit = await registry.run('jobs', { issueId: '908', role: 'worker' });
  assert.match(hit.text, /^908-worker-\d+ 908 worker dsh running - - 0$/);
});

test('⑦ exitCode：传 1 就记 1，不传（in-process 会话）记 null', async () => {
  const { jobId } = await startJob({ issueId: '909', role: 'auditor', prompt: 'x', startedAt: '2026-01-09T00:00:00.000Z' });
  await settleJob({ jobId, role: 'auditor', report: 'VERDICT: PASS', exitCode: 1 });
  assert.equal(read(jobId).exitCode, 1, 'CLI 执行器的退出码要原样落盘');
  await settleJob({ jobId, role: 'auditor', report: 'VERDICT: PASS' });
  assert.equal(read(jobId).exitCode, null, '没给退出码就是 null，不编一个 0');
});

test('⑧ 结算端接线：三处 `recordSettledJob`（reviewer/auditor/worker）都把 `info.exitCode` 传下去', () => {
  // 结算入口 `handleChildEnd(info)` 手里就有退出码，但它是宿主事件回调、没有便宜的替身可直接跑，
  // 所以在源码上钉住这三行：少传一处，CLI 执行器的退出码就又一次成了摆设（#429 审校发现 2）。
  const src = readFileSync(new URL('../lib/index-child-end.js', import.meta.url), 'utf8');
  const calls = src.match(/recordSettledJob\(ctx, \{[\s\S]*?\}\);/g) ?? [];
  assert.equal(calls.length, 3, `三处结算入口都该补记录，实际 ${calls.length} 处`);
  for (const call of calls) assert.match(call, /exitCode: info\?\.exitCode/, `漏传 exitCode：${call.slice(0, 120)}`);
});
test('⑨ worker 的报告不解析 VERDICT：结论只属于审校/审计（#430）', async () => {
  const { jobId } = await startJob({ issueId: '910', role: 'worker', prompt: '写', startedAt: '2026-01-10T00:00:00.000Z' });
  await settleJob({ jobId, role: 'worker', report: '顺手在总结里写了句 VERDICT: PASS\n' });
  const onDisk = read(jobId);
  assert.equal(onDisk.verdict, null, '实现者没有裁决权：报告里出现 VERDICT 也不记');
  assert.equal(onDisk.status, 'done', '实现者跑完就是 done，不因为没 verdict 变成 unknown');
  assert.equal(onDisk.stderrTail, '', 'done 的 job 不塞「没结论」的说明');
});
