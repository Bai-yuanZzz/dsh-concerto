import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { privateRootOf } from '../lib/concerto-private-root.js';
import { addKnowledge, readKnowledge } from '../lib/concerto-knowledge-store.js';
import { resolveMemoryRootDir } from '../lib/concerto-memory-events.js';

function makeFakeGit(root) {
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  const logFile = join(root, 'git-calls.log');
  writeFileSync(join(binDir, 'git.cmd'), '@echo off\r\necho call>> "%GIT_TEST_LOG%"\r\n>&2 echo fatal: not a git repository\r\nexit /b 128\r\n');
  if (process.platform === 'win32') {
    // execFileSync('git') 不经 cmd.exe，不会命中 .cmd；用系统自带 csc.exe 编一个真 git.exe 探针
    const src = join(root, 'gitshim.cs');
    writeFileSync(src, 'using System;using System.IO;public class P{public static int Main(){File.AppendAllText(Environment.GetEnvironmentVariable("GIT_TEST_LOG"),"call\\n");Console.Error.Write("fatal: not a git repository");return 128;}}');
    const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
    execFileSync(existsSync(csc) ? csc : 'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe', ['/nologo', '/out:' + join(binDir, 'git.exe'), src], { stdio: 'pipe' });
  }
  const gitSh = join(binDir, 'git');
  writeFileSync(gitSh, '#!/bin/sh\necho call >> "$GIT_TEST_LOG"\necho "fatal: not a git repository" >&2\nexit 128\n', { mode: 0o755 });
  const calls = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).length : 0);
  return { binDir, logFile, calls };
}

async function withFakeGitEnv(fn) {
  const root = mkdtempSync(join(tmpdir(), 'concerto-prng-'));
  const fake = makeFakeGit(root);
  const oldPath = process.env.PATH;
  const oldGitDir = process.env.GIT_DIR;
  const oldGitWorkTree = process.env.GIT_WORK_TREE;
  const oldLog = process.env.GIT_TEST_LOG;
  try {
    process.env.PATH = `${fake.binDir}${process.platform === 'win32' ? ';' : ':'}${oldPath || ''}`;
    process.env.GIT_TEST_LOG = fake.logFile;
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
    await fn({ root, fake, oldPath });
  } finally {
    process.env.PATH = oldPath;
    if (oldGitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = oldGitDir;
    if (oldGitWorkTree === undefined) delete process.env.GIT_WORK_TREE; else process.env.GIT_WORK_TREE = oldGitWorkTree;
    if (oldLog === undefined) delete process.env.GIT_TEST_LOG; else process.env.GIT_TEST_LOG = oldLog;
    rmSync(root, { recursive: true, force: true });
  }
}

test('闸 A：非 git 目录 privateRootOf 与 addKnowledge/readKnowledge 不调用 git', async () => {
  await withFakeGitEnv(async ({ root, fake }) => {
    const work = join(root, 'plain-workspace');
    mkdirSync(work, { recursive: true });
    assert.equal(privateRootOf(work), resolveMemoryRootDir(work));
    assert.equal(fake.calls(), 0, '非 git 目录 privateRootOf 不应 spawn git');

    await addKnowledge(work, { rule: '非 git 目录第一次写知识', tags: ['a'] });
    await addKnowledge(work, { rule: '非 git 目录第二次写知识', tags: ['b'] });
    const store = await readKnowledge(work);
    assert.equal(store.items.length, 2);
    assert.equal(fake.calls(), 0, 'addKnowledge/readKnowledge 全程不应调用 git');
  });
});

test('闸 B：git 仓内行为不变，解析到主工作区根', async () => {
  const root = mkdtempSync(join(tmpdir(), 'concerto-prgit-'));
  try {
    const repo = join(root, 'repo');
    const sub = join(repo, 'lib', 'deep');
    mkdirSync(sub, { recursive: true });
    mkdirSync(join(repo, '.Concerto'), { recursive: true });
    execFileSync('git', ['init', repo], { stdio: 'ignore' });
    assert.equal(resolve(privateRootOf(sub)), resolve(repo));
    assert.equal(privateRootOf(sub), resolveMemoryRootDir(repo));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('闸 C：GIT_DIR 空串短路，非空不短路', async () => {
  await withFakeGitEnv(async ({ root, fake }) => {
    const work = join(root, 'env-work');
    mkdirSync(work, { recursive: true });
    process.env.GIT_DIR = '';
    assert.equal(privateRootOf(work), resolveMemoryRootDir(work));
    assert.equal(fake.calls(), 0, 'GIT_DIR 空串视为未设置');

    process.env.GIT_DIR = join(root, 'fake.git');
    assert.equal(privateRootOf(work), resolveMemoryRootDir(work));
    assert.ok(fake.calls() > 0, 'GIT_DIR 非空时必须走原 git 路径');
  });
});
