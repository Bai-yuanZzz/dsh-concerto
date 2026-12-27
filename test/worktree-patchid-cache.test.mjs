/**
 * #366：`patchIdOf` / `worktreeState` 的进程内记忆化。
 *
 * 只钉四件事（都是机械可判的）：① 同一对 (repo, base, head) 只算一次；② 不同 head 不复用；
 * ③ 写路径之后旧值失效；④ 缓存值与「关掉缓存」的参考实现逐字节同值 —— 第 ④ 条是前三条的
 * 护栏：记忆化把结果抄近路，抄错了只有对比能看出来。
 *
 * 参考实现就是 #366 之前的原样（probe → merge-base → diff → patch-id），照抄在这里当对照组：
 * 不 import 被测模块，免得「两边一起改」把对照变成自证。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { runCommand } from '../lib/runner.js';
import {
  patchIdOf, worktreeState, worktreeStateCached, dropGitCache, gitSpawnCountNow, resetGitSpawnCount,
} from '../lib/concerto-worktree.js';
import { commitWorktreePending } from '../lib/concerto-dispatch.js';

/** 建一个真仓：main 上有 base，`issue-1` 上带一处改动（不改 main）。 */
async function makeRepo(tag) {
  const dir = mkdtempSync(join(tmpdir(), `cs-patchid-cache-${tag}-`));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const commit = (msg) => git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', msg);
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  git('add', '-A');
  commit('base');
  const base = git('rev-parse', 'HEAD').trim();
  git('checkout', '-q', '-b', 'issue-1');
  mkdirSync(join(dir, 'lib'), { recursive: true });
  writeFileSync(join(dir, 'lib', 'a.js'), 'export const a = 1;\n');
  git('add', '-A');
  commit('work');
  const head = git('rev-parse', 'HEAD').trim();
  return { dir, base, head, git, commit };
}

/** #366 之前的 patchIdOf 原样搬过来当对照（不 import 被测实现）。 */
function patchIdUncached(dir, base, head = 'HEAD') {
  const run = (args, input) => execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'ignore'],
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    ...(input === undefined ? {} : { input }),
  });
  try {
    let ref = String(base ?? '').trim();
    if (!ref) {
      for (const candidate of ['main', 'master']) {
        try { run(['rev-parse', '--verify', '--quiet', `refs/heads/${candidate}`]); ref = candidate; break; } catch { /* 试下一个 */ }
      }
      if (!ref) return { ok: false };
    }
    const mb = String(run(['merge-base', ref, head])).trim();
    if (!mb) return { ok: false };
    const diff = String(run(['diff', '--no-color', mb, head]));
    if (!diff.trim()) return { ok: true, patchId: '' };
    const patchId = String(run(['patch-id', '--stable'], diff)).trim().split(/\s+/)[0] ?? '';
    return patchId ? { ok: true, patchId } : { ok: false };
  } catch { return { ok: false }; }
}

/** 计数只在 CONCERTO_GIT_SPAWN_TRACE=1 下累计：开一次、用完关。 */
function withTrace(fn) {
  const before = process.env.CONCERTO_GIT_SPAWN_TRACE;
  process.env.CONCERTO_GIT_SPAWN_TRACE = '1';
  resetGitSpawnCount();
  try { return fn(); } finally {
    if (before === undefined) delete process.env.CONCERTO_GIT_SPAWN_TRACE;
    else process.env.CONCERTO_GIT_SPAWN_TRACE = before;
  }
}

test('① 同一对 sha 问两次：第二次 spawn 计数 +0', async () => {
  const { dir, base, head } = await makeRepo('same');
  try {
    const first = withTrace(() => ({ value: patchIdOf(dir, base, head), spawns: gitSpawnCountNow() }));
    assert.equal(first.value.ok, true, `第一次就该成功：${first.value.reason ?? ''}`);
    assert.ok(first.value.patchId, '非空 diff 必须有 patchId');
    assert.ok(first.spawns > 0, '第一次要真算，spawn 数应大于 0');

    const second = withTrace(() => ({ value: patchIdOf(dir, base, head), spawns: gitSpawnCountNow() }));
    assert.equal(second.spawns, 0, `第二次不该再起 git 子进程，实际起了 ${second.spawns} 个`);
    assert.equal(second.value.patchId, first.value.patchId, '命中缓存的 patchId 必须一致');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('①b 分支名入参也复用：第二次只剩 rev-parse 一次子进程', async () => {
  const { dir } = await makeRepo('refargs');
  try {
    const first = withTrace(() => ({ value: patchIdOf(dir), spawns: gitSpawnCountNow() }));
    assert.equal(first.value.ok, true, `patchIdOf(dir) 失败：${first.value.reason ?? ''}`);
    const second = withTrace(() => ({ value: patchIdOf(dir), spawns: gitSpawnCountNow() }));
    // 键是解出来的 sha，解析引用这一步不能省（分支会前进）；但 diff + patch-id 必须省掉。
    assert.equal(second.spawns, 1, `分支名入参第二次应只解一次引用，实际 ${second.spawns} 个`);
    assert.equal(second.value.patchId, first.value.patchId);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('② 不同 head 不复用同一个 patchId', async () => {
  const { dir, base, head, git, commit } = await makeRepo('head');
  try {
    const before = patchIdOf(dir, base, head);
    assert.equal(before.ok, true, `第一次失败：${before.reason ?? ''}`);
    writeFileSync(join(dir, 'lib', 'b.js'), 'export const b = 2;\n');
    git('add', '-A');
    commit('more');
    const head2 = git('rev-parse', 'HEAD').trim();
    assert.notEqual(head2, head, '夹具必须真的换了 head');
    // 不 dropGitCache：键里带着 sha，换 head 天然是另一个键 —— 这里钉的是「键没把 head 弄丢」。
    const after = withTrace(() => ({ value: patchIdOf(dir, base, head2), spawns: gitSpawnCountNow() }));
    assert.equal(after.value.ok, true, `第二次失败：${after.value.reason ?? ''}`);
    assert.notEqual(after.value.patchId, before.patchId, '多一处改动必须算出不同的 patchId');
    assert.ok(after.spawns > 0, '不同 head 必须重算');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('③ 写操作之后旧值失效（commitWorktreePending 的清缓存点）', async () => {
  const { dir, base, head, git } = await makeRepo('write');
  try {
    writeFileSync(join(dir, 'lib', 'pending.js'), 'export const p = 3;\n');
    const dirty = worktreeStateCached(dir);
    assert.equal(dirty.clean, false, '写了一个文件，worktreeState 必须判脏');
    assert.equal(worktreeStateCached(dir).clean, false, '第二次同键命中缓存，仍应判脏');

    const committed = await commitWorktreePending(dir, '1', runCommand, { write_scope: ['lib/**'] });
    assert.equal(committed.ok, true, `提交副本改动失败：${committed.reason ?? ''}`);
    assert.equal(committed.committed, true, '应当真的落了 commit');
    const head2 = git('rev-parse', 'HEAD').trim();
    assert.notEqual(head2, head, '提交之后 HEAD 必须变');

    const now = worktreeStateCached(dir);
    assert.equal(now.sha, head2, 'worktreeState 读到的必须是新的 HEAD');
    assert.equal(now.clean, true, '提交完之后工作区该是干净的（不许复用提交前的脏状态）');

    const patch = patchIdOf(dir, base, head2);
    const reference = patchIdUncached(dir, base, head2);
    assert.deepEqual(patch, reference, '提交之后算出的 patchId 必须与未缓存实现一致');
    assert.notEqual(patch.patchId, patchIdOf(dir, base, head).patchId, '多出来的提交必须改变 patchId');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('③b dropGitCache 清掉的条目必须重算', async () => {
  const { dir, base, head } = await makeRepo('drop');
  try {
    const cold = patchIdOf(dir, base, head);
    assert.equal(cold.ok, true, `首次失败：${cold.reason ?? ''}`);
    withTrace(() => patchIdOf(dir, base, head)); // 已热身
    // 注意求值顺序：先调用、后读计数（反过来读到的永远是 0）。
    const warmed = withTrace(() => ({ value: patchIdOf(dir, base, head), spawns: gitSpawnCountNow() }));
    assert.equal(warmed.spawns, 0, '热过之后应当 0 个子进程');

    dropGitCache(dir);
    const afterDrop = withTrace(() => ({ value: patchIdOf(dir, base, head), spawns: gitSpawnCountNow() }));
    assert.ok(afterDrop.spawns > 0, 'dropGitCache 之后必须重算，不许还拿旧条目');
    assert.equal(afterDrop.value.patchId, cold.patchId, '重算出来的值必须与清缓存前一致（缓存没有改变语义）');

    // 同一处清理也要清掉 worktreeState 的条目（一张表猜错就成了另一个洞）。
    withTrace(() => worktreeStateCached(dir)); // 热身
    // 命中时只剩读 HEAD 的那一次 rev-parse（sha 必须现读，否则缓存键无从谈起）。
    assert.equal(withTrace(() => { worktreeStateCached(dir); return gitSpawnCountNow(); }), 1,
      '热过之后 worktreeState 应只剩 1 个 rev-parse');
    dropGitCache(dir);
    assert.ok(withTrace(() => { worktreeStateCached(dir); return gitSpawnCountNow(); }) > 1,
      'dropGitCache 之后 worktreeState 也要重算（rev-parse + status）');

    // 大小写不同的同一条路径也算同一棵树（#360 的 C:/D: 混用）：清理点不该因为写法不同漏掉条目。
    dropGitCache(dir.replace(/^[A-Za-z]:/, (d) => d.toUpperCase()));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('⑤ 脏树闸不吃缓存：读 clean 的路径必须走不缓存的 worktreeState', async () => {
  const { dir } = await makeRepo('gate');
  try {
    assert.equal(worktreeStateCached(dir).clean, true, '夹具初始应当干净');
    // 改一个**已存在**的文件（不是新建）：根目录 mtime 与 index 都不动 —— 这正是缓存键看不见的改动。
    appendFileSync(join(dir, 'lib', 'a.js'), 'export const a2 = 4;\n');
    assert.equal(worktreeState(dir).clean, false, '闸这条路径必须看见刚改的文件（缓存版此时可能还说 clean）');
    // 源码级护栏：把脏树闸换成缓存版的那一刻，这条就红 —— 那等于用一条闸换一次 spawn。
    const src = readFileSync(new URL('../lib/concerto-review-record.js', import.meta.url), 'utf8');
    assert.ok(!src.includes('worktreeStateCached'), 'concerto-review-record.js 的 REVIEW_DIRTY_COPY 闸不许用缓存版');
    const merge = readFileSync(new URL('../lib/concerto-gates-merge.js', import.meta.url), 'utf8');
    assert.ok(merge.includes('worktreeStateCached'), '合并闸只用 sha，应当走缓存版（改回不缓存会白丢这点收益）');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('④ 缓存值与未缓存实现逐字节同值', async () => {
  const cases = [];

  // (a) 默认基线（main）
  const a = await makeRepo('ref-default');
  cases.push({ tag: '默认基线 main', dir: a.dir, args: [] });

  // (b) 显式 sha
  cases.push({ tag: '显式 sha', dir: a.dir, args: [a.base, a.head] });

  // (c) 空 diff（base === head）
  cases.push({ tag: '空 diff', dir: a.dir, args: [a.base, a.base] });

  // (d) 二进制文件 + 中文路径（diff 输出形状最容易被「顺手加 --binary」弄歪的地方）
  const b = await makeRepo('binary');
  b.git('checkout', '-q', 'issue-1');
  mkdirSync(join(b.dir, '资源'), { recursive: true });
  writeFileSync(join(b.dir, '资源', '图.bin'), Buffer.from([0, 1, 2, 3, 255, 254, 0, 7]));
  writeFileSync(join(b.dir, '资源', '说明 文本.txt'), '中文内容\n');
  b.git('add', '-A');
  b.commit('binary');
  const bHead = b.git('rev-parse', 'HEAD').trim();
  cases.push({ tag: '二进制 + 中文路径', dir: b.dir, args: [b.base, bHead] });

  // (e) 多提交、含一次 rename（patch-id 对形状敏感）
  const c = await makeRepo('rename');
  c.git('mv', 'lib/a.js', 'lib/renamed.js');
  c.git('add', '-A');
  c.commit('rename');
  const cHead = c.git('rev-parse', 'HEAD').trim();
  cases.push({ tag: 'rename', dir: c.dir, args: [c.base, cHead] });

  try {
    for (const { tag, dir, args } of cases) {
      dropGitCache(dir); // 每条都从冷缓存开始，避免上一条的结果顶替这一条
      const cached = patchIdOf(dir, ...args);
      const reference = patchIdUncached(dir, ...args);
      assert.deepEqual(cached, reference, `${tag}：缓存值与未缓存实现不一致`);
      // 再问一次（这次是命中）也必须同值 —— 命中路径不许改语义。
      assert.deepEqual(patchIdOf(dir, ...args), reference, `${tag}：命中缓存的第二次与未缓存实现不一致`);
    }
  } finally {
    for (const repo of [a, b, c]) rmSync(repo.dir, { recursive: true, force: true });
  }
});
