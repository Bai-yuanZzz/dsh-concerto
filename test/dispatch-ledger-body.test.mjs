// #104：派审校/审计不写台账 title/body。
// 台账是「计划原文」的权威副本（#100 的审校任务书兜底读它）。写账条件原来只判「非空就写」，
// 主 Agent 派审校时顺手传一段提示 body（不带 `## 怎么做`）就会把计划原文整条覆盖掉，
// 之后审校任务书只读到一句提示，偏离判定再次空转 —— 而且是审校这一步自己造成的。
// 本文件钉：meta 角色（reviewer/auditor）不落 title/body；worker 仍按「非空才写」维护台账。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { dispatchIssue } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { runCommand as rc } from '../lib/runner.js';

const PLAN = [
  '## 问题',
  '',
  '计划原文（台账权威副本）',
  '',
  '## 怎么做',
  '',
  '1. 只改 lib/x.js',
  '',
].join('\n');

async function makeRepo(label) {
  const repo = mkdtempSync(join(tmpdir(), `cs-ledgerbody-${label}-`));
  const g = async (cmd) => {
    const r = await rc(`git -C "${repo}" ${cmd}`, { timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`git ${cmd} => code ${r.code} stderr ${r.stderr}`);
    return r;
  };
  await g('init -q -b main');
  writeFileSync(join(repo, 'f.txt'), 'BASE\n');
  await g('add -A');
  await g('-c user.name=t -c user.email=t@t commit -q -m base');
  let seq = 0;
  const capture = {};
  const subs = () => ({
    listDescendants: async () => [],
    startActivation: async (spec) => {
      // continuable 激活把 prompt 平铺成 content blocks: [{ type:'text', text }]
      const blocks = Array.isArray(spec?.prompt) ? spec.prompt : [];
      capture.prompt = blocks.map((b) => String(b?.text ?? '')).join('\n');
      seq += 1;
      return { childId: spec?.childId ?? `cs-ledgerbody-${seq}` };
    },
    sendMessage: async () => ({ ok: true }),
  });
  const dispatch = (opts) => dispatchIssue({
    dir: repo, parent: { id: 'ledgerbody-parent' }, subagents: subs(), agents: {}, runCommand: rc, ...opts,
  });
  const cleanup = () => rmSync(repo, { recursive: true, force: true });
  return { repo, g, dispatch, capture, cleanup };
}

test('派 reviewer 带提示 body：台账计划原文不被覆盖，任务书里的计划段仍是原文', async () => {
  const { repo, dispatch, capture, cleanup } = await makeRepo('reviewer');
  try {
    await upsertIssue(repo, { id: '1041', title: '原标题', folders: ['lib'], body: PLAN, status: 'READY' });

    // #399：派审校前插件断言「被审对象真的存在」—— 先有一轮实现者，副本里真有一条提交。
    const w = await dispatch({ issue: { id: '1041', title: '原标题', folders: ['lib'], body: PLAN }, prompt: '实现' });
    assert.equal(w.ok, true, `worker 派单成功：${JSON.stringify(w)}`);
    mkdirSync(join(w.worktree, 'lib'), { recursive: true });
    writeFileSync(join(w.worktree, 'lib', 'x.js'), '// WORK\n');
    for (const cmd of ['add -A', '-c user.name=t -c user.email=t@t commit -q -m issue-1041-work']) {
      const c = await rc(`git -C "${w.worktree}" ${cmd}`, { timeoutMs: 60000 });
      assert.equal(c.code, 0, `git ${cmd}：${c.stderr}`);
    }

    const rv = await dispatch({
      issue: { id: '1041', title: '新标题', folders: ['lib'], body: '重点看 X' },
      role: 'reviewer',
    });
    assert.equal(rv.ok, true, `reviewer 派单成功：${JSON.stringify(rv)}`);

    const row = await getIssue(repo, '1041');
    assert.equal(row.body, PLAN, '台账 body 仍是计划原文（提示 body 不落账）');
    assert.equal(row.title, '原标题', '台账 title 也不被审校派单覆盖');
    assert.match(capture.prompt, /只改 lib\/x\.js/, '任务书里的计划段来自台账原文');
    assert.doesNotMatch(capture.prompt, /重点看 X/, '调用方的提示 body 不冒充计划段');

    // auditor 与 reviewer 共用同一条落账路径：同样不写 title/body。
    const au = await dispatch({
      issue: { id: '1041', title: '审计标题', folders: ['lib'], body: '审计重点' },
      role: 'auditor',
    });
    assert.equal(au.ok, true, `auditor 派单成功：${JSON.stringify(au)}`);
    const afterAudit = await getIssue(repo, '1041');
    assert.equal(afterAudit.body, PLAN, '派审计同样不覆盖台账计划原文');
    assert.equal(afterAudit.title, '原标题', '派审计不覆盖台账标题');
  } finally {
    cleanup();
  }
});

test('派 worker 保持「非空才写」：传了正文就更新台账（这条不是回归）', async () => {
  const { repo, dispatch, cleanup } = await makeRepo('worker');
  try {
    await upsertIssue(repo, { id: '1042', title: '原标题', folders: ['lib'], body: PLAN, status: 'READY' });

    const w = await dispatch({
      issue: { id: '1042', title: 'worker 标题', folders: ['lib'], body: 'worker 正文' },
      prompt: '实现',
    });
    assert.equal(w.ok, true, `worker 派单成功：${JSON.stringify(w)}`);
    const row = await getIssue(repo, '1042');
    assert.equal(row.body, 'worker 正文', 'worker 派单照旧落正文');
    assert.equal(row.title, 'worker 标题', 'worker 派单照旧落标题');
  } finally {
    cleanup();
  }
});
