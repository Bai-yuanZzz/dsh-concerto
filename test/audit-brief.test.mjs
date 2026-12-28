// #330：审计任务书里的判据命令必须真实可跑（不是内联脚本/旧变量名）。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { buildAuditPrompt } from '../lib/concerto-review-bounce.js';

const git = async (cwd, args) => {
  // gate: safe cwd 是 mkdtempSync 现建的临时目录，args 全是本文件硬编码串，不接用户输入
  const r = await runCommand(`git -C "${cwd}" ${args}`, { cwd, timeoutMs: 60000 });
  assert.equal(r.code, 0, `git ${args} 失败：${r.stderr || r.stdout}`);
  return r;
};

test('buildAuditPrompt 的判据命令在真实新进程可执行并产出 VERDICT', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-audit-brief-'));
  // gate: safe dir 由上一行 mkdtempSync 现建，其余是写死字面量
  await git(dir, 'init -q -b main');
  await git(dir, 'config user.name t');
  await git(dir, 'config user.email t@t');
  writeFileSync(join(dir, 'a.txt'), 'base\n');
  await git(dir, 'add a.txt');
  await git(dir, 'commit -q -m base');
  await git(dir, 'checkout -q -b feature');
  writeFileSync(join(dir, 'a.txt'), 'base\nchange\n');
  await git(dir, 'commit -q -am feature');

  const prompt = await buildAuditPrompt({
    dir,
    issueId: '999',
    issue: { id: '999', title: 't', folders: ['lib'], write_scope: ['**'], declaredDeletes: [] },
    worktree: dir,
    runCommand,
  });
  assert.doesNotMatch(prompt, /data:text\/javascript/, '任务书不得内联脚本');
  const m = prompt.match(/node\s+"([^"]+)"\s+"([^"]+)"\s+"([^"]*)"\s+"([^"]*)"/);
  assert.ok(m, `任务书里应有真实 node 命令：\n${prompt}`);
  // argv 数组直跑，不经 shell 拼接（生成命令里的路径已在任务书中，由执行者复制执行）。
  const r = await runCommand(['node', m[1], m[2], m[3], m[4]], { cwd: dir, timeoutMs: 60000 });
  assert.equal(r.code, 0, `判据命令失败：\n${r.stderr}\n${r.stdout}`);
  assert.match(r.stdout, /VERDICT:/);
});
