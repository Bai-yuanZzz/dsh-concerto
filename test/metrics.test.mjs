import './helpers/coordinate-home.mjs';
/**
 * #326：结果指标只从台账字段与事件算，可从事件/台账重算，缺字段显式 unknown。
 * 覆盖：纯函数口径（返工轮次/闸命中/规则净增/注入字符） + 真实 code_state 渲染路径。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeMetrics } from '../lib/concerto-metrics.js';
import { appendEvent, readAllEvents } from '../lib/concerto-memory-events.js';
import { upsertIssue } from '../lib/concerto-store.js';
import { buildStateTool } from '../lib/tools-basic.js';

test('computeMetrics：只从台账/事件算，缺字段显式 unknown，同输入可重算', () => {
  const issues = [
    { id: '1', review: { bounces: 1 } },
    { id: '2', reviewRounds: 2 },
    { id: '3' },
  ];
  const events = [
    { type: 'gate_refuse', code: 'REVIEW_REQUIRED' },
    { kind: 'gate_refuse', code: 'CONSTRAINT_FAILED' },
    { type: 'gate_refuse', code: 'ALREADY_MERGED' },
    { type: 'gate_refuse', code: 'MERGE_IN_PROGRESS' },
    { type: 'rule_added' }, { kind: 'rule_added' }, { type: 'rule_removed' },
    { type: 'reminder_injected', chars: 120 }, { kind: 'reminder_injected', chars: 30 },
    { kind: 'gate_false_kill' }, { type: 'defect_escape' },
  ];
  const m1 = computeMetrics({ issues, events });
  const m2 = computeMetrics({ issues, events });
  assert.deepEqual(m1, m2);
  assert.equal(m1.reworkRounds.value, 3);
  assert.equal(m1.gateHits.value, 2);
  assert.equal(m1.rulesNetAdded.value, 1);
  assert.equal(m1.injectedChars.value, 150);
  assert.equal(m1.gateFalseKills.value, 1);
  assert.equal(m1.defectEscapes.value, 1);
  for (const k of Object.keys(m1)) assert.equal(m1[k].unknown, false, k);

  const empty = computeMetrics({});
  for (const k of Object.keys(empty)) {
    assert.equal(empty[k].unknown, true, `${k} 缺数据应为 unknown 而非 0`);
    assert.equal(empty[k].value, null, k);
  }
  const zero = computeMetrics({ issues: [{ id: '4', reviewRounds: 0 }], events: [{ type: 'gate_refuse' }] });
  assert.equal(zero.reworkRounds.unknown, false);
  assert.equal(zero.reworkRounds.value, 0);
  assert.equal(zero.gateHits.value, 1);
});

test('code_state 渲染结果指标行，并与 workspace 事件流一致', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-metrics-'));
  await upsertIssue(dir, { id: '1', title: 'a', status: 'REVIEW', reviewRounds: 2, review: { bounces: 1 } });
  appendEvent(dir, { ev: { type: 'gate_refuse', kind: 'gate_refuse', issue: '1', code: 'REVIEW_REQUIRED' } });
  const events = readAllEvents(dir);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'gate_refuse');

  const report = String((await buildStateTool({ workDir: () => dir }).execute({}, {})).report ?? '');
  assert.match(report, /结果指标/);
  assert.match(report, /返工轮次 2/);
  assert.match(report, /闸命中 1/);
  assert.match(report, /规则净增 unknown/);
});
