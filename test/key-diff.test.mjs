// #76：契约键差检查（contract-key-added，WARN）。
// 只问一句「这是新增功能还是改了契约」——新增键要看见，基线里已有的键（挪位置/改值）不问。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BUILTIN, checkDiff } from '../lib/concerto-constraints.js';

const ID = 'contract-key-added';

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** 基线在 main 上，改动提交到 feature 分支 —— 否则 merge-base(main, HEAD) == HEAD，diff 是空的。 */
function withChange(baseline, changed) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-keydiff-'));
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 't@e.com']);
  git(dir, ['config', 'user.name', 't']);
  for (const [path, body] of Object.entries(baseline)) writeFileSync(join(dir, path), body, 'utf8');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  git(dir, ['checkout', '-q', '-b', 'feature']);
  for (const [path, body] of Object.entries(changed)) {
    if (body === null) git(dir, ['rm', '-q', path]);
    else writeFileSync(join(dir, path), body, 'utf8');
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'change']);
  return dir;
}

function check(dir, extra = {}) {
  const res = checkDiff(dir, { scope: ['config.json', 'config.yml', 'gone.json'], constraints: BUILTIN, ...extra });
  return { ...res, mine: res.hits.filter((h) => h.id === ID) };
}

test('新增键 → WARN（列出键名）', () => {
  const dir = withChange(
    { 'config.json': '{\n  "keep": 1\n}\n' },
    { 'config.json': '{\n  "keep": 1,\n  "fresh": 2\n}\n' },
  );
  try {
    const res = check(dir);
    assert.equal(res.mine.length, 1, JSON.stringify(res.hits));
    assert.equal(res.mine[0].level, 'WARN');
    assert.match(res.mine[0].evidence, /fresh/);
    assert.equal(res.verdict, 'WARN', 'WARN 不拒合并');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('基线已有的键（改值 / 挪位置）不 WARN；yaml 同样只问新增键', () => {
  const dir = withChange(
    { 'config.json': '{\n  "keep": 1,\n  "moved": 2\n}\n', 'config.yml': 'keep: 1\n' },
    { 'config.json': '{\n  "moved": 2,\n  "keep": 3\n}\n', 'config.yml': 'keep: 2\nfresh: 3\n' },
  );
  try {
    const res = check(dir);
    assert.deepEqual(res.mine.map((h) => h.evidence), ['新增键 fresh —— 是新增功能还是改了契约？']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('删除整个配置文件：已声明删除 → 既不 WARN 键差，也不 FAIL 删除', () => {
  const dir = withChange(
    { 'gone.json': '{\n  "a": 1\n}\n' },
    { 'gone.json': null },
  );
  try {
    const res = check(dir, { declaredDeletes: ['gone.json'] });
    assert.equal(res.mine.length, 0, '删除文件不产生键差告警');
    assert.equal(res.hits.filter((h) => h.id === 'delete-not-declared').length, 0, '声明过的删除不该再提示');
    assert.equal(res.verdict, 'PASS', JSON.stringify(res.hits));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
