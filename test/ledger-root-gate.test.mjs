import './helpers/coordinate-home.mjs';
// #166：台账根闸 —— 台账只落**主工作树**，副本（git linked worktree）里写一份就是假台账。
// 六条：
// ① 主工作树放行、副本当场拒（LEDGER_NOT_AT_ROOT，回执写明主工作树路径）；
// ② 被拒时副本里**一个字都没落盘**，连 `.Concerto` 目录都不该出现（拿锁前就拒）；
// ③ 同一道闸覆盖所有写者，不是只挡 `set`（appendProgress 同样被拒）；
// ④ 非 git 目录放行（既有用例全在 mkdtemp 临时目录里跑，收紧会全红）；
// ⑤ 已知上限：副本的**子目录**判不出来（不是登记过的工作树），刻意放行；
// ⑥ 工具层把拒绝转成 `{ok:false, code}` 回执，不当成工具异常抛出去。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { appendProgress, getIssue, upsertIssue } from '../lib/concerto-store.js';
import { assertLedgerAtRoot, rethrowUnlessLedgerRoot } from '../lib/concerto-ledger-root.js';
import { buildOpTool } from '../lib/tools-op.js';

function git(cwd, ...args) {
  const res = spawnSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
  assert.equal(res.status, 0, `git ${args.join(' ')} 失败：${res.stderr}`);
  return String(res.stdout ?? '').trim();
}

/** 临时主仓库 + 一条真副本（`git worktree add`，副本根带 `.git` 文件）。 */
function makeRepoWithCopy() {
  // Windows 上 mkdtempSync 可能返回 8.3 短路径，而 `git worktree list` 输出长路径；
  // 先展开真实路径，夹具与 git 的输出才同形（#308）。
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-ledger-root-')));
  const main = join(base, 'main');
  const copy = join(base, 'copy');
  mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  writeFileSync(join(main, 'a.txt'), 'a\n');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'init');
  git(main, 'worktree', 'add', '-q', '-b', 'issue-1', copy);
  return { base, main, copy, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test('① 主工作树放行，副本被拒且回执给出主工作树路径', () => {
  const repo = makeRepoWithCopy();
  try {
    assertLedgerAtRoot(repo.main); // 不抛
    let refused;
    try {
      assertLedgerAtRoot(repo.copy);
    } catch (error) {
      refused = error;
    }
    assert.ok(refused, '副本必须被拒');
    assert.equal(refused.code, 'LEDGER_NOT_AT_ROOT');
    assert.match(refused.message, /台账只在主工作树/);
    // 回执必须给出能照着改的东西：主工作树路径 + work= 的写法；只说「不许写」等于让人自己猜。
    // 路径来自 `git worktree list`（Windows 上是展开后的长路径、正斜杠）；
    // 夹具已用 realpathSync.native 展开短路径，这里只按分隔符/大小写归一后比。
    const flat = (p) => p.replace(/\\/g, '/').toLowerCase();
    assert.ok(flat(refused.message).includes(flat(`work=${repo.main}`)), `回执应含 work=${repo.main}：${refused.message}`);
    assert.ok(flat(refused.message).includes(flat(`${repo.main}/.Concerto/issues/`)), '回执应指出真台账在哪');
    assert.match(refused.message, /一个字都没落盘/);
  } finally {
    repo.cleanup();
  }
});

test('② 被拒时副本里连 .Concerto 都不出现，主台账照常可写', async () => {
  const repo = makeRepoWithCopy();
  try {
    await assert.rejects(() => upsertIssue(repo.copy, { id: '166', status: 'DONE' }), (error) => error.code === 'LEDGER_NOT_AT_ROOT');
    assert.equal(existsSync(join(repo.copy, '.Concerto')), false, '被拒的副本里不该凭空多出 .Concerto');
    // 主工作树一路正常：这才是真正的台账。
    await upsertIssue(repo.main, { id: '166', title: '台账根闸', status: 'REVIEW' });
    assert.equal((await getIssue(repo.main, '166')).status, 'REVIEW');
    assert.equal(existsSync(join(repo.main, '.Concerto', 'issues', '166.json')), true);
    assert.equal(existsSync(join(repo.copy, '.Concerto')), false);
  } finally {
    repo.cleanup();
  }
});

test('③ 同一道闸覆盖所有写者：appendProgress 走副本同样被拒', async () => {
  const repo = makeRepoWithCopy();
  try {
    await upsertIssue(repo.main, { id: '9', status: 'RUNNING' });
    await assert.rejects(() => appendProgress(repo.copy, '9', '在副本里刷进度'), (error) => error.code === 'LEDGER_NOT_AT_ROOT');
    assert.equal(existsSync(join(repo.copy, '.Concerto')), false);
    assert.equal((await getIssue(repo.main, '9')).progress.length, 0);
  } finally {
    repo.cleanup();
  }
});

test('④ 非 git 目录放行（既有用例都在临时目录里跑，没有主工作树可言）', async () => {
  const plain = mkdtempSync(join(tmpdir(), 'cs-ledger-root-plain-'));
  try {
    assertLedgerAtRoot(plain);
    await upsertIssue(plain, { id: '1', title: '非 git 工作区' });
    assert.equal((await getIssue(plain, '1')).title, '非 git 工作区');
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
});

test('⑤ 已知上限：副本里的子目录判不出来（子仓根是合法布局，宁可放行不误伤）', async () => {
  const repo = makeRepoWithCopy();
  try {
    const sub = join(repo.copy, 'pkg');
    mkdirSync(sub);
    assertLedgerAtRoot(sub); // 有意放行，见 lib/concerto-ledger-root.js 文件头
    assertLedgerAtRoot(join(repo.main, 'pkg')); // 主工作树的子目录本来就不该拒
  } finally {
    repo.cleanup();
  }
});

test('⑥ 工具层：拒绝 → {ok:false, code} 回执；别的错误照旧抛', async () => {
  const repo = makeRepoWithCopy();
  try {
    let threw;
    try {
      assertLedgerAtRoot(repo.copy);
    } catch (error) {
      threw = error;
    }
    // code_op 的执行体只在 op 抛错时经过这一层；workDir 固定指向副本，模拟 work=<副本路径>。
    const tool = buildOpTool({ opRegistry: { run: async () => { throw threw; } }, workDir: () => repo.copy });
    const out = await tool.execute({ op: 'set', id: '166', status: 'DONE' }, {});
    assert.equal(out.ok, false);
    assert.equal(out.code, 'LEDGER_NOT_AT_ROOT');
    assert.match(out.report, /台账只在主工作树/);

    const other = buildOpTool({ opRegistry: { run: async () => { throw Object.assign(new Error('别的错'), { code: 'BOOM' }); } }, workDir: () => repo.main });
    await assert.rejects(() => other.execute({ op: 'set', id: '1' }, {}), /别的错/);
    assert.throws(() => rethrowUnlessLedgerRoot(Object.assign(new Error('x'), { code: 'BOOM' })), /x/);
  } finally {
    repo.cleanup();
  }
});
