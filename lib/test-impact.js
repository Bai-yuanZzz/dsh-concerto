/**
 * 测试影响面（#361）：从本单 diff 选出「本地该跑哪些测试文件」。
 *
 * 背景：本机 `npm test` 已经 40 分钟起（#359 实测三组全部 2401s TIMEOUT），
 * 「合并闸本地跑全量」这个前提不成立。改成本地只跑被这单碰到的测试，全量交 CI。
 *
 * 口径（宁可判不了，不许假绿）：
 * - `docs-only` —— 只改文档，没有可跑的测试；
 * - `no-changes` —— diff 为空；
 * - `global-surface` —— 碰到根级配置 / 合并闸自身 / worktree 模块 / 测试夹具：
 *   选不出可信子集，映射结果虽给 `allTests`，闸按**判不了**处理（TEST_UNVERIFIED 拒）；
 * - `no-match` —— 有改动但一个测试都没匹配上（同样判不了，不静默跳过）；
 * - `selected` —— 跑这些文件；`unmatched` 里的路径如实带进回执，别让「局部绿」听起来像「全量绿」。
 *
 * 映射规则是**并集**（只会多跑，不会少跑）：模块名子串（`lib/concerto-store.js` →
 * `test/*concerto-store*.test.mjs`）∪ 测试正文引用了该模块（`... 'x.js'`）。
 * 只用子串时本仓 174 个 lib 模块里只有 26 个能映射上，加上正文引用是 141 个 —— 否则闸对
 * 大多数单只能回 `no-match`，等于把 skipTest 变成常态。
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { runCommand as defaultRunCommand } from './runner.js';

const TEST_DIR = 'test';
const TEST_FILE_RE = /\.test\.mjs$/i;
const DOC_FILE_RE = /\.(?:md|mdx)$/i;
const DOC_DIRS = ['docs/', 'changelog.d/'];

/** 全局面：改它等于改所有测试的前提（或闸自己），选不出可信子集。 */
const GLOBAL_FILES = new Set(['lib/concerto-gates-merge.js', 'lib/concerto-worktree.js']);

/** 路径归一：`\` → `/`、去掉 `./` 前缀 —— diff 输出与台账里的写法不总一致。 */
export const normPath = (p) => String(p ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');

/** 仓库里 node --test 形态的测试文件（`test/*.test.mjs`，扁平；本仓就是扁平）。读不到 dir → 空。 */
export function listTestFiles(dir) {
  try {
    return readdirSync(join(dir, TEST_DIR))
      .filter((f) => TEST_FILE_RE.test(f))
      .map((f) => `${TEST_DIR}/${f}`)
      .sort();
  } catch {
    return [];
  }
}

/** 文件名去掉所有扩展名：`concerto-store.js` → `concerto-store`，`a.test.mjs` → `a`。 */
export function moduleNameOf(p) {
  const base = normPath(p).slice(normPath(p).lastIndexOf('/') + 1);
  const dot = base.indexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

export function isDocPath(p) {
  const q = normPath(p);
  return DOC_FILE_RE.test(q) || DOC_DIRS.some((d) => q.startsWith(d));
}

export function isGlobalSurface(p) {
  const q = normPath(p);
  if (GLOBAL_FILES.has(q)) return true;
  if (q.startsWith(`${TEST_DIR}/helpers/`)) return true;
  // 根级文件（package.json / package-lock.json / vite.config.mjs / …）：没有目录，改了影响面说不清。
  return q !== '' && !q.includes('/');
}

/** 测试正文里提到哪些模块（`x.js`）：只扫**改动过**的模块名，别把 154 个测试全读一遍白扫。 */
export function testReferences({ dir, allTests = [], names = [] } = {}) {
  const wanted = [...new Set(names.map(String).filter(Boolean))];
  const out = {};
  if (wanted.length === 0) return out;
  for (const t of allTests.map(normPath)) {
    let text = '';
    try { text = readFileSync(join(dir, t), 'utf8'); } catch { continue; }
    for (const n of wanted) if (text.includes(`${n}.js`)) (out[n] ??= []).push(t);
  }
  return out;
}

/**
 * 纯函数：改动路径 + 仓库测试清单 → 该跑哪些测试文件。
 * @returns {{files:string[], reason:'selected'|'docs-only'|'no-changes'|'global-surface'|'no-match'|'too-broad',
 *            unmatched:string[], docs:string[]}}
 *   `unmatched`：既不是文档、也没匹配上任何测试的改动路径（no-match 时就是全部非文档改动）；
 *   `docs`：本次改动里的文档路径（docs-only 回执要说清改了哪些 md）。
 *   `too-broad`：选出来超过 30%（且至少 9 个）测试文件 —— 选测没意义，闸按判不了处理，`candidates` 给条数。
 */
export function impactedTests({ changed = [], allTests = [], references = {} } = {}) {
  const files = [...new Set(changed.map(normPath).filter(Boolean))];
  const tests = [...new Set(allTests.map(normPath))].sort();
  const testSet = new Set(tests);
  const base = { files: [], reason: 'selected', unmatched: [], docs: [] };

  if (files.length === 0) return { ...base, reason: 'no-changes' };

  const docs = files.filter(isDocPath);
  const rest = files.filter((p) => !isDocPath(p));
  if (rest.length === 0) return { ...base, reason: 'docs-only', docs };

  const global = rest.filter(isGlobalSurface);
  if (global.length > 0) return { ...base, files: tests, reason: 'global-surface', unmatched: global, docs };

  const picked = new Set();
  const unmatched = [];
  for (const p of rest) {
    const name = moduleNameOf(p);
    let hit = false;
    // 测试自身改动 → 直接入选（删掉的测试不在 allTests 里，自然不选：node --test 拿到不存在的路径会假红）。
    if (p.startsWith(`${TEST_DIR}/`) && testSet.has(p)) { picked.add(p); hit = true; }
    for (const t of tests) {
      if (t === p || !name) continue;
      if (moduleNameOf(t).includes(name)) { picked.add(t); hit = true; }
    }
    for (const t of references[name] ?? []) {
      const q = normPath(t);
      if (testSet.has(q)) { picked.add(q); hit = true; }
    }
    if (!hit) unmatched.push(p);
  }

  if (picked.size === 0) return { ...base, files: [], reason: 'no-match', unmatched, docs };
  const selected = [...picked].sort();
  // 碰到核心模块（比如台账/存储）会顺着正文引用把大半个套件选进来，选测就没意义了：
  // 超过 30% 且至少 9 个文件时判「太宽」→ 闸转 TEST_UNVERIFIED，交人 skipTest 或等 CI，
  // 而不是拿 40 分钟的本跑冒充「受影响面很小」。
  // ponytail: 30% 是拍的阈值（本机全量 40 分钟起 → 30% ≈ 12 分钟），套件变小或变快后按实测调。
  const tooBroad = Math.max(8, Math.ceil(tests.length * 0.3));
  if (selected.length > tooBroad) {
    return { ...base, files: [], reason: 'too-broad', candidates: selected.length, unmatched, docs };
  }
  return { ...base, files: selected, reason: 'selected', unmatched, docs };
}

/**
 * 本单的改动文件（`git diff --name-only`）。
 * **不抛**：取不到就回 `{ ok:false, code, reason }` —— 闸要能把它当「判不了」处理。
 * head 省略/'WORKTREE' = 比工作区（合并闸在 `merge --no-commit` 之后用它，工作区就是合并结果）。
 * `--no-renames`：重命名拆成「删 + 增」，改名前的模块也能匹配到它的测试（只看新名字会漏）。
 */
export async function changedFiles({ dir, base = 'HEAD', head = 'WORKTREE', runCommand = defaultRunCommand } = {}) {
  if (!dir) return { ok: false, code: 'NO_DIR', reason: '没有仓库目录' };
  if (typeof runCommand !== 'function') return { ok: false, code: 'NO_RUN_COMMAND', reason: '没有可用的 runCommand' };
  const args = ['git', '--no-optional-locks', '-C', dir, 'diff', '--name-only', '--no-renames', base];
  if (head && head !== 'WORKTREE') args.push(head);
  let res = null;
  try {
    res = await runCommand(args, { cwd: dir, timeoutMs: 60000 });
  } catch (error) {
    return { ok: false, code: 'DIFF_FAILED', reason: String(error?.message ?? error).slice(0, 300) };
  }
  if (!res || res.timedOut || res.code !== 0) {
    const why = String(res?.stderr ?? res?.stdout ?? '').trim().slice(0, 300);
    return {
      ok: false,
      code: res?.timedOut ? 'DIFF_TIMEOUT' : 'DIFF_FAILED',
      reason: why || (res?.code === null || res?.code === undefined ? 'git diff 没返回结果' : `git diff exit ${res.code}`),
    };
  }
  return { ok: true, files: [...new Set(String(res.stdout ?? '').split('\n').map(normPath).filter(Boolean))].sort() };
}

/**
 * 跑 `node --test` 前该挂的隔离预加载（#405）：`['--import', './test/helpers/coordinate-home.mjs']`。
 *
 * 守卫按**运行方式**生效，不按文件挂 —— 任何真起 `node --test` 的地方都从这里取，别手抄那段 argv：
 * 漏一处就是「新测试忘了首行 import 就去写真实 `~/.dsh`」。本仓有 helper 才加，别的仓库没有就不硬塞。
 */
export function testPreloadArgs(dir, helper = `${TEST_DIR}/helpers/coordinate-home.mjs`) {
  return dir && existsSync(join(dir, helper)) ? ['--import', `./${normPath(helper)}`] : [];
}

/** 选测命令：`node [--import <隔离 helper>] --test <files…>`。argv 数组，不过 shell（路径不用引号）。 */
export function impactTestCommand({ dir, files = [], helper = `${TEST_DIR}/helpers/coordinate-home.mjs` } = {}) {
  return [process.execPath, ...testPreloadArgs(dir, helper), '--test', ...files.map(normPath)];
}
