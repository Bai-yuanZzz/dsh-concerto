import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { privateRootOf } from '../lib/concerto-private-root.js';
import { addKnowledge, readKnowledge } from '../lib/concerto-knowledge-store.js';
import { resolveMemoryRootDir } from '../lib/concerto-memory-events.js';

function makeExecSpy() {
  let calls = 0;
  return {
    exec: () => {
      calls += 1;
      const err = new Error('fatal: not a git repository');
      err.status = 128;
      err.stderr = 'fatal: not a git repository';
      throw err;
    },
    count: () => calls,
  };
}

async function withoutGitEnv(fn) {
  const oldGitDir = process.env.GIT_DIR;
  const oldGitWorkTree = process.env.GIT_WORK_TREE;
  delete process.env.GIT_DIR;
  delete process.env.GIT_WORK_TREE;
  try {
    return await fn();
  } finally {
    if (oldGitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = oldGitDir;
    if (oldGitWorkTree === undefined) delete process.env.GIT_WORK_TREE; else process.env.GIT_WORK_TREE = oldGitWorkTree;
  }
}

test('闸 A：非 git 目录 privateRootOf 预检不调用 git exec，addKnowledge/readKnowledge 正常读写', async () => {
  await withoutGitEnv(async () => {
    const root = mkdtempSync(join(tmpdir(), 'concerto-prng-'));
    try {
      const work = join(root, 'plain-workspace');
      mkdirSync(work, { recursive: true });
      const spy = makeExecSpy();
      assert.equal(privateRootOf(work, { exec: spy.exec }), resolveMemoryRootDir(work));
      assert.equal(spy.count(), 0, '非 git 目录 privateRootOf 不应调用 git exec');

      await addKnowledge(work, { rule: '非 git 目录第一次写知识', tags: ['a'] });
      await addKnowledge(work, { rule: '非 git 目录第二次写知识', tags: ['b'] });
      const store = await readKnowledge(work);
      assert.equal(store.items.length, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test('闸 B：git 仓内行为不变，解析到主工作区根', async () => {
  await withoutGitEnv(() => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'concerto-prgit-')));
    try {
      const repo = join(root, 'repo');
      const sub = join(repo, 'lib', 'deep');
      mkdirSync(sub, { recursive: true });
      execFileSync('git', ['init', repo], { stdio: 'ignore' });
      assert.equal(resolve(privateRootOf(sub)), resolve(repo));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test('闸 C：GIT_DIR 空串短路，非空（含 GIT_WORK_TREE 非空）走原 git exec 路径', async () => {
  await withoutGitEnv(() => {
    const root = mkdtempSync(join(tmpdir(), 'concerto-prng-env-'));
    try {
      const work = join(root, 'env-work');
      mkdirSync(work, { recursive: true });
      const spy = makeExecSpy();

      process.env.GIT_DIR = '';
      assert.equal(privateRootOf(work, { exec: spy.exec }), resolveMemoryRootDir(work));
      assert.equal(spy.count(), 0, 'GIT_DIR 空串视为未设置');

      process.env.GIT_DIR = join(root, 'fake.git');
      assert.equal(privateRootOf(work, { exec: spy.exec }), resolveMemoryRootDir(work));
      const afterGitDir = spy.count();
      assert.ok(afterGitDir > 0, 'GIT_DIR 非空时必须调用 git exec');

      delete process.env.GIT_DIR;
      process.env.GIT_WORK_TREE = join(root, 'fake-wt');
      assert.equal(privateRootOf(work, { exec: spy.exec }), resolveMemoryRootDir(work));
      assert.ok(spy.count() > afterGitDir, 'GIT_WORK_TREE 非空时必须调用 git exec');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
