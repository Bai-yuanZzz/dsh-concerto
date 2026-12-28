/**
 * npm 系测试闸：脚本族识别、段切分、生命周期接管。
 *
 * 从 lib/concerto-dispatch.js 拆分而来（#89），纯搬家，未改逻辑。
 */



/**
 * npm 系命令：闸把脚本交给它们，等于把「跑哪条命令」的决定权交回 cwd（副本）。
 * 不锚段首——`cross-env NODE_ENV=test npm run x`、`env npm test` 这类前置包装同样是再派发。
 */
const NPM_FAMILY = /(?:^|\s)(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?(?:\s|$)/i;

/**
 * 按 shell 分隔符切段，用来找命令里**任何位置**的 npm 系再派发（`node prep.js && npm run test:unit`）。
 * 引号内容对检测不可见（`node -e "console.log('npm test')"` 不算再派发）。
 * 已知上限：`sh -c "npm run x"` 这类外层包装器里的再派发因此检测不到——宁可漏报，不为它加 shell 解析器。
 */
export function shellSegments(cmd) {
  const out = [];
  let cur = '';
  let quote = null;
  for (const ch of String(cmd)) {
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '&' || ch === '|' || ch === ';' || ch === '\n' || ch === '\r') { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

export const delegatesToNpm = (cmd) => shellSegments(cmd).some((s) => NPM_FAMILY.test(s));

/**
 * 本仓「跑全量测试」的脚本名（#371）：副本 worker 跑一次就是十分钟起，而它的成果此刻
 * 一个 commit 都没落 —— 烧钱换不来任何结论（合并闸会在主干上跑全量）。
 * `test` = 静态自检 + 分片全量；`test:single` = 静态自检 + 单进程全量，代价同级，一起拦。
 */
const FULL_TEST_SCRIPTS = new Set(['test', 'test:single']);

/**
 * 取 from 起第一个「真词」（跳过 `--silent`、`-s` 这类开关词），并去掉可能的引号。
 */
function nextWord(argv, from) {
  for (let i = from; i < argv.length; i += 1) {
    const word = argv[i];
    if (!word || word.startsWith('-')) continue;
    return { word: word.replace(/^['"]|['"]$/g, ''), at: i };
  }
  return { word: '', at: -1 };
}

/**
 * 去掉重定向残留：shellSegments 在 `&` 处切段，`2>&1` 会留下 `2>` 与 `1` 两个词；
 * `> .out.txt` 的输出文件名也是独立一个词。不滤掉就会被当成测试目标 → 单文件跑被判成全量
 * （#371 审校：`node --test test/a.test.mjs 2>&1` 正是 deny 回执自己推荐的那条命令）。
 */
function stripRedirects(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    const word = argv[i];
    const op = /^\d*[<>]/.exec(word);
    if (!op) { out.push(word); continue; }
    // 操作符后面那个词是重定向目标（`> .out.txt`、`2>&1` 切出来的 `1`），一并丢掉；
    // `2>/dev/null` 这种操作符自带目标的写法只丢自己。
    if (word.length === op[0].length && i + 1 < argv.length) i += 1;
  }
  return out;
}

/**
 * `node … --test` 的全量写法：`--test` 后跟通配（`test/*.test.mjs`）、目录（`test/`、`test`）或什么都不跟
 * （默认扫全仓）= 全量；跟明确的测试文件（`test/a.test.mjs`）= 只跑那几个，放行。
 */
function bareNodeTest(argv) {
  if (!/^(?:node|node\.exe)$/i.test(argv[0] ?? '')) return false;
  const at = argv.indexOf('--test');
  if (at < 0) return false;
  const targets = stripRedirects(argv.slice(at + 1)).filter((word) => !word.startsWith('-'));
  if (!targets.length) return true;
  return targets.some((target) => /[*?]/.test(target) || !/\.(?:mjs|cjs|jsx?|ts)$/i.test(target));
}

/**
 * 命令串里有没有「跑全量测试」的一段；返回命中的那一段（回执原样引用它，便于自证），没有返回 ''。
 *
 * 逐段判 argv，**不用** `includes('npm test')`：`echo "npm test"` 落进引号已被 shellSegments 隐藏；
 * `npm --silent test` 与 `npm run --silent test` 同仓另一处（merge-test-gate 的「测试闸⓪」）就当 npm test，
 * 取脚本名时跳过开关词才不至于一处拦一处放。
 * `--test-name-pattern` 只在**真执行者**那里豁免：本仓 `npm test` = `node scripts/run-tests-sharded.mjs`，
 * 那个脚本只认 `--dry`，筛选参数传不下去 —— `npm test -- --test-name-pattern=x` 在副本里照样跑满全量。
 * `--dry` 两种写法同等豁免（`node scripts/run-tests-sharded.mjs --dry` 与 `npm test -- --dry`）：
 * 它落在装箱阶段、只打印计划不跑用例，同一件事不许一放一拒（#371 审校）。
 * 已知上限（宁可漏报也不误伤，收口要按段首锚定命令名、改动面大）：`sh -c "npm test"`、`bash scripts/x.sh`
 * 这类外层包装里的再派发看不见；`npx node --test test/` 的 npx 前缀、`node --test-concurrency=2 test/*`
 * 的 `--test-*` 变体、反引号包裹（`` `npm test` ``）都判不出来；`echo npm test`（裸词、没引号）会误伤。
 */
export function fullTestSegment(cmd) {
  for (const seg of shellSegments(cmd)) {
    const argv = seg.split(/\s+/);
    // 豁免只给真被执行的那一段：node 自己认 `--test-name-pattern`，npm 脚本转发不下去。
    if (/^(?:node|node\.exe)$/i.test(argv[0] ?? '') && argv.includes('--test')
      && argv.some((word) => /^--test-name-pattern/i.test(word))) continue;
    if (/(?:^|\s)node\s+\S*run-tests-sharded\.mjs(?:\s|$)/.test(seg)) {
      // `--dry` 只跑到装箱阶段打印计划（scripts/run-tests-sharded.mjs 的 DRY），一条测试都不跑。
      if (/(?:^|\s)--dry(?:\s|$)/.test(seg)) continue;
      return seg;
    }
    if (bareNodeTest(argv)) return seg;
    if (!NPM_FAMILY.test(seg)) continue;
    const at = argv.findIndex((word) => /^(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?$/i.test(word));
    if (at < 0) continue;
    const sub = nextWord(argv, at + 1);
    const name = sub.word === 'run' ? nextWord(argv, sub.at + 1).word : sub.word;
    if (!name || !FULL_TEST_SCRIPTS.has(name)) continue;
    // `--dry` 与上面 sharded 分支同一条理由，只是判据要排在「按脚本名认全量」之后：
    // `--dry` 是**转发给脚本**的参数（`npm test -- --dry` 落成 `run-tests-sharded.mjs --dry`），
    // 不是 npm 自己的开关，所以只能看脚本名**之后**还剩什么。实测它 37s 只打印装箱计划
    // `[plan] 文件 161 个，分 3 组`，一条用例都不跑；此前同一件事两种写法一放一拒（#371 审校）。
    const after = argv.slice(sub.word === 'run' ? sub.at + 1 : sub.at);
    const scriptAt = after.indexOf(name);
    if (scriptAt >= 0 && after.slice(scriptAt + 1).some((word) => /^--dry$/i.test(word))) continue;
    return seg;
  }
  return '';
}

/**
 * 闸接管 npm 生命周期：按 pretest → test → posttest 逐段跑**原文**（存在才跑，依次）。
 * 返回 null = 全过；否则 { stage, run, error } 指出第一段没跑成/没过的。
 */
export async function runLifecycle(stages, opts, runCommand) {
  for (const stage of stages) {
    let run = null;
    try {
      run = await runCommand(stage.script, opts);
    } catch (error) {
      return { stage, error };
    }
    if (!run || run.timedOut || run.code === null || run.code !== 0) return { stage, run };
  }
  return null;
}

/**
 * 把一条 issue 的副本合并回主工作目录（git worktree）：
 * 先查主工作树脏不脏，再提交副本改动、`git merge --no-ff issue-<id>`。冲突一律不落地。
 *
 * @param {{issue?:object, dir?:string, runCommand?:Function, allowDrift?:boolean, rebased?:boolean, skipReview?:boolean, skipAudit?:boolean}} opts
 *        rebased=true 表示冲突已在副本里解掉了（merger 干完活），合并提交据此再走一次
 *        skipReview=true 显式跳过审校闸（账本留痕 reviewSkip），其余情况无 PASS 一律拒
 *        skipAudit=true  显式跳过判据闸（账本留痕 auditSkip）；审计票是可选人工复核，
 *                        无票不影响合并，但 audit.verdict==='FAIL' 仍然拒（AUDIT_FAILED）
 *        skipTest=true   显式跳过测试闸（账本留痕 testSkip）；默认在**合并树**上跑 npm test
 *                        （#189：merge --no-commit 之后、commit 之前；副本改写 scripts.test 时
 *                        由闸接管：目标三段原文 + npm 系拒）
 * @returns {Promise<{ok:boolean, code?:string, reason?:string, mergedTree?:string, backup?:string, conflicts?:string[]}>}
 */
