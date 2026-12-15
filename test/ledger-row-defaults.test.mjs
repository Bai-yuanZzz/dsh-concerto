import './helpers/coordinate-home.mjs';
// #166 并入的判据：实体写盘必须带归一后的默认字段 —— 缺一个就是一条「读侧靠猜」的行。
// 现场反例：`.Concerto/issues/188.json` 只有 id/title/body/folders/write_scope/createdAt/updatedAt/progress，
// **没有 status**（读侧默认成 READY 才没炸），说明建条目/改条目的路径不写默认值。
// 三条：① 新条目落盘带全默认字段；② 老行（缺 status）被改一次就补齐；③ 默认值不是「读侧兜出来的」——
// 直接读盘上的 JSON 断，读侧怎么归一不影响结论。④（#240）默认值的内层数组每行独立。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { upsertIssue } from '../lib/concerto-store.js';

const ENTITY = (root, id) => join(root, '.Concerto', 'issues', `${id}.json`);

test('① 新条目落盘带全默认字段（status/tags/folders/progress）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-row-defaults-'));
  try {
    await upsertIssue(root, { id: '1', title: '只有标题' });
    const row = JSON.parse(readFileSync(ENTITY(root, '1'), 'utf8'));
    assert.equal(row.status, 'READY', 'status 必须落盘，不能靠读侧默认');
    assert.deepEqual(row.tags, []);
    assert.deepEqual(row.folders, []);
    assert.deepEqual(row.progress, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('② 老行缺 status，被改一次就补齐（不要求人工修数据）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-row-defaults-legacy-'));
  try {
    await upsertIssue(root, { id: '188', title: '老行', status: 'DONE', report: '旧报告' });
    // 造出 #188 那条现场的形态：把 status 从盘上抹掉。
    const file = ENTITY(root, '188');
    const row = JSON.parse(readFileSync(file, 'utf8'));
    delete row.status;
    const { writeFileSync } = await import('node:fs');
    writeFileSync(file, JSON.stringify(row, null, 2), 'utf8');

    await upsertIssue(root, { id: '188', report: '新报告' });
    const after = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(after.status, 'READY', '被改的行必须补回 status');
    assert.equal(after.report, '新报告');
    assert.ok(Array.isArray(after.progress) && Array.isArray(after.tags) && Array.isArray(after.folders));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('③ 显式给的值不被默认值盖掉', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-row-defaults-explicit-'));
  try {
    await upsertIssue(root, { id: '2', status: 'RUNNING', tags: ['lib'], folders: ['lib\\auth'], progress: [{ at: 't', text: 'x' }] });
    const row = JSON.parse(readFileSync(ENTITY(root, '2'), 'utf8'));
    assert.equal(row.status, 'RUNNING');
    assert.deepEqual(row.tags, ['lib']);
    assert.deepEqual(row.folders, ['lib/auth'], 'folders 仍然归一');
    assert.equal(row.progress.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// #240：默认值的内层数组以前是模块级常量里**同一个实例**（`Object.freeze` 只冻外层）。
// 谁写 `row.progress.push(...)` 就串到所有缺省行。判据：两条缺省行的数组互不共享。
test('④ 两条缺省行的 tags/folders/progress 各自独立（不共享同一实例）', async () => {
  const { applyIssuePatch } = await import('../lib/concerto-store.js');
  const data = { issues: [] };
  applyIssuePatch(data, { id: 'a' });
  applyIssuePatch(data, { id: 'b' });
  const [a, b] = data.issues;
  assert.notEqual(a.progress, b.progress, 'progress 数组不能是同一个实例');
  assert.notEqual(a.tags, b.tags, 'tags 数组不能是同一个实例');
  assert.notEqual(a.folders, b.folders, 'folders 数组不能是同一个实例');
  // 就地写一行（历史/未来的写法）不该污染另一行。
  a.progress.push({ at: 't', text: 'x' });
  a.tags.push('lib');
  assert.equal(b.progress.length, 0, `串到别的行了：${JSON.stringify(b.progress)}`);
  assert.equal(b.tags.length, 0, `串到别的行了：${JSON.stringify(b.tags)}`);
});
