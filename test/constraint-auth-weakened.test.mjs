// #205：auth-weakened 把「加一层 await 的改写」当成删校验 → WARN 被 INPUT_SENSITIVE 转成
// APPROVING 拒合并（#204 被一行 async 化卡住）。判据按 path + 具体行文配对修，不放松分级。
// ① 纯 async 化改写 → 不命中（本单要修的误报）
// ② 整行删除、无对应新增行 → 仍命中（别把闸改废）
// ③ 真删行改成注释掉 → 仍命中
// ④ 同文件一行改写、一行真删 → 只报真删那行（按 path 配对，不是按文件整体配对）
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { BUILTIN } from '../lib/constraint-defs.js';
import { checkDiff } from '../lib/constraint-engine.js';
import { GIT_STDIO } from '../lib/constraint-util.js';

const sh = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: GIT_STDIO });

function put(dir, path, text) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text, 'utf8');
}

/** 真 git 仓：先把「改前」提交成基线，再把「改后」留在工作区 —— diff 里才有删除行。 */
function makeRepo(t, before) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-auth-weakened-'));
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.email', 'authw@example.com');
  sh(dir, 'config', 'user.name', 'authw');
  for (const [path, text] of Object.entries(before)) put(dir, path, text);
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'base');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 真跑一次 checkDiff，只取 auth-weakened 命中。 */
function authHits(dir) {
  return checkDiff(dir, { scope: ['**'], constraints: BUILTIN }).hits.filter((h) => h.id === 'auth-weakened');
}

test('① 加 await 的改写不命中（#204 的误报形状）', (t) => {
  const dir = makeRepo(t, { 'test/ws-auth-child.mjs': 'assert.equal(authorizeWorkspace(root).ok, true);\n' });
  put(dir, 'test/ws-auth-child.mjs', 'assert.equal((await authorizeWorkspace(root)).ok, true);\n');
  assert.deepEqual(authHits(dir), []);
});

test('② 整行删除 assert 仍命中', (t) => {
  const dir = makeRepo(t, { 'lib/token-check.js': 'assert.equal(token.ok, true);\nexport const x = 1;\n' });
  put(dir, 'lib/token-check.js', 'export const x = 1;\n');
  const hits = authHits(dir);
  assert.equal(hits.length, 1, JSON.stringify(hits));
  assert.match(hits[0].evidence, /assert\.equal/);
});

test('③ 真删行改成注释掉仍命中', (t) => {
  const dir = makeRepo(t, { 'lib/permission.js': 'assert.equal(a, b);\n' });
  put(dir, 'lib/permission.js', '// assert.equal(a, b);\n');
  const hits = authHits(dir);
  assert.equal(hits.length, 1, JSON.stringify(hits));
  assert.match(hits[0].evidence, /assert\.equal/);
});

test('④ 同文件一行改写、一行真删 → 只报真删那行', (t) => {
  const dir = makeRepo(t, {
    'lib/auth-guard.js': 'assert.equal(check(root).ok, true);\nassert.ok(user.verify, "verify gone");\n',
  });
  put(dir, 'lib/auth-guard.js', 'assert.equal((await check(root)).ok, true);\n');
  const hits = authHits(dir);
  assert.equal(hits.length, 1, JSON.stringify(hits));
  assert.match(hits[0].evidence, /user\.verify/);
});
