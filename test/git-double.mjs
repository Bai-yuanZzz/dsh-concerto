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
import assert from 'node:assert/strict';

const done = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const failed = (code = 1, stderr = '') => ({ code, stdout: '', stderr: '' });

// #403 示范（不改替身的作答逻辑）：路径比较先归一。命令串里的目录可能写成 8.3 短名、
// 反斜杠或正斜杠，与夹具给的 dir 串面不同 —— 归一后再判包含，断言才不会因「同一目录的
// 另一种写法」而假红（#397 的 CI 就是这么红掉的）。语义级证明见 test/fixtures/path-forms.mjs。
const normPath = (s) => String(s).replace(/\\/g, '/').toLowerCase();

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
      // #403：两侧都归一后再判包含（见上面 normPath 的说明）。
      assert.ok(normPath(line).includes(normPath(needle)), `替身收到的命令没点名 ${needle}：${line}`);
    }
    return hit.answer(line);
  };
}
