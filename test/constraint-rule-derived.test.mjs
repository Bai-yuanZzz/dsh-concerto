// #324：规则层不再派生机器判据（source=rule 归零）。@gate 只是待升格线索，人工规则不能冒充机器闸。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkDiff } from '../lib/concerto-constraints.js';
import { loadConstraints } from '../lib/constraint-load.js';
import { addRule, rulesPath } from '../lib/concerto-rules.js';

function tmpWs() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-rule-noderive-'));
  mkdirSync(join(dir, '.Concerto', 'memory'), { recursive: true });
  return dir;
}

test('① @gate 文本人工写入被拒收，规则台账不增、判据引擎不出现 rule 来源', async () => {
  const dir = tmpWs();
  try {
    const res = await addRule(dir, {
      text: '改了规则台账要留痕 @gate:constraint-rules-modified',
      answers: { blocks: '测试', without: '测试', machine: '测试' },
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'RULE_GATE_REFUSED');
    const items = loadConstraints(dir).items;
    assert.equal(items.filter((i) => i.source === 'rule').length, 0, '规则层不再产生 source=rule 判据');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('② 存量老规则带自定义 constraint 也不会被加载成机器判据', async () => {
  const dir = tmpWs();
  try {
    writeFileSync(rulesPath(dir), JSON.stringify({
      version: 1,
      rules: [{
        id: 'r-legacy', text: '新增行不许留 TODO 标记', scope: { kind: 'all' }, tags: [],
        constraint: { id: 'rule-no-todo-markers', level: 'FAIL', regex: 'TODO|FIXME' },
        createdAt: '2026-01-01T00:00:00.000Z',
      }],
      updatedAt: '',
    }));
    const items = loadConstraints(dir).items;
    assert.equal(items.some((i) => i.id === 'rule-no-todo-markers'), false, '老规则不再喂给判据引擎');
    assert.equal(readFileSync(rulesPath(dir), 'utf8').includes('r-legacy'), true, '只忽略派生，不删老数据');
    const res = checkDiff(dir, { scope: ['docs'], constraints: items });
    assert.equal(res.hits.some((h) => h.id === 'rule-no-todo-markers'), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
