// #78 谁有资格改谁的 scope：自动采集（@nongate）不得改人工规则的 scope/tags。
// 判据在 addRule 内部一处，调用点（concerto-experience / tools.js）不各写 if。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addRule, loadRules, rulesPath } from '../lib/concerto-rules.js';
import { harvestAndStore } from '../lib/concerto-experience.js';

function tmpWs() {
  const root = mkdtempSync(join(tmpdir(), 'rule-precedence-'));
  mkdirSync(join(root, '.Concerto', 'memory'), { recursive: true });
  return root;
}

const SAME_TEXT = '同文规则：自动采集不得放大人工规则的生效范围';

test('① 人工规则 + 自动同文 → scope/tags 不变，kept=manual', async () => {
  const ws = tmpWs();
  try {
    (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: SAME_TEXT, scope: 'reviewer', tags: ['人工'], createdBy: 'tech-lead', source: 'chat' }));
    const r = (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: SAME_TEXT, scope: 'all', tags: ['派生'], createdBy: 'lesson', source: 'lesson:78' }));
    assert.equal(r.ok, true);
    assert.equal(r.duplicate, true);
    assert.equal(r.kept, 'manual');
    assert.deepEqual(r.rule.scope, { kind: 'roles', roles: ['reviewer'] });
    assert.deepEqual(r.rule.tags, ['人工']);
    // 盘上也是原样（不只是返回值好看）
    const onDisk = loadRules(ws).rules;
    assert.equal(onDisk.length, 1);
    assert.deepEqual(onDisk[0].scope, { kind: 'roles', roles: ['reviewer'] });
    assert.deepEqual(onDisk[0].tags, ['人工']);
    assert.equal(onDisk[0].source, 'chat');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('①b 人工规则 source 为空（老存量）同样受保护', async () => {
  const ws = tmpWs();
  try {
    (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: SAME_TEXT, scope: 'reviewer' }));
    const r = (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: SAME_TEXT, scope: 'all', source: 'lesson:78' }));
    assert.equal(r.kept, 'manual');
    assert.deepEqual(loadRules(ws).rules[0].scope, { kind: 'roles', roles: ['reviewer'] });
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('② 自动规则 + 自动同文 → scope 被覆盖（机器之间收敛是合理的）', async () => {
  const ws = tmpWs();
  try {
    (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: SAME_TEXT, scope: 'reviewer', tags: ['旧'], source: 'lesson:71' }));
    const r = (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: SAME_TEXT, scope: 'all', tags: ['新'], source: 'lesson:78' }));
    assert.equal(r.duplicate, true);
    assert.equal(r.kept, undefined);
    assert.deepEqual(r.rule.scope, { kind: 'all' });
    assert.deepEqual(r.rule.tags, ['新']);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('③ 人工 + 人工同文 → 覆盖（人改自己的规则是正常操作）', async () => {
  const ws = tmpWs();
  try {
    (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: SAME_TEXT, scope: 'reviewer', tags: ['旧'], source: 'chat' }));
    const r = (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: SAME_TEXT, scope: 'all', tags: ['新'], source: 'chat' }));
    assert.equal(r.duplicate, true);
    assert.equal(r.kept, undefined);
    assert.deepEqual(r.rule.scope, { kind: 'all' });
    assert.deepEqual(r.rule.tags, ['新']);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('④ @nongate 端到端：采集路径撞上人工同文规则，scope 不被改成 all', async () => {
  const ws = tmpWs();
  try {
    (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: SAME_TEXT, scope: 'reviewer', tags: ['人工'], createdBy: 'tech-lead', source: 'chat' }));
    const out = await harvestAndStore(ws, {
      text: `- [经验] ${SAME_TEXT} @nongate:机器判不了`,
      issue: '78',
      role: 'worker',
      repos: ['lib'],
      folders: ['lib'],
    });
    assert.equal(out.added, 1, '知识条目照常入库');
    assert.equal(out.rulesAdded, 0, '人工同文规则不算「新增了自动规则」');

    const rules = JSON.parse(readFileSync(rulesPath(ws), 'utf8')).rules;
    assert.equal(rules.length, 1, '不该多出一条自动规则');
    assert.deepEqual(rules[0].scope, { kind: 'roles', roles: ['reviewer'] });
    assert.deepEqual(rules[0].tags, ['人工']);
    assert.equal(rules[0].source, 'chat');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});
