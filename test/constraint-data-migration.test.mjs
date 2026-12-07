// #120：data-migration 判据看内容不看名字。
// ① 纯 JS 模块名带 schema → 不命中（本单要修的误报）
// ② db/schema.sql 与 migrations/ 里的 DDL → 仍命中（旧 /schema/i 路径覆盖的输入没被漏掉）
// ③ DDL 变体命中；非 DDL 的迁移语句、文档/测试夹具里的 DDL 字样不命中
// ④ 改名回归：从 -base.js 改回 -schema.js 结果仍是不命中
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { BUILTIN } from '../lib/constraint-defs.js';
import { checkDiff } from '../lib/constraint-engine.js';
import { GIT_STDIO } from '../lib/constraint-util.js';

const sh = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: GIT_STDIO });

/** 真 git 仓（空基线提交）：未跟踪文件在 checkDiff 里就是「全新增行」。 */
function makeRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-data-migration-'));
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.email', 'dmig@example.com');
  sh(dir, 'config', 'user.name', 'dmig');
  sh(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(dir, path, text) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text, 'utf8');
}

/** 真跑一次 checkDiff，只取 data-migration 命中。 */
function migrationHits(dir) {
  return checkDiff(dir, { scope: ['**'], constraints: BUILTIN }).hits.filter((h) => h.id === 'data-migration');
}

test('① 纯 JS 模块名带 schema 不再命中', (t) => {
  const dir = makeRepo(t);
  put(dir, 'lib/foo-schema.js', 'export const ENTRY = { id: "string" };\n');
  assert.deepEqual(migrationHits(dir), []);
});

test('② db/schema.sql 与 migrations/ 里的 DDL 仍命中', (t) => {
  const dir = makeRepo(t);
  put(dir, 'db/schema.sql', 'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);\n');
  put(dir, 'migrations/001_init.sql', 'CREATE UNIQUE INDEX idx_users_name ON users(name);\n');
  const hits = migrationHits(dir);
  assert.deepEqual(hits.map((h) => h.path).sort(), ['db/schema.sql', 'migrations/001_init.sql']);
  assert.ok(hits.every((h) => h.line === 1), `行号应指向 DDL 行：${JSON.stringify(hits)}`);
});

test('③ DDL 变体命中；非 DDL 语句、文档与测试夹具不命中', (t) => {
  const dir = makeRepo(t);
  put(dir, 'migrations/002_alter.sql', 'ALTER TABLE users ADD COLUMN age INTEGER;\n');
  put(dir, 'migrations/003_backfill.sql', 'UPDATE users SET age = 0;\n');
  put(dir, 'migrations/004_truncate.sql', 'TRUNCATE TABLE audit_log;\n');
  put(dir, 'lib/db.js', 'db.exec(`DROP TABLE old_users`);\n');
  put(dir, 'lib/prose.js', "const MSG = '这条线覆盖 rm -rf / DROP TABLE / git reset --hard';\n")
  put(dir, 'lib/comment.js', '// 我们从不 CREATE TABLE，也不 ALTER TABLE\n');
  put(dir, 'docs/notes.md', 'CREATE TABLE demo (id int);\n');
  put(dir, 'test/fixture.sql', 'CREATE TABLE fixture (id int);\n');
  assert.deepEqual(migrationHits(dir).map((h) => h.path).sort(), [
    'lib/db.js',
    'migrations/002_alter.sql',
    'migrations/004_truncate.sql',
  ]);
});

test('④ 改名回归：-base.js 改回 -schema.js 仍不命中', (t) => {
  const dir = makeRepo(t);
  put(dir, 'lib/entry-base.js', 'export const ENTRY = { id: "string" };\n');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'entry');
  sh(dir, 'mv', 'lib/entry-base.js', 'lib/entry-schema.js');
  assert.ok(existsSync(join(dir, 'lib', 'entry-schema.js')), '改名应真的发生');
  assert.deepEqual(migrationHits(dir), []);
});
