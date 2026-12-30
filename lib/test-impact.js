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
 *
 * #455：名字匹配只认「被改的那个模块自己」，漏掉**引用它的上游**（改 `lib/a.js`、只有
 * `test/b.test.mjs` 覆盖 `lib/b.js` → `b.js` 才是踩到改动的那个）。传 `graph`（`lib/module-graph.js`
 * 的反向图）时对**直接 importer 只做 import 说明符匹配**：测试文件 `import`/`export … from`/
 * `require` 里写的那个模块名，才算它踩到了上游。**不许对正文做子串匹配** —— 一句话注释、一个
 * 字符串字面量提到模块名就命中，会把选测面放大一个量级（#455 审校实测 191 个模块里 too-broad
 * 5 → 116，等于把 skipTest 变成常态，比 #361 更弱）。
 *
 * 为什么选测只认**直接** importer、不认完整传递闭包：本仓耦合很密（`concerto-store` 被 84/189
 * 个测试 import、`runner` 65/189），任何模块只要落在 store/runner 的传递链上，那 84 个测试就真会
 * 加载到改动的代码 —— 按传递闭包选测实测把 too-broad 从基线 5 推到 113/191，六成模块常态
 * TEST_UNVERIFIED（= 一条测试都不跑），比漏选更糟。直接 importer 实测 18，原始 bug 照样修好。
 * 完整闭包仍用于**盲点标注**（`impactBlind`）：闭包里谁解析不了依赖要如实说，别为了让清单变小
 * 把盲点也收窄。
 *
 * 不传 graph 时上游映射为空，行为与 #361 完全一致（老调用方零影响）。反向图自己也可能漏算，故盲点分两级：
 * - 盲点一级（`blind-changed`）：改动文件**自己**解析不了依赖（`unresolved`/`opaque`）→ 拒；
 * - 盲点二级（`impactBlind`）：只有闭包成员带盲点 → 照跑，回执如实标「可能少选」。
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { importersOf } from './module-graph.js';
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
 * 测试文件 import 了哪些模块（#455）：只认三种**说明符**形态 —— `import … from '<spec>'`、
 * `export … from '<spec>'`、`require('<spec>')`，`<spec>` 归一到模块名后归桶。
 * 与 `testReferences`（正文子串）是两件事：闭包成员只许走这条，正文提及不算。
 */
const SPEC_RE = /(?:\bimport\b|\bexport\b)[^'"`;]*?\bfrom\s*(['"])([^'"]+)\1|\bimport\s*(['"])([^'"]+)\3|\brequire\s*\(\s*(['"])([^'"]+)\5\s*\)/g;

export function testImports({ dir, allTests = [] } = {}) {
  const out = {};
  for (const t of allTests.map(normPath)) {
    let text = '';
    try { text = readFileSync(join(dir, t), 'utf8'); } catch { continue; }
    for (const m of text.matchAll(SPEC_RE)) {
      const name = moduleNameOf(m[2] ?? m[4] ?? m[6] ?? '');
      if (name) (out[name] ??= []).push(t);
    }
  }
  return out;
}

/**
 * 纯函数：改动路径 + 仓库测试清单 → 该跑哪些测试文件。
 * @returns {{files:string[], reason:'selected'|'docs-only'|'no-changes'|'global-surface'|'no-match'|'too-broad'|'blind-changed',
 *            unmatched:string[], docs:string[]}}
 *   `unmatched`：既不是文档、也没匹配上任何测试的改动路径（no-match 时就是全部非文档改动）；
 *   `docs`：本次改动里的文档路径（docs-only 回执要说清改了哪些 md）。
 *   `too-broad`：选出来超过 30%（且至少 9 个）测试文件 —— 选测没意义，闸按判不了处理，`candidates` 给条数。
 *   `blind-changed`（#455）：传了 graph 且改动文件自己解析不了依赖 —— 闭包对它不成立，闸按判不了处理。
 *   `impactBlind`：只有闭包成员（或本次删掉的 lib 模块）带盲点时给，闸照跑但回执必须标明。
 */
export function impactedTests({ changed = [], allTests = [], references = {}, imports = {}, graph = null } = {}) {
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

  // 不传 graph → 闭包为空，下面逐字节等价于 #361（可回退性全在这条分支上）。
  // 直接 importer / 闭包按**每个改动路径各自**求（反向可达性对种子是并集，语义等价），否则某路径
  // 自己没映射上、却被别的路径的上游命中时会记成 hit=true，`unmatched` 少报（#455 审校发现）。
  const revs = graph ? rest.map((p) => importersOf(graph, [p])) : [];
  const closure = [...new Set(revs.flatMap((r) => r.closure))].sort();
  const blind = graph ? blindOf(graph, rest, closure) : { own: [], members: [] };
  // 一级（fail-closed）：改动文件自己的依赖都解析不了，拿它的闭包选什么都只能算猜。
  // 只有它自己脏才拒；闭包成员脏只是「可能少选」，不许升级成拒（否则核心模块一动全仓都过不去）。
  if (blind.own.length > 0) {
    return { ...base, reason: 'blind-changed', unmatched: blind.own, docs, impactBlind: blind.own };
  }
  const warn = blind.members.length > 0 ? { impactBlind: blind.members } : {};
  const picked = new Set();
  const unmatched = [];
  for (const [i, p] of rest.entries()) {
    const own = moduleNameOf(p);
    // 直接 importer 只走 import 说明符匹配（`imports`），不并进下面的子串 / 正文口径。
    const directNames = [...new Set((revs[i]?.direct ?? []).map(moduleNameOf))].filter((n) => n && n !== own);
    let hit = false;
    // 测试自身改动 → 直接入选（删掉的测试不在 allTests 里，自然不选：node --test 拿到不存在的路径会假红）。
    if (p.startsWith(`${TEST_DIR}/`) && testSet.has(p)) { picked.add(p); hit = true; }
    for (const t of tests) {
      if (t === p) continue;
      const testName = moduleNameOf(t);
      if (own && testName.includes(own)) { picked.add(t); hit = true; }
    }
    for (const t of references[own] ?? []) {
      const q = normPath(t);
      if (testSet.has(q)) { picked.add(q); hit = true; }
    }
    // 命中 = 测试的 import 行里写着直接 importer（改 lib/a.js、test/b 只 import lib/b.js 的情形）。
    for (const n of directNames) {
      for (const t of imports[n] ?? []) {
        const q = normPath(t);
        if (testSet.has(q)) { picked.add(q); hit = true; }
      }
    }
    if (!hit) unmatched.push(p);
  }

  const selected = [...picked].sort();
  if (selected.length === 0) return { ...base, files: [], reason: 'no-match', unmatched, docs, ...warn };
  // 碰到核心模块（比如台账/存储）时，光**直接 importer** 映射到的测试就超阈（正文引用早已不算依赖证据），选测就没意义了：
  // 超过 30% 且至少 9 个文件时判「太宽」→ 闸转 TEST_UNVERIFIED，交人 skipTest 或等 CI，
  // 而不是拿 40 分钟的本跑冒充「受影响面很小」。
  // ponytail: 30% 是拍的阈值（本机全量 40 分钟起 → 30% ≈ 12 分钟），套件变小或变快后按实测调。
  const tooBroad = Math.max(8, Math.ceil(tests.length * 0.3));
  if (selected.length > tooBroad) {
    return { ...base, files: [], reason: 'too-broad', candidates: selected.length, unmatched, docs, ...warn };
  }
  return { ...base, files: selected, reason: 'selected', unmatched, docs, ...warn };
}

/**
 * 盲点分级（#455）：`unresolved`（解析不到 / 出了 lib/）+ `opaque`（动态 import 解析不了）。
 * - `own`：改动文件自己带盲点 → 一级，上游拒；
 * - `members`：闭包成员带盲点 → 二级，只标记。
 * 「不在图里」≠「没人引用」：本次删掉的 lib 模块在合并树里已经查不到，图对它就是空的（#454），
 * 同样列进 `members` 如实说明，别让回执读成「干净的空」。
 */
function blindOf(graph, rest, closure) {
  const blindSet = new Set([
    ...(graph?.unresolved ?? []).map((u) => normPath(u.path)),
    ...(graph?.opaque ?? []).map((o) => normPath(o.path)),
  ]);
  const knownFiles = new Set((graph?.files ?? []).map(normPath));
  const own = rest.filter((p) => blindSet.has(p));
  const gone = rest.filter((p) => p.startsWith('lib/') && !knownFiles.has(p) && !blindSet.has(p));
  return { own, members: [...new Set([...closure.filter((p) => blindSet.has(p)), ...gone])].sort() };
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
