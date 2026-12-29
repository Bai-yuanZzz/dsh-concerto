// #422：`copy-merged-nonbase-branch` 判据 —— 副本里混进兄弟 issue 分支必撞 squash 冲突。
// 夹具走真 git（真仓 + 真 merge commit）：同进程序内的假数据只证明判据模块还活着，证不了历史形状。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkDiff, formatReport } from '../lib/constraint-engine.js';
import { BUILTIN } from '../lib/constraint-defs.js';
import { MAX_EVIDENCE } from '../lib/constraint-util.js';

const ID = 'copy-merged-nonbase-branch';

function git(dir, ...args) {
  return execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

function newRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-copy-merge-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.invalid');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
  commit(dir, 'init', 'init.txt');
  return dir;
}

function commit(dir, message, file) {
  writeFileSync(join(dir, file), `${message}\n`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', message);
}

function run(dir) {
  return checkDiff(dir, { constraints: BUILTIN });
}

test('#422 ① 副本并了兄弟 issue 分支 → FAIL（第二父不在主干上）', () => {
  const dir = newRepo();
  try {
    git(dir, 'checkout', '-q', '-b', 'issue-a');
    commit(dir, 'a', 'a.txt');
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'checkout', '-q', '-b', 'issue-b');
    commit(dir, 'b', 'b.txt');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge issue-a', 'issue-a');

    const res = run(dir);
    assert.equal(res.verdict, 'FAIL', JSON.stringify(res));
    const hit = res.hits.find((h) => h.id === ID);
    assert.ok(hit, `应命中 ${ID}：${JSON.stringify(res.hits)}`);
    assert.equal(hit.level, 'FAIL');
    // #430：断言的是 `formatReport` 的产物 —— 证据在 lib/constraint-engine.js:99 处按 MAX_EVIDENCE 切片，
    // 只查 raw `hits[].evidence` 时，截断把结论与建议吃掉这件事在测试里根本暴露不出来。
    const report = formatReport(res);
    assert.match(report, /并入的是兄弟单 refs\/heads\/issue-a/, `报告要点名那条兄弟 ref：${report}`);
    assert.match(report, /主干 main（[0-9a-f]{7}）/, `报告要写明跟哪份主干比：${report}`);
    assert.ok(hit.evidence.length <= MAX_EVIDENCE, `证据要一条就落进 ${MAX_EVIDENCE} 字：${hit.evidence}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#422 ② 副本并 origin/main → PASS（第二父就是主干 tip）', () => {
  const dir = newRepo();
  try {
    git(dir, 'checkout', '-q', '-b', 'issue-b');
    commit(dir, 'b', 'b.txt');
    git(dir, 'checkout', '-q', 'main');
    commit(dir, 'c', 'c.txt');
    const mainSha = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'update-ref', 'refs/remotes/origin/main', mainSha);
    git(dir, 'checkout', '-q', 'issue-b');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge origin/main', 'origin/main');

    const res = run(dir);
    assert.equal(res.verdict, 'PASS', JSON.stringify(res));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#422 ③ 副本没有 merge commit → PASS', () => {
  const dir = newRepo();
  try {
    git(dir, 'checkout', '-q', '-b', 'issue-b');
    commit(dir, 'b', 'b.txt');
    commit(dir, 'b2', 'b2.txt');
    const res = run(dir);
    assert.equal(res.verdict, 'PASS', JSON.stringify(res));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#422 ④ 并过 origin/main 之后又并兄弟单 → 仍 FAIL（追主干不洗白兄弟分支）', () => {
  const dir = newRepo();
  try {
    git(dir, 'checkout', '-q', '-b', 'issue-a');
    commit(dir, 'a', 'a.txt');
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'checkout', '-q', '-b', 'issue-b');
    commit(dir, 'b', 'b.txt');
    const mainSha = git(dir, 'rev-parse', 'main');
    git(dir, 'update-ref', 'refs/remotes/origin/main', mainSha);
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge origin/main', 'origin/main');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge issue-a', 'issue-a');

    const res = run(dir);
    assert.equal(res.verdict, 'FAIL', JSON.stringify(res));
    assert.equal(res.hits.filter((h) => h.id === ID).length, 1, '只报兄弟分支那一处，主干那次不算');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #427 ⑤：副本零自有提交、上来就 `git merge --no-ff issue-<兄弟单>`。旧实现见「HEAD 是 merge 且第一父在主干上」
// 就当它是 CI 套在分支外面的合成 merge，改判 HEAD^2 —— 这一形状正好被跳过（#427 漏判的真形状）。
test('#427 ⑤ 副本零自有提交、直接并兄弟单 → FAIL（旧实现漏判的形状）', () => {
  const dir = newRepo();
  try {
    git(dir, 'checkout', '-q', '-b', 'issue-a');
    commit(dir, 'a', 'a.txt');
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'checkout', '-q', '-b', 'issue-b'); // 分支头就是主干 tip，自己一笔提交都没有
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge issue-a', 'issue-a');

    const res = run(dir);
    assert.equal(res.verdict, 'FAIL', JSON.stringify(res));
    const hits = res.hits.filter((h) => h.id === ID);
    assert.equal(hits.length, 1, JSON.stringify(res.hits));
    // #430：subject 让位给「哪条 ref + 跟谁比」（80 字放不下四样东西），断言随之从 subject 换成报告。
    const report = formatReport(res);
    assert.match(report, /并入的是兄弟单 refs\/heads\/issue-a/, `证据要点名那条兄弟 ref：${report}`);
    assert.match(report, /主干 main（[0-9a-f]{7}）/, `证据要点名比对的是哪个主干 ref：${report}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #427 ⑥：本地合并模式下 `main` 领先 `origin/main` 是常态（squash 只在远端发生）。
// 旧实现远程优先，拿旧的那份 origin/main 当主干 tip，会把「副本追本地主干」误报成并兄弟单。
test('#427 ⑥ 本地 main 领先 origin/main、副本 merge 本地 main → PASS', () => {
  const dir = newRepo();
  try {
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD'); // origin/main 停在 init
    git(dir, 'checkout', '-q', '-b', 'issue-b');
    commit(dir, 'b', 'b.txt');
    git(dir, 'checkout', '-q', 'main');
    commit(dir, 'c', 'c.txt'); // 只在本地主干上
    git(dir, 'checkout', '-q', 'issue-b');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge main', 'main');

    const res = run(dir);
    assert.equal(res.verdict, 'PASS', JSON.stringify(res));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #427 ⑦：同一分支的两个 ref 各有独占提交（远端被重写 / 本地 rebase 过）时判不出主干 tip ——
// 真有 merge 要判时宁可整轮 UNKNOWN（合并闸按 CONSTRAINT_UNVERIFIED 拒），也不随手挑一个继续判。
test('#427 ⑦ origin/main 与 main 已分叉、副本里有兄弟 merge → UNKNOWN（判不了 ≠ 通过）', () => {
  const dir = newRepo();
  try {
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(dir, 'checkout', '-q', '-b', 'remote-side');
    commit(dir, 'r', 'r.txt');
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD'); // 远端侧前进了
    git(dir, 'checkout', '-q', 'main');
    commit(dir, 'c', 'c.txt'); // 本地侧也前进了：两边分叉
    git(dir, 'checkout', '-q', '-b', 'issue-a');
    commit(dir, 'a', 'a.txt');
    git(dir, 'checkout', '-q', '-b', 'issue-b', 'main');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge issue-a', 'issue-a');

    const res = run(dir);
    assert.equal(res.verdict, 'UNKNOWN', JSON.stringify(res));
    assert.match(String(res.reason ?? ''), /已分叉/, JSON.stringify(res));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #427 ⑧：同样的主干 ref 分叉，但副本零 merge commit —— 这条判据无事可判。
// 旧顺序（先解析主干 tip 再取区间）把它也判成 UNKNOWN，于是一处 ref 分叉冻结全部单的合并（#426 审校中危）。
test('#427 ⑧ origin/main 与 main 已分叉、副本零 merge → PASS（无事可判就放行）', () => {
  const dir = newRepo();
  try {
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(dir, 'checkout', '-q', '-b', 'remote-side');
    commit(dir, 'r', 'r.txt');
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(dir, 'checkout', '-q', 'main');
    commit(dir, 'c', 'c.txt');
    git(dir, 'checkout', '-q', '-b', 'issue-b');
    commit(dir, 'b', 'b.txt'); // 只有自己一笔提交，没有 merge commit

    const res = run(dir);
    assert.equal(res.verdict, 'PASS', JSON.stringify(res));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #427 ⑨：本单要修的现场。副本 `git merge origin/main` 之后，主干（squash 仓）被重写/被快进到别处，
// 那笔快照于是不再是新主干的祖先 —— 但它**没有任何活分支指着**，它不是兄弟单，不许判 FAIL。
// 「兄弟单」用 `issue-*` 登记集合认，祖先关系只是快路径（squash 仓里祖先关系不是不变量）。
test('#427 ⑨ 并过 origin/main、主干随后被重写 → PASS（第二父是老主干快照，不是活分支）', () => {
  const dir = newRepo();
  try {
    const initSha = git(dir, 'rev-parse', 'HEAD');
    commit(dir, 'm1', 'm1.txt');
    const oldMain = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'update-ref', 'refs/remotes/origin/main', oldMain);
    git(dir, 'checkout', '-q', '-b', 'issue-b', initSha); // 副本从 init 长出去，主干已前进一步
    commit(dir, 'b', 'b.txt');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge origin/main', 'origin/main');
    assert.equal(git(dir, 'rev-list', '--merges', '--count', `${initSha}..HEAD`), '1', '前置：副本里真有一笔并主干的 merge');
    // 主干被 squash 重写：从 init 重新长出一条历史，旧快照 oldMain 不在新主干祖先里
    git(dir, 'checkout', '-q', '--detach', 'main');
    git(dir, 'reset', '-q', '--hard', initSha);
    commit(dir, 'm3', 'm3.txt');
    const newMain = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'update-ref', 'refs/heads/main', newMain);
    git(dir, 'update-ref', 'refs/remotes/origin/main', newMain);
    git(dir, 'checkout', '-q', 'issue-b');
    // 前提：老快照既不是新主干祖先，也没有任何 ref 指着它
    assert.throws(() => git(dir, 'merge-base', '--is-ancestor', oldMain, newMain));
    assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', oldMain), '');

    const res = run(dir);
    assert.equal(res.verdict, 'PASS', JSON.stringify(res));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #427 ⑩：远端单分支头被并进来 → FAIL，证据点名叫出那条 ref（整条证据不超 `MAX_EVIDENCE`）。
test('#427 ⑩ 第二父是 refs/remotes/origin/issue-99 → FAIL，证据点名那条 ref', () => {
  const dir = newRepo();
  try {
    git(dir, 'checkout', '-q', '--detach', 'main');
    commit(dir, 'x', 'x.txt');
    git(dir, 'update-ref', 'refs/remotes/origin/issue-99', 'HEAD');
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'checkout', '-q', '-b', 'issue-b');
    commit(dir, 'b', 'b.txt');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge sibling', 'origin/issue-99');

    const res = run(dir);
    assert.equal(res.verdict, 'FAIL', JSON.stringify(res));
    const hits = res.hits.filter((h) => h.id === ID);
    assert.equal(hits.length, 1, JSON.stringify(res.hits));
    assert.ok(hits[0].evidence.includes('refs/remotes/origin/issue-99'), hits[0].evidence);
    assert.ok(hits[0].evidence.indexOf('refs/remotes/origin/issue-99') < 80, `ref 要落在前 80 字内：${hits[0].evidence}`);
    // #430：最长的远端 ref 也要整条落进渲染窗口（截断处之外的东西读侧看不到）。
    assert.ok(hits[0].evidence.length <= MAX_EVIDENCE, `证据要落进 ${MAX_EVIDENCE} 字：${hits[0].evidence}`);
    assert.match(formatReport(res), /refs\/remotes\/origin\/issue-99；主干 main（[0-9a-f]{7}）/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #427 ⑪：既不是主干祖先、也不在 issue-* 登记集合里的活分支 —— 判不出它是什么，宁可 UNKNOWN。
test('#427 ⑪ 第二父是认不出的活分支（feature-x）→ UNKNOWN（判不了 ≠ 通过）', () => {
  const dir = newRepo();
  try {
    git(dir, 'checkout', '-q', '-b', 'feature-x');
    commit(dir, 'x', 'x.txt');
    git(dir, 'checkout', '-q', '-b', 'issue-b', 'main');
    commit(dir, 'b', 'b.txt');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge feature-x', 'feature-x');

    const res = run(dir);
    assert.equal(res.verdict, 'UNKNOWN', JSON.stringify(res));
    assert.match(String(res.reason ?? ''), /判不出它是什么/, JSON.stringify(res));
    assert.match(String(res.reason ?? ''), /feature-x/, JSON.stringify(res));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #427 ⑫：本地单分支头（没有远端）同样按登记集合认出来 → FAIL，证据点名 refs/heads/issue-98。
test('#427 ⑫ 第二父是 refs/heads/issue-98（本地单分支）→ FAIL，证据点名那条 ref', () => {
  const dir = newRepo();
  try {
    git(dir, 'checkout', '-q', '-b', 'issue-98');
    commit(dir, 'x', 'x.txt');
    git(dir, 'checkout', '-q', '-b', 'issue-b', 'main');
    commit(dir, 'b', 'b.txt');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge issue-98', 'issue-98');

    const res = run(dir);
    assert.equal(res.verdict, 'FAIL', JSON.stringify(res));
    const hits = res.hits.filter((h) => h.id === ID);
    assert.equal(hits.length, 1, JSON.stringify(res.hits));
    assert.ok(hits[0].evidence.includes('refs/heads/issue-98'), hits[0].evidence);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #427 ⑬：CI（`ci.yml` 的 `pull_request` checkout 没传 ref）检出的不是分支头，而是 GitHub 造的合成 merge
// `refs/pull/N/merge`：第一父 = 主干 tip、第二父 = PR 头，`actions/checkout` 把它留在 `refs/remotes/pull/N/merge`。
// 它与 ⑤ 的形状**一模一样**（第一父同样是主干 tip），唯一的区别是只有那条 pull ref 指着它 ——
// 那是宿主检出的外壳，不是「副本并了谁」，拿它判等于把 PR 自己的头当兄弟单
// （#427 第二次 CI 红就是这么来的：`merge f1611c70 并入的 383053c8c111 是兄弟单分支 refs/remotes/origin/issue-427 的头`）。
test('#427 ⑬ CI 的合成 merge 外壳（HEAD 游离、第一父=主干 tip）→ PASS，不把 PR 自己的头当兄弟单', () => {
  const dir = newRepo();
  try {
    git(dir, 'checkout', '-q', '-b', 'issue-427');
    commit(dir, 'p', 'p.txt');
    const prHead = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'update-ref', 'refs/remotes/origin/issue-427', prHead);
    const mainSha = git(dir, 'rev-parse', 'main');
    git(dir, 'update-ref', 'refs/remotes/origin/main', mainSha);
    // GitHub 在主干上造外壳：第一父 = 主干 tip、第二父 = PR 头，检出点落在外壳上
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'Merge pull request #119', 'refs/remotes/origin/issue-427');
    const shell = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'reset', '-q', '--hard', mainSha); // 本地主干退回 tip：外壳不被任何本地分支指着（CI 就是这样）
    git(dir, 'update-ref', 'refs/remotes/pull/119/merge', shell); // actions/checkout 检出的就是这条 ref
    git(dir, 'checkout', '-q', '--detach', shell);
    // 前置：这就是那笔外壳 —— 第一父是主干 tip、宿主用 refs/remotes/pull/119/merge 指着它、第二父是 PR 头
    assert.equal(git(dir, 'rev-parse', 'HEAD^1'), mainSha, '前置：外壳第一父就是主干 tip');
    assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', '--points-at', shell), 'refs/remotes/pull/119/merge',
      '前置：只有宿主写的 pull ref 指着外壳');
    assert.equal(git(dir, 'rev-parse', 'HEAD^2'), prHead, '前置：外壳第二父是 PR 头');

    const res = run(dir);
    assert.equal(res.verdict, 'PASS', JSON.stringify(res));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #427 ⑭：外壳识别不许把真案子放过 —— 普通 merge（第一父不是主干 tip）、并的是兄弟单分支头，HEAD 在本单分支上，
// 照样 FAIL。它守的是「跳过 HEAD 自己那一笔」不能只看形状：真正把外壳与 ⑤ 分开的是 `refs/pull/*/merge`。
test('#427 ⑭ 第一父 ≠ 主干 tip 的普通 merge 并了 issue-* → 仍 FAIL', () => {
  const dir = newRepo();
  try {
    git(dir, 'checkout', '-q', '-b', 'issue-98');
    commit(dir, 'x', 'x.txt');
    git(dir, 'checkout', '-q', '-b', 'issue-b', 'main');
    commit(dir, 'b', 'b.txt');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge issue-98', 'issue-98');
    assert.notEqual(git(dir, 'rev-parse', 'HEAD^1'), git(dir, 'rev-parse', 'main'), '前置：第一父不是主干 tip');

    const res = run(dir);
    assert.equal(res.verdict, 'FAIL', JSON.stringify(res));
    const hits = res.hits.filter((h) => h.id === ID);
    assert.equal(hits.length, 1, JSON.stringify(res.hits));
    assert.ok(hits[0].evidence.includes('refs/heads/issue-98'), hits[0].evidence);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #427 ⑮：外壳的第一父是「造外壳那一刻的主干 tip」。主干在 workflow 跑起来之前又前进了一步（别的单合进去了），
// 第一父就是**旧** tip —— 判据不能因此认不出外壳而重新红一遍，按祖先关系判即可。
test('#427 ⑮ 外壳第一父是旧主干 tip（主干已前进）→ 仍 PASS', () => {
  const dir = newRepo();
  try {
    git(dir, 'checkout', '-q', '-b', 'issue-427');
    commit(dir, 'p', 'p.txt');
    git(dir, 'update-ref', 'refs/remotes/origin/issue-427', 'HEAD');
    const oldMain = git(dir, 'rev-parse', 'main');
    git(dir, 'update-ref', 'refs/remotes/origin/main', oldMain);
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'Merge pull request #120', 'refs/remotes/origin/issue-427');
    const shell = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'reset', '-q', '--hard', oldMain);
    git(dir, 'update-ref', 'refs/remotes/pull/120/merge', shell);
    commit(dir, 'm2', 'm2.txt'); // 主干又前进一步：外壳第一父成了旧 tip
    git(dir, 'update-ref', 'refs/remotes/origin/main', git(dir, 'rev-parse', 'HEAD'));
    git(dir, 'checkout', '-q', '--detach', shell);
    assert.equal(git(dir, 'rev-parse', 'HEAD^1'), oldMain, '前置：外壳第一父是旧主干 tip');
    assert.equal(git(dir, 'rev-parse', 'origin/main'), git(dir, 'rev-parse', 'main'), '前置：主干 tip 已前进');

    const res = run(dir);
    assert.equal(res.verdict, 'PASS', JSON.stringify(res));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #430 ⑯：兄弟分支**合并后被删**（GitHub 仓库默认开着 delete_branch_on_merge，squash 进主干后远端那条
// `issue-*` 就没了）。那笔兄弟 merge 的第二父既不是当前主干祖先、也没有任何 ref 再指着它 —— 与「老主干快照」
// 同一个形状，只能放行。这是「检测窗口 = 分支还活着」的代价（方向是放过不是误杀），夹具把它钉住：
// 下一轮谁把这条 PASS 当漏判「修回去」，先看这里 —— 判据认的是当前 ref 形状，删掉 ref 的证据它看不见。
test('#430 ⑯ 兄弟分支已被删（合并后删分支）→ PASS，不把认不出的历史快照当兄弟单', () => {
  const dir = newRepo();
  try {
    git(dir, 'checkout', '-q', '-b', 'issue-a');
    commit(dir, 'a', 'a.txt');
    git(dir, 'update-ref', 'refs/remotes/origin/issue-a', 'HEAD'); // 推过远端
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'checkout', '-q', '-b', 'issue-b');
    commit(dir, 'b', 'b.txt');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge issue-a', 'issue-a');
    assert.equal(run(dir).verdict, 'FAIL', '前置：分支还在时这条判据认得出它是兄弟单');
    // 分支被删：本地与远端两条 ref 都没了（GitHub 合并后删的就是远端那条）
    git(dir, 'update-ref', '-d', 'refs/remotes/origin/issue-a');
    git(dir, 'branch', '-D', 'issue-a');
    assert.equal(git(dir, 'for-each-ref', '--format=%(refname)', '--points-at', 'HEAD^2'), '',
      '前置：没有任何 ref 还指着那笔第二父');

    const res = run(dir);
    assert.match(formatReport(res), /VERDICT: PASS/, JSON.stringify(res.hits));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});