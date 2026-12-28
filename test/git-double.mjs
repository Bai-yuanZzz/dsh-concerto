// #211：按命令作答的 git 替身。
//
// 老替身（review-coverage / gate-evidence）不看命令串，`git ` 开头一律 `exit 0`：
// #210 把 `git merge-base --is-ancestor` 预判提到闸前之后，这批夹具的副本分支全被
// 读成「已是主干祖先」→ ALREADY_MERGED，整片假绿 —— 还逼着实现在闸里加了第二道
// `rev-list --count` 确认来迁就测试。这里把它反过来：
//
//   1. 每条命令按形状查表作答，答案是「这个夹具世界里这条命令的诚实结果」，不是「成功」；
//   2. 命名分支/仓库的命令当场断言命令串里真的有那条分支名、那个目录；
//   3. 默认分支**抛错** —— 未知命令 = 夹具没准备好，不许静默返回成功。
//
// 加新预判时：先在这里补一条答案，替身就会如实回答；漏补则用例变红并指出是哪条命令，
// 不会再出现「实现多一条命令、夹具继续全绿」。
//
// #397：`must` 里的目录按**物理路径**比，不按字面。同一个目录有好几种写法 —— 8.3 短名
// （CI 上 `tmpdir()` 给的 `C:\Users\RUNNER~1\...`）与长名（`ledgerWorktreePath` 用
// `realpathSync.native` 存进台账的那份）、junction 与真身、`a/../b`；命令串里那份和夹具
// 手里那份常常不是同一种，字面 `includes` 会把「指的就是这个仓库」判成「指了别处」。
import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isAbsolute, resolve, sep } from 'node:path';

import { assertPathAgnostic } from './fixtures/path-forms.mjs';

const done = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const failed = (code = 1, stderr = '') => ({ code, stdout: '', stderr: '' });

const isPathLike = (s) => isAbsolute(s) || s.includes('/') || s.includes(sep);

/** 归一成物理路径；目录不存在（夹具里的假路径）退回 `resolve` 的归一结果。 */
function canonicalPath(p) {
  const abs = resolve(p);
  try { return realpathSync.native(abs); } catch { /* 解不出真身就换下一个口径 */ }
  try { return realpathSync(abs); } catch { return abs; }
}

// Windows 文件系统不区分大小写，大小写不同的两种写法是同一个目录。
const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);

/** child 就是 parent 或落在它下面（前缀补齐分隔符，别让 `a/bc` 冒充 `a/b` 的子路径）。 */
function under(child, parent) {
  const c = fold(child);
  const p = fold(parent);
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}

/**
 * 命令串点名了某个目录吗 —— 含它下面的子路径：命令常指向 `dir/.Concerto/worktrees/issue-x`，
 * 只要那份拼法归一后落在 `dir` 里就算点了名。
 */
function mentions(line, needle) {
  if (line.includes(needle)) return true;
  // 分支名、命令片段这类非路径只认字面：拿 resolve 去比，`issue-397` 会跟任何相对 token 假匹配。
  if (!isPathLike(needle)) return false;
  const want = canonicalPath(needle);
  return (line.match(/"[^"]*"|\S+/g) ?? []).some((token) => {
    const raw = token.replace(/^"+|"+$/g, '');
    return isPathLike(raw) && under(canonicalPath(raw), want);
  });
}

/**
 * @param {object} opts
 * @param {string} opts.issueId  夹具的单号 —— 断言命令里真的出现 `issue-<id>`
 * @param {string} opts.dir      夹具的仓库目录 —— 断言 `-C` 指向它（不是别的仓库）
 * @param {object} [opts.npmTest] `npm test` 的答案，默认全过
 * @param {object} [opts.audit]   判据引擎子进程（argv 数组）的答案，默认 PASS
 * @returns {(cmd: string|string[], opts?: object) => Promise<object>} runCommand 替身
 */
export function gitDouble({
  issueId,
  dir,
  npmTest = done('ok\n'),
  audit = done(JSON.stringify({ verdict: 'PASS', hits: [], warnings: [], protectedCore: { error: '', hits: [], weakened: [] } })),
} = {}) {
  assert.ok(issueId, 'gitDouble 需要 issueId：替身要断言命令里的分支名');
  assert.ok(dir, 'gitDouble 需要 dir：替身要断言 -C 指向夹具仓库');

  const branch = `issue-${issueId}`;
  // 表：命令形状 → 答案 → 必须出现在命令串里的内容。
  // 顺序有意义（`rev-parse -q --verify MERGE_HEAD` 要排在 `rev-parse MERGE_HEAD` 前）。
  const rules = [
    // 判据引擎子进程：argv 数组形态，不是 shell 串。夹具里它永远回 PASS。
    { when: (line) => line.includes('constraint-cli.mjs'), answer: () => audit, must: [] },

    // #210 祖先预判：夹具的分支**还没**合进 HEAD，诚实答案是 exit 1（不是祖先）。
    // 老替身回 0 → 「已是祖先」→ ALREADY_MERGED，正是本单要堵的那片假绿。
    { when: (line) => line.includes('merge-base --is-ancestor'), answer: () => failed(1), must: [branch, dir] },
    // 二次确认（#210）：分支上有 1 个没进 HEAD 的提交，与「不是祖先」自洽。
    { when: (line) => line.includes('rev-list --count HEAD..'), answer: () => done('1\n'), must: [branch, dir] },

    // 合并三步：合并树能就绪、能提交、能撤。
    { when: (line) => /merge --no-ff --no-commit/.test(line), answer: () => done(), must: [branch, dir] },
    { when: (line) => /commit --no-edit/.test(line), answer: () => done(), must: [dir] },
    { when: (line) => line.includes('merge --abort'), answer: () => done(), must: [dir] },

    // 现场取证：主树与副本都干净；还没进合并，所以 MERGE_HEAD 不存在（exit 1，不是 0）。
    // 不带 -C 的那条按 cwd 问（真实调用方就是这么发的），点名不了目录，单独放行。
    { when: (line) => line === 'git status --porcelain', answer: () => done(), must: [] },
    { when: (line) => line.includes('status --porcelain'), answer: () => done(), must: [dir] },
    { when: (line) => line.includes('diff --name-only HEAD'), answer: () => done(), must: [dir] },
    { when: (line) => line.includes('rev-parse -q --verify MERGE_HEAD'), answer: () => failed(1), must: [dir] },
    { when: (line) => line.includes('rev-parse MERGE_HEAD'), answer: () => failed(1), must: [dir] },
    { when: (line) => line.includes('rev-parse HEAD HEAD^{tree}'), answer: () => done(`${'a'.repeat(40)}\n${'b'.repeat(40)}\n`), must: [dir] },

    // 测试闸：由各夹具自己给答案（红/绿）。
    { when: (line) => line === 'npm test', answer: () => npmTest, must: [] },
  ];

  return async (cmd) => {
    const line = Array.isArray(cmd) ? cmd.join(' ') : String(cmd);
    const hit = rules.find((rule) => rule.when(line));
    // 默认分支抛错 —— 「一律成功」正是这批假绿的来源，不许在这里兜底成 exit 0。
    if (!hit) assert.fail(`替身没准备这条命令 ${line}`);
    for (const needle of hit.must) {
      assert.ok(mentions(line, needle), `替身收到的命令没点名 ${needle}：${line}`);
    }
    return hit.answer(line);
  };
}

// #403 示范：本文件的 `must` 断言就是 #397 在 CI 上红掉的那处路径比较（8.3 短名 vs 长名）。
// 替身逻辑不动，这里用 P2 夹具钉住它的「无视写法」性质 —— 但**两侧取值必须真的不同**：
// 夹具手里的目录与命令串里那份目录是同一个目录的两种写法（`..` 绕一圈 / 正斜杠 / 8.3 短名），
// 两个方向各喂一遍。两侧同值的话（`git -C ${dir} ...` + `dir`）`includes` 恒真，那段示范
// 对任何写法都会绿、永远不会红 —— 比没有更坏。下面用 `literalOnly` 把这件事反过来钉死：
// 至少有一处是字面 `includes` 会判「没点名」的，说明这段示范真的能抓到未归一实现。
//   node test/git-double.mjs
//
// 写法说明：runCommand 替身是 async，而 assertPathAgnostic 按同步函数比较返回值，所以 fn 返回
// 同一个冻结核（写法无关的常量），真正的断言在替身内部执行，失败收集起来在这次调用后统一报。
// 只在「被直接运行」时跑：别的用例 import 本文件时不该有副作用。测试进程两个信号都看 ——
// `--test-isolation=none` 下 NODE_TEST_CONTEXT 不设，只剩 execArgv 能认出来。
const directlyRun = process.argv[1]
  && existsSync(process.argv[1])
  && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  && !process.execArgv.some((arg) => arg.startsWith('--test'))
  && !process.env.NODE_TEST_CONTEXT;
if (directlyRun) {
  const failures = [];
  let literalOnly = 0; // 字面 includes 会判「没点名」的处数 —— 它是这段示范的阴性对照
  const SAME = Object.freeze({ ok: true });
  const { forms } = assertPathAgnostic((variant, primary) => {
    // 两个方向都过：夹具拿真实路径/命令串拿异体写法，以及反过来。
    for (const [dir, cmd] of [
      [primary, `git -C ${variant} merge-base --is-ancestor issue-403 main`],
      [variant, `git -C ${primary} merge-base --is-ancestor issue-403 main`],
    ]) {
      // 这一行**故意**是未归一的字面比较：它就是这段示范要证明会红的那种写法（阴性对照）。
      // 判据扫新增行时会命中它，故按判据自己的约定在本行豁免，理由同上。
      if (!cmd.includes(dir)) literalOnly += 1; // path-cmp: literal
      gitDouble({ issueId: '403', dir })(cmd).catch((err) => failures.push(err.message));
    }
    return SAME; // 写法不同但「替身接受了这条命令」这件事必须相同
  }, 'gitDouble 的点名断言');
  // 替身没有真 I/O，rejection 在微任务里就落了；等一个宏任务再收。
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(failures, [], `替身的 must 断言在部分路径写法上失败：\n${failures.join('\n')}`);
  assert.ok(literalOnly > 0, '所有写法都字面相等：这段示范恒真，证明不了归一');
  console.log(`git-double: ${forms.join(' / ')} 两个方向结论一致 ✔（其中 ${literalOnly} 处字面 includes 会误判）`);
}
