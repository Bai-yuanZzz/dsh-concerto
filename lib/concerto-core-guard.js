/**
 * 受保护核心集合（#363：机器推导 + 反缩水地板）。
 *
 * 判定语义不变：命中集合 = 转 APPROVING 交人确认（合并闸）；删/弱化判据定义
 * （`id:` / `level: 'FAIL'` 行）仍硬阻断 PROTECTED_CORE_WEAKENED。
 * 变的是**这个集合怎么来**：
 *
 *   PROTECTED_CORE = CORE_FLOOR ∪ deriveProtectedCore()
 *                    └ 人工签过字的地板（只许变多）
 *
 * - CORE_SEEDS：闸/判据脊柱 —— 做判决的代码本身。它们的相对 import 递归成闭包：
 *   闸新增一个依赖（比如把合并审计拆成新模块、把选测逻辑抽出去），会被自动纳入，
 *   不再靠人记得往清单里抄（#361 就是抄漏了：改选测逻辑就能改弱测试关）。
 * - 身份转发启发式（扫整个 `lib/` Map，含子目录）：`lib/` 里出现身份谓词、读 `exec/context/opts.agent`、调
 *   `opRegistry.run`、读宿主 `ctx.get('agents')`、持有 `opRegistry`/`cancelIssue`
 *   治理句柄、或构造 `agent:` 字面量的模块，以及被受保护模块消费的 agent 助手
 *   （`liveAgent`/`readAgentMemory`…）的声明方 —— 都是「改它等于改身份/投递面」。
 * - CORE_FLOOR：历史上逐单审过加进来的路径。**缩小保护范围需要人工签字**：
 *   `test/protected-core-gate.test.mjs` 里有冻结快照，少一条就红。
 * - 地板只做并集，**不递归它的依赖**：地板是人工逐单审过的装配层，它的依赖里有大量
 *   执行器/派单后端（`lib/dispatch.js`、`lib/executor.js`、`lib/adapters/**`…）。
 *   从地板递归会把受保护范围推到近全仓（实测 168/176 个 lib 文件），等于「任何改动都要
 *   签字」，那和提示人「直接 approve」没区别。这些文件改不动闸的判决；而谁要给闸加依赖
 *   都得碰闸（闸自己受保护），碰闸就要签字。
 * - 读盘覆盖整个 `lib/`（含子目录，`readLibSources(dir, {recurse:true})`）：种子闭包沿相对
 *   import 走进 `lib/adapters/**` 这类子目录时，它们同样是核心的传递依赖，按边自动纳入受保护
 *   集合。身份转发启发式同样扫整个 `lib/` Map（含子目录）——只要命中启发式，即使没人 import
 *   也会进集合（例如 `lib/adapters/dsh.js` 的 `agent: parent` 命中 `AGENT_LITERAL`）；只有既不
 *   命中启发式、又没人依赖的子目录模块才不会被卷进来（#495：此前这里写成「没人依赖的子目录
 *   模块不会被卷进来」，与实测不符）。解析不到的相对 import 仍记进 unresolved（不静默
 *   跳过），由测试红出来交人处理（#494：只读扁平层曾把子目录 import 误报 unresolved）。
 *
 * 推导在合并闸里跑：rootDir 由调用方给（可信根 = 合并目标），不依赖进程 cwd；
 * 结果按目录缓存一次。
 *
 * 已知上限：非字面量动态 import（`import(new URL(name, import.meta.url))`）解析不到目标，
 * 不产生依赖边。这类 loader 自身在受保护集合里（改它要人签字），且测试把「受保护集合里
 * 还带着无法解析动态 import 的文件」冻成清单，新增会红。
 *
 * 纯判定：protectedCoreHits / weakenedConstraintHits 只看 diff（files / removedAt），
 * IO 由调用方先 collectDiff；只有本模块读一次 `lib/` 来推导集合。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const norm = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');

const LIB_DIR = fileURLToPath(new URL('.', import.meta.url));

/**
 * 脊柱种子（手写，少而稳）：判决就在这些文件里发生，它们的依赖闭包自动受保护。
 * 加种子要慎重 —— 闭包会跟着长；只有「改了它就能改弱闸本身」的模块才配当种子。
 */
export const CORE_SEEDS = [
  // 判据引擎：判定与判定输入
  'lib/concerto-constraints.js',
  'lib/constraint-engine.js',
  'lib/constraint-diff.js', // 判的是 diff —— 改它等于改闸看到的东西
  'lib/constraint-load.js',
  'lib/constraint-util.js',
  'lib/constraint-defs.js',
  'lib/constraint-defs-core.js',
  'lib/constraint-defs-injection.js',
  'lib/constraint-defs-changelog.js',
  'lib/constraint-defs-blame.js',
  'lib/constraint-defs-docs.js',
  'lib/constraint-defs-rules.js',
  // 闸与政策
  'lib/concerto-gate-policy.js',
  'lib/concerto-gates-merge.js',
  'lib/concerto-gates-npm.js',
  'lib/concerto-skip-policy.js',
  // 审校记录与解析（审校结论怎么读、算不算数）
  'lib/concerto-review.js',
  'lib/concerto-review-record.js',
  'lib/concerto-review-parse.js',
  'lib/concerto-review-identity.js',
  'lib/concerto-review-bounce.js',
  'lib/concerto-review-triage.js',
  // 锁与守卫自身
  'lib/concerto-merge-lock.js',
  'lib/fs-lock.js',
  'lib/concerto-core-guard.js',
];

/**
 * 保护范围地板：历史上逐单审过加进来的路径（#326/#330/#350/#361…）。
 * 只许变多；删一条 = 缩小保护范围，测试会红，需要人工确认后同步测试里的冻结快照。
 */
export const CORE_FLOOR = [
  'lib/concerto-constraints.js',
  'lib/constraint-engine.js',
  'lib/constraint-diff.js',
  'lib/constraint-util.js',
  'lib/constraint-load.js',
  'lib/constraint-cli.mjs',
  'lib/constraint-audit-cli.mjs',
  'lib/constraint-shell-scan.js',
  'lib/constraint-doc-line-ref.js',
  'lib/constraint-replay.js',
  'lib/concerto-core-guard.js',
  'lib/constraint-defs.js',
  'lib/constraint-defs-core.js',
  'lib/constraint-defs-injection.js',
  'lib/constraint-defs-changelog.js',
  'lib/constraint-defs-blame.js',
  'lib/constraint-defs-docs.js',
  'lib/constraint-defs-rules.js',
  'lib/concerto-gate-policy.js',
  'lib/concerto-metrics.js',
  'lib/concerto-gates-merge.js',
  'lib/concerto-merge-lock.js',
  'lib/fs-lock.js',
  'lib/concerto-gates-npm.js',
  'lib/concerto-skip-policy.js',
  // #361：合并闸的测试闸按 diff 影响面选测 —— 它算出「跑哪些测试」，改它等于改测试闸的覆盖面。
  'lib/test-impact.js',
  'lib/concerto-review.js',
  'lib/concerto-review-parse.js',
  'lib/concerto-review-identity.js',
  'lib/concerto-review-record.js',
  'lib/concerto-review-bounce.js',
  'lib/concerto-review-triage.js',
  // #330：写守卫的传参/调用方 —— 身份与重开开关都从这些入口进 store，单改调用方即可绕闸。
  'lib/tools-concerto-set.js',
  'lib/concerto-dispatch-land.js',
  'lib/concerto-dispatch-bind.js',
  'lib/concerto-dispatch-send.js',
  'lib/concerto-writer.js',
  'lib/tools-merge.js',
  'lib/runtime.js',
  'lib/watcher-command.js',
  'lib/watcher-remote.js',
  'lib/remote-store.js',
  'lib/index-child-end.js',
  // #330 复审：身份转发入口 —— 把宿主传入的 agent/exec 送进写守卫、身份谓词或 op 桥的桥与入口。
  'lib/tools-op.js',
  'lib/tools-concerto.js',
  'lib/tools-concerto-dispatch.js',
  'lib/tools-concerto-messenger.js',
  // #350：hub 是信箱路由入口 —— `session.agent` 决定信落谁的信箱，改它等于改投递面。
  'lib/concerto-hub.js',
  'lib/tools-concerto-pr.js',
  'lib/tools-letter.js',
  'lib/tools-introspect.js',
  'lib/tools-memory.js',
  'lib/index-paths.js',
  'lib/web-server-actions.js',
  // #330 复审：身份源与装配层 —— 宿主 agent（ctx.get('agents')）、注入式身份助手
  // （liveAgent/readAgentMemory）与治理句柄（opRegistry/cancelIssue）的入口/装配层。
  'lib/web-server-panel.js',
  'lib/web-server.js',
  'lib/index.js',
  'lib/tools.js',
  'lib/concerto-sessions.js',
  'lib/index-compaction.js',
  'lib/concerto-memory.js',
  'lib/mcp.js',
  'lib/concerto-dispatch.js',
  'lib/concerto-state.js',
  'lib/concerto-tool-gate.js',
  'lib/concerto-pr-review.js',
  'lib/concerto-store.js',
  'lib/concerto-worktree.js',
  'lib/concerto-workspace.js',
  'lib/concerto-memory-events.js',
  'lib/concerto-ids.js',
  'lib/concerto-intake.js',
  'lib/concerto-experience.js',
  'lib/concerto-letters.js',
  'lib/concerto-github-config.js',
  'lib/concerto-github-writeback.js',
  'lib/concerto-pr-gh.js',
  'lib/report-sha-check.js',
  'lib/session-roles.js',
  'lib/watcher-session.js',
  'lib/runner.js',
  'lib/toolkit.js',
];

/**
 * 相对 import/export 说明符（`from './x.js'`、副作用 `import './x.js'`、`import('./x.js')`）。
 * 必须 `./` / `../` 开头且不含空白/括号：源码字符串里也会出现 `from '`（如 `'rename from '`），
 * 只认路径形状才不会把散文当依赖。
 */
export const REL_SPEC = /(?:^|[^\w$])(?:from|import)\s*\(?\s*['"](\.\.?\/[^'"\s)]{1,200})['"]/g;
/**
 * 裸 `import(` 调用：非字面量目标 = 推导盲点，要报出来。
 * 前面必须是语法位置（行首/赋值/逗号/括号/花括号…），否则文档字符串里的一句
 * `import()` 会被当成真依赖（`constraint-defs-injection.js` 的说明文字就是这种）。
 */
export const DYNAMIC_IMPORT = /(?:^|[\s=(,;:{[])(?:await\s+|return\s+)?import\s*\(\s*([^)]*)\)/g;

const IDENTITY_PRED = /\b(?:reviewIdentityOf|auditIdentityOf|approvalIdentityOf|skipIdentityOf|skipGrantIdentityOf)\b/;
const AGENT_FORWARD = /\b(?:exec|context|opts)\s*\??\.\s*agent\b/;
const OP_BRIDGE = /opRegistry\.run\(/;
const HOST_AGENT_SOURCE = /\.get\??\.\(\s*['"]agents['"]\s*\)/;
const INJECTED_AGENT_HELPER = /\b(?:liveAgent|resolveAgent)\s*\(/;
const GOVERNANCE_HANDLE = /\b(?:opRegistry|buildOpRegistry|cancelIssue)\b/;
/** `agent://` 是 A2A 会话地址的 URL 协议，不是身份字段（#348）。 */
const AGENT_LITERAL = /\bagent\s*:(?!\/\/)/;

/**
 * `lib/*.js|mjs` 源码（去注释，避免文档里的示例文字命中启发式）。唯一解析器：反向图 lib/module-graph.js 复用同一份。
 * `opts.recurse` 显式开启才读 `lib/` 子目录（键是 `lib/<子目录>/<文件名>`）；**默认只读顶层**，
 * 与 #453 时的行为逐字节相同。受保护核心推导与反向图都用 `{recurse:true}`（#494：正向闭包只读
 * 扁平层时，子目录 import 会误报 unresolved）。
 * 递归时跳过 `web-dist`：那是 `npm run build:web` 的 vite 产物，不是模块，打包残留的
 * `from"./x"` 只会给反向图制造幻影边。
 */
export function readLibSources(dir, opts) {
  const out = new Map();
  const load = (abs, rel) => out.set(rel, readFileSync(abs, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, ''));
  if (opts?.recurse !== true) {
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      return out; // 没有 lib/（如某些临时工作区）：只剩地板，测试会报 missing
    }
    for (const name of names) {
      if (!/\.(?:js|mjs)$/.test(name)) continue;
      load(join(dir, name), `lib/${name}`);
    }
    return out;
  }
  const walk = (abs, prefix) => {
    let entries = [];
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (e.name !== 'web-dist') walk(join(abs, e.name), `${prefix}/${e.name}`);
      }
      else if (/\.(?:js|mjs)$/.test(e.name)) load(join(abs, e.name), `${prefix}/${e.name}`);
    }
  };
  walk(dir, 'lib');
  return out;
}

/**
 * 从种子出发递归 import 闭包；解析不到的相对说明符记进 unresolved（不静默跳过）。
 * 相对说明符以**源文件所在目录**为基址（与 ESM / module-graph 一致；#494）。
 */
function closureFromSeeds(lib, files, unresolved) {
  const stack = [];
  const missing = [];
  for (const seed of CORE_SEEDS.map(norm)) {
    if (lib.has(seed)) stack.push(seed);
    else missing.push(seed);
  }
  const seen = new Set();
  while (stack.length) {
    const p = stack.pop();
    if (seen.has(p)) continue;
    seen.add(p);
    files.add(p);
    for (const m of lib.get(p).matchAll(REL_SPEC)) {
      const target = posix.normalize(posix.join(posix.dirname(p), m[1]));
      if (!target.startsWith('lib/')) continue; // 出了 lib/ 就不是核心模块（test/** 也不卷进来）
      if (!lib.has(target)) unresolved.push({ path: p, spec: m[1] });
      else stack.push(target);
    }
  }
  return missing;
}

const looksLikeForwarder = (src) => IDENTITY_PRED.test(src) || AGENT_FORWARD.test(src)
  || OP_BRIDGE.test(src) || HOST_AGENT_SOURCE.test(src) || INJECTED_AGENT_HELPER.test(src)
  || GOVERNANCE_HANDLE.test(src) || AGENT_LITERAL.test(src);

/**
 * 身份转发入口 + 身份源（#330/#350 那套规则的机器版，不再靠人抄）：
 * 先扫转发启发式，再按「受保护/已命中模块消费的 agent 助手」反推其声明方，跑到不动点。
 */
function identityForwarders(lib, files) {
  const hits = new Set();
  // `*-demo.js` 是自测/演示脚本（#330 定下的口径），不进身份面。
  for (const [p, src] of lib) if (!/-demo/.test(p) && looksLikeForwarder(src)) hits.add(p);
  for (let round = 0; round < 4; round += 1) {
    const names = new Set();
    for (const p of [...files, ...hits]) {
      const src = lib.get(p);
      if (!src) continue;
      for (const m of src.matchAll(/\b([A-Za-z_$][\w$]*[Aa]gent[A-Za-z_$]*)\s*\(/g)) names.add(m[1]);
    }
    let added = false;
    for (const [p, src] of lib) {
      if (hits.has(p) || /-demo/.test(p)) continue;
      for (const name of names) {
        // 字符串拼接而非模板插值：RegExp 是注入判据的 sink，模板插值会被判红。
        if (new RegExp('(?:function|const|let|var)\\s+' + name + '\\b').test(src)) {
          hits.add(p);
          added = true;
          break;
        }
      }
    }
    if (!added) break;
  }
  return hits;
}

/** 命中集合里还带着「解析不到目标的动态 import」的文件 = 推导盲点，测试冻结成清单。 */
function opaqueImporters(lib, files) {
  const seen = new Set();
  const out = [];
  for (const p of [...files].sort()) {
    const src = lib.get(p);
    if (!src) continue;
    for (const m of src.matchAll(DYNAMIC_IMPORT)) {
      const arg = m[1].trim();
      if (/^['"]/.test(arg)) continue; // 字面量已进依赖边
      if (/['"][^'"]+\.m?js['"]/.test(arg)) continue; // new URL('./x.js', import.meta.url) 解析得到
      const key = `${p}\u0000${arg}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ path: p, arg: arg.slice(0, 80) });
    }
  }
  return out;
}

let defaultDerived = null;

/**
 * 推导受保护核心集合。
 * @param {string} [rootDir] 仓库根（含 `lib/`）；省略 = 本模块所在的 `lib/`。
 * @returns {{files: string[], missing: string[], unresolved: {path: string, spec: string}[], opaque: {path: string, arg: string}[]}}
 *   files：地板 ∪ 种子闭包 ∪ 身份转发（已排序）；missing：盘上找不到的种子；
 *   unresolved：解析不到的相对 import；opaque：带非字面量动态 import 的命中文件。
 */
export function deriveProtectedCore(rootDir) {
  if (rootDir === undefined && defaultDerived) return defaultDerived;
  const dir = rootDir ? join(resolve(String(rootDir)), 'lib') : LIB_DIR;
  const lib = readLibSources(dir, { recurse: true });
  const files = new Set(CORE_FLOOR.map(norm));
  const unresolved = [];
  const missing = closureFromSeeds(lib, files, unresolved);
  for (const p of identityForwarders(lib, files)) files.add(p);
  const result = { files: [...files].sort(), missing, unresolved, opaque: opaqueImporters(lib, files) };
  if (rootDir === undefined) defaultDerived = result;
  return result;
}

/**
 * 受保护核心文件（精确路径，已排序）。
 * 组合关系见文件头：地板 + 种子闭包 + 身份转发；推导逻辑在 deriveProtectedCore。
 */
export const PROTECTED_CORE = deriveProtectedCore().files;

const PROTECTED_SET = new Set(PROTECTED_CORE);

/** diff.files 命中的受保护核心文件（去重、按字母序；rename 的新旧路径都算）。 */
export function protectedCoreHits(diff) {
  const files = Array.isArray(diff?.files) ? diff.files : [];
  const hit = new Set();
  for (const f of files) {
    for (const raw of [f?.path, f?.oldPath]) {
      const p = norm(raw);
      if (PROTECTED_SET.has(p)) hit.add(p);
    }
  }
  return [...hit].sort();
}

const DEF_FILE = /^lib\/constraint-defs(?:-[a-z]+)?\.js$/;
const DEF_ID = /^\s*id:\s*['"]/;
const DEF_FAIL = /^\s*level:\s*['"]FAIL['"]/;

/**
 * 判据定义被删/弱化的行：只审 `lib/constraint-defs*.js` 里被删除的行。
 * 返回 `[{path,text,why}]`，空数组 = 没发现。
 * 已知上限：靠行文本判断，压缩成一行的定义（id 与 level 同行的重排）可能判不到；
 * 这种改写会同时命中 PROTECTED_CORE（人工确认），不会静默放行。
 */
export function weakenedConstraintHits(diff) {
  const removed = Array.isArray(diff?.removedAt) ? diff.removedAt : [];
  const out = [];
  for (const r of removed) {
    const p = norm(r?.path);
    if (!DEF_FILE.test(p)) continue;
    const text = String(r?.text ?? '');
    if (DEF_ID.test(text)) out.push({ path: p, text: text.trim(), why: '删除了判据定义（id 行）' });
    else if (DEF_FAIL.test(text)) out.push({ path: p, text: text.trim(), why: '删除了 FAIL 级别（弱化判据）' });
  }
  return out;
}

export function demo() {
  const d = { files: [{ path: 'lib/concerto-gates-merge.js' }, { path: 'src/a.js' }], removedAt: [] };
  if (protectedCoreHits(d).join(',') !== 'lib/concerto-gates-merge.js') throw new Error('core hit mismatch');
  if (protectedCoreHits({ files: [{ path: 'lib/moved.js', oldPath: 'lib/concerto-gates-merge.js' }] }).join(',') !== 'lib/concerto-gates-merge.js') throw new Error('renamed core should still hit');
  if (weakenedConstraintHits({ removedAt: [{ path: 'lib/constraint-defs-core.js', text: "    id: 'x'," }] }).length !== 1) throw new Error('weakened id miss');
  if (weakenedConstraintHits({ removedAt: [{ path: 'lib/constraint-defs-core.js', text: "    level: 'FAIL'," }] }).length !== 1) throw new Error('weakened level miss');
  if (weakenedConstraintHits({ removedAt: [{ path: 'lib/other.js', text: "    id: 'x'," }] }).length !== 0) throw new Error('non-def file should pass');
  const derived = deriveProtectedCore();
  const lost = CORE_FLOOR.map(norm).filter((p) => !derived.files.includes(p));
  if (lost.length) throw new Error(`推导丢了地板路径：${lost.join(', ')}`);
  if (derived.missing.length) throw new Error(`种子在盘上找不到：${derived.missing.join(', ')}`);
  if (derived.unresolved.length) {
    throw new Error(`相对 import 解析不到：${derived.unresolved.map((u) => `${u.path} -> ${u.spec}`).join(', ')}`);
  }
  console.log('concerto-core-guard: demo OK · '
    + `受保护 ${derived.files.length} 个文件（地板 ${CORE_FLOOR.length} + 脊柱 ${CORE_SEEDS.length} 种子闭包 + 身份转发）；`
    + `动态 import 盲点：${[...new Set(derived.opaque.map((o) => o.path))].join(', ') || '无'}`);
}

if (process.argv[1] && process.argv[1].endsWith('concerto-core-guard.js')) demo();
