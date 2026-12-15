// #256 回填脚本：dry-run 不写盘、--apply 幂等、只碰回填表里的编号、证据缺失整单跳过（不猜）。
// 夹具是临时台账；git 侧用「非 git 目录」把「取不到合并提交」这条分支真跑一遍。
import './helpers/coordinate-home.mjs'; // 必须先 import：把 marks 落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { upsertIssue, getIssue } from '../lib/concerto-store.js';
import { backfill, BACKFILL_PLAN, NOT_TOUCHED, render } from '../scripts/backfill-closed-reason.mjs';

const SHA = 'a'.repeat(40);
const AT = '2026-01-01T00:00:00.000Z';

test('回填：证据缺失整单跳过 / dry-run 不写盘 / --apply 幂等 / 表外单不动', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-backfill256-'));
  try {
    await upsertIssue(root, { id: '13', status: 'FAILED', error: '人工中止' });
    await upsertIssue(root, { id: '15', status: 'DONE' });
    await upsertIssue(root, { id: '999', status: 'DONE', mergeCommit: SHA });
    const plan = [
      { id: '13', closedReason: 'abandoned', promoteToDone: true, reason: '人工中止（存量回填）' },
      { id: '15', mergeCommitFrom: true, closedReason: 'merged' },
    ];

    const dry = await backfill({ root, plan, at: AT });
    assert.equal(dry.changes.length, 1, `只有 #13 该算出改动，实际 ${dry.changes.map((c) => c.id).join(',')}`);
    assert.equal(dry.changes[0].id, '13');
    assert.equal(dry.skipped.length, 1, '取不到合并提交的单要进 skipped，不许静默消失');
    assert.equal(dry.skipped[0].id, '15');
    assert.equal(dry.skipped[0].code, 'NO_MERGE_COMMIT');
    assert.equal((await getIssue(root, '13')).status, 'FAILED', 'dry-run 不许写盘');
    assert.equal((await getIssue(root, '13')).closedReason, undefined, 'dry-run 不许写 reason');
    const text = render(dry, { root, apply: false });
    assert.match(text, /#15 待人工：证据不足/, 'dry-run 输出要指出这单要人看');
    assert.match(text, /#50 不碰：FAILED_UNWRITTEN \+ ORPHAN_MERGE/, '表外三单也要打印，别让 11 单看起来只处理了 8 单');

    const applied = await backfill({ root, plan, apply: true, at: AT });
    assert.equal(applied.changes.length, 1);
    const row13 = await getIssue(root, '13');
    assert.equal(row13.status, 'DONE', '中止改判关单：FAILED → DONE');
    assert.equal(row13.closedReason, 'abandoned');
    assert.equal(row13.closedReasonBy, 'backfill', '非 merged 理由要说清谁关的');
    assert.equal(row13.closedReasonAt, AT);
    assert.equal(row13.reason, '人工中止（存量回填）');
    // 15：git 取不到合并提交 → 整单跳过。写 reason 不写 sha 会造出 MERGED_NO_EVIDENCE。
    const row15 = await getIssue(root, '15');
    assert.equal(row15.mergeCommit, undefined, '取不到就不许写 mergeCommit');
    assert.equal(row15.closedReason, undefined, '证据缺失时连理由都不许写');
    assert.match(render(applied, { root, apply: true }), /回填 1 单 \/ 跳过 1 单（NO_MERGE_COMMIT 1）/);
    assert.equal((await getIssue(root, '999')).closedReason, undefined, '回填表外的单一个字段都不许动');

    const again = await backfill({ root, plan, apply: true, at: AT });
    assert.equal(again.changes.length, 0, '第二次跑应无改动（幂等）');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// 交付表的边界是合同的一部分：#50/#52/#53 是 FAILED_UNWRITTEN（写点未定位），
// 给它们编 closedReason 等于把「不知道谁写的」写成「已落地」—— §7 验收允许它们常驻告警。
test('交付的回填表：不含 #50/#52/#53，且两单 FAILED 借义改成关单', () => {
  const ids = BACKFILL_PLAN.map((p) => p.id);
  assert.equal(ids.length, 8, `回填表应是 8 单，实际 ${ids.length}：${ids.join(',')}`);
  for (const id of ['50', '52', '53']) {
    assert.ok(!ids.includes(id), `#${id} 是写点未定位，不许替它编理由`);
    assert.ok(NOT_TOUCHED.some((n) => n.id === id), `#${id} 必须在「不碰」清单里被打印出来`);
  }
  for (const id of ['13', '254']) {
    const e = BACKFILL_PLAN.find((p) => p.id === id);
    assert.equal(e?.closedReason, 'abandoned');
    assert.equal(e?.promoteToDone, true, `#${id} 要从 FAILED 改判 DONE`);
  }
  for (const id of ['15', '16', '33', '143']) {
    assert.equal(BACKFILL_PLAN.find((p) => p.id === id)?.mergeCommitFrom, true, `#${id} 的 sha 要从 git 取，不许写死`);
  }
});
