/**
 * constraint-defs-blame —— 内置判据（闸码归因登记自查，1 条，#142）。
 *
 * lib/concerto-knowledge-blame.js 的两张表（CODE_KIND / BLAME_TABLE）是闭集：
 * blameFromSignal() 查不到码就回 unknown/unknown，把「表没跟上」伪装成指标退化
 * （unknownShare 被新闸码抬高）。所以「谁把码写进台账，谁必须登记」这道自查必须机器判。
 *
 * 台账 issue.gate.code 的两条写入通路（这就是本判据的两个扫描面）：
 *   ① 直接写：`recordGate('<码>')` —— 全仓只有 lib/concerto-gates-merge.js 调，10 处字面量。
 *   ② 间接写：`recordGate(code)`（gates-merge 决策码那次调用），code 来自
 *      `decideRelease()` 的返回值，而 decideRelease 里所有 code 都出自
 *      `lib/concerto-gate-policy.js` 的 `refuse('<码>', …)`（REVIEW_REQUIRED / AUDIT_FAILED /
 *      CONSTRAINT_UNVERIFIED / CONSTRAINT_FAILED）。
 * 所以**扫 refuse 字面量就等于覆盖了 recordGate(IDENT) 那条变量通路** —— 不必解析 AST，
 * 也不必改 recordGate 的调用形态。下一任看代码别以为变量形态是漏扫。
 *
 * 表源（#209）：归因闭集**从被扫描的那棵树读**（`git show <dir>:HEAD`），不是进程内 import 的
 * 宿主模块。宿主模块是「DSH 启动那一刻」的 lib/concerto-knowledge-blame.js（主干），而扫描面是
 * `dir` —— 两张表不同源时，**任何新增闸码的单都会被自己的闸判红**（#189 实证：副本登记了 3 个
 * 新码，宿主表没有 → FAIL × 3，唯一出路成了人工 skipAudit）。读不出来不猜：退回宿主表并把
 * `ctx.unknown` 置起来，整轮判 UNKNOWN（合并闸按 CONSTRAINT_UNVERIFIED 拒），绝不静默 PASS。
 *
 * 表源第二态（#226）：合并闸是 `git merge --no-ff --no-commit` → 跑测试 → commit，测试跑的时候
 * **HEAD 仍是主干、索引与工作区已是合并结果**。这时读 HEAD 会把「本单新增闸码并同步登记」判成
 * 「新码未登记」—— 新增闸码的单必被自己的闸判红（#209 族第 4 次，卡住 #187 合并）。所以合并中
 * 表源读**索引**（`git show :<路径>`，即合并结果）。索引只收已暂存内容：工作区手改仍不算证据，
 * 「改表不提交骗闸」那条路没有被打开（用例钉住）。
 *
 * 不在覆盖面内的：
 *   - 函数返回的 `code:` 值（如 lib/concerto-worktree.js:493 的 COMMIT_OUT_OF_SCOPE，
 *     由 concerto-dispatch-send 转发）—— 它不进台账 issue.gate.code，不是归因表的输入面；
 *     登记了也无害，但本判据守不住它。
 *   - 全仓 `code: '<码>'` 字面量（179 处，绝大多数是 NO_ISSUE_ID 之类参数校验码，
 *     到不了 signalFromIssue 读的两个面，强行全登记只会把表灌成噪音）。
 *
 * // ponytail: 只认字面量，不解析 AST。只认裸字符串字面量（单/双引号皆可），
 * // 模板字符串 `${}` 拼接仍漏报。以后新增「别的模块自己拼码再写台账」的通路时，
 * // 这里要人工补一个扫描面（形状与 refuse 面相同）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CODE_KIND, BLAME_TABLE, HOST_TABLE_LOADED_AT, tableKeyDiff } from './concerto-knowledge-blame.js';
import { git, msgOf } from './constraint-util.js';

/** 闸码字面量：只认裸大写下划线形态（第 1 组），单/双引号皆可。
 * ① 直接写台账：recordGate('<码>') —— 扫 lib/ 全部源码。
 * ② 间接写台账：refuse('<码>') —— 只扫决策层，那是 recordGate(code) 的唯一来源。
 * 用字面正则而非模板拼接：self-check 的 shell-injection 判据会误判 `` `…${…}` ``。
 */
const RECORD_GATE = /recordGate\(\s*['"]([A-Z][A-Z0-9_]*)['"]/g;
const REFUSE = /refuse\(\s*['"]([A-Z][A-Z0-9_]*)['"]/g;
export { RECORD_GATE, REFUSE };
const REFUSE_FILE = 'lib/concerto-gate-policy.js';
/** 跳过构建产物：bundle 里的 recordGate 不是源码声明。 */
const SKIP_DIRS = new Set(['node_modules', 'web-dist', 'dist', 'coverage', '.git']);

/** 收集 lib/ 下所有源码文件（路径用正斜杠，便于与写域比对）。 */
function libFiles(dir) {
  const out = [];
  const walk = (abs, rel) => {
    let names;
    try { names = readdirSync(abs); } catch { return; }
    for (const name of names) {
      if (SKIP_DIRS.has(name)) continue;
      const childAbs = join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      let st;
      try { st = statSync(childAbs); } catch { continue; }
      if (st.isDirectory()) walk(childAbs, childRel);
      else if (/\.(?:js|mjs|cjs)$/.test(name)) out.push({ abs: childAbs, rel: `lib/${childRel}` });
    }
  };
  walk(join(dir, 'lib'), '');
  return out;
}

/** 匹配位置所在行号（正则可能跨行调用，不能按行扫）。 */
function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

/** 台账码 → 第一处「文件 + 行」。两个扫描面合成一张表。 */
export function ledgerCodeSites(dir) {
  const sites = new Map();
  const scan = (text, re, path) => {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (!sites.has(m[1])) sites.set(m[1], { path, line: lineOf(text, m.index) });
    }
  };
  for (const file of libFiles(dir)) {
    let text;
    try { text = readFileSync(file.abs, 'utf8'); } catch { continue; }
    scan(text, RECORD_GATE, file.rel);
    if (file.rel === REFUSE_FILE) scan(text, REFUSE, file.rel);
  }
  return sites;
}

/** 归因闭集所在文件（表源）。 */
const BLAME_SRC = 'lib/concerto-knowledge-blame.js';
/** 「这棵树是本仓副本吗」的哨兵：只看引擎在不在，不看表在不在（表丢了才是要判 UNKNOWN 的形状）。 */
const ENGINE_SENTINELS = ['lib/constraint-engine.js', 'lib/constraint-defs.js', 'lib/concerto-knowledge-blame.js'];
/** 两张表各自的块：从 `export const NAME = {` 到行首的 `};`。格式变了就解析不出 → 判 UNKNOWN。 */
const KIND_BLOCK = /export const CODE_KIND = \{([\s\S]*?)\n\};/;
const TABLE_BLOCK = /export const BLAME_TABLE = \{([\s\S]*?)\n\};/;

/**
 * 块内键名。不按行锚定：表被重排成单行、或被工具的换行/注释改动搞乱时，按行锚定会静默丢键，
 * 丢掉一个键就造出一条 BLAME_TABLE_REGRESSED 假红。表值全是小写（'constraint' / { role: … }），
 * 大写后跟冒号在这个块里只有键，所以「块里出现 `大写码:` 就算登记」够用。
 * ponytail: 注释里若恰好写了一句 `SOME_CODE: …` 会被当成键。方向安全——多出来的码不会造成假红。
 */
function tableKeys(text, block) {
  const m = String(text).match(block);
  if (!m) return null;
  return new Set(Array.from(m[1].matchAll(/([A-Z][A-Z0-9_]*)\s*:/g), (x) => x[1]));
}

/** 被扫树的 HEAD sha（#217：回执要说清「用的是哪棵树的表」）。读不出返回空串。 */
function headSha(dir) {
  try { return String(git(dir, ['rev-parse', 'HEAD']) ?? '').trim(); } catch { return ''; }
}

/**
 * 合并现场（#226）：`git merge --no-ff --no-commit` 之后 HEAD 仍是主干、索引是合并结果。
 * 判定信号只有 MERGE_HEAD —— 合并闸（lib/concerto-gates-merge.js）用的就是这条命令，它必然留下 MERGE_HEAD。
 * 读不出（非 git 目录 / 不在合并中）一律当普通树，由 tableSource 退回 HEAD 读法，绝不静默当成空表。
 * // ponytail: 不认 `git merge --squash`（它不留 MERGE_HEAD）。真有 squash 合并的路径时，
 * // 在这里加一条「索引里这份表与 HEAD 版不同」，并同单补用例。
 */
function mergeScene(dir) {
  let mergeHead = '';
  try { mergeHead = String(git(dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']) ?? '').trim(); } catch { mergeHead = ''; }
  return mergeHead ? { mergeHead } : null;
}

/**
 * 归因闭集的**实际表源 = 被扫描那棵树**。
 * 改前：进程内 import 宿主模块 —— 那是 DSH 启动那一刻的 lib/concerto-knowledge-blame.js（主干），
 * 与扫描面（`dir` 里的源码）不同源，新增闸码的单必被自己的闸判红（#209）。
 * 读 HEAD 而不是工作区文件：脏工作区不能当判据源（工作区里删掉一个登记就能骗过闸）。
 * 唯一的例外是「HEAD 里根本没有这个文件、盘上有」：整棵树都是新增行的场景（`scripts/self-check-constraints.mjs`
 * 把 `lib/**` 复制进临时仓、不提交），此时扫描面就是盘上那份，表源跟着它才同源；与「文件不存在」分开判。
 * 其余读不出来（文件不在 / git 非零退出 / 解析不出块）**不当通过**：退回宿主表并回报 host 原因。
 * #217：返回体带上 `sha`（tree/disk 两态），回执里的 `tableSource` 由它拼出来。
 * #226：合并现场（见 mergeScene）改读**索引**，`source='merge'` —— 合并结果才是扫描面同一棵树。
 */
export function tableSource(dir) {
  const scene = mergeScene(dir);
  let text = null;
  let why = '';
  let source = 'tree';
  let note = '';
  if (scene) {
    try {
      text = git(dir, ['show', `:${BLAME_SRC}`]);
    } catch (error) {
      why = msgOf(error);
    }
    if (text) source = 'merge';
    else note = `合并中但读不出索引里的 ${BLAME_SRC}（${why}），退回 HEAD 读法`;
  }
  if (!text) {
    try {
      text = git(dir, ['show', `HEAD:${BLAME_SRC}`]);
    } catch (error) {
      why = msgOf(error);
    }
    if (text) source = 'tree';
  }
  if (!text) {
    let disk = null;
    try { disk = existsSync(join(dir, BLAME_SRC)) ? readFileSync(join(dir, BLAME_SRC), 'utf8') : null; } catch { disk = null; }
    if (disk) {
      const kind = tableKeys(disk, KIND_BLOCK);
      const blame = tableKeys(disk, TABLE_BLOCK);
      if (kind && blame) return { source: 'disk', kind, blame, sha: headSha(dir) };
      return { source: 'host', reason: `${BLAME_SRC} 里解析不出 ${kind ? 'BLAME_TABLE' : 'CODE_KIND'} 块` };
    }
    // 树里没有本仓引擎（用例夹具仓就是这形状：别的文件、别的 lib/）：这不是本仓的副本，本判据无从下手。
    // 判不合格/UNKNOWN 会把「别的仓」整体拖成拒合并，还会盖掉真命中（secret-in-code 的 demo 就是这么被盖的）。
    // 本仓副本真丢了表文件（引擎在、表不在）仍走下面的 host + UNKNOWN。
    if (!ENGINE_SENTINELS.some((rel) => existsSync(join(dir, rel)))) {
      return { source: 'none', reason: '扫描树里没有本仓判据引擎，不是本仓副本' };
    }
  }
  if (!text) return { source: 'host', reason: `git show HEAD:${BLAME_SRC} 失败（${why}）` };
  const kind = tableKeys(text, KIND_BLOCK);
  const blame = tableKeys(text, TABLE_BLOCK);
  if (!kind || !blame) {
    return { source: 'host', reason: `${source === 'merge' ? '索引' : 'HEAD'}:${BLAME_SRC} 里解析不出 ${kind ? 'BLAME_TABLE' : 'CODE_KIND'} 块` };
  }
  return {
    source, kind, blame, note,
    sha: headSha(dir),
    mergeHead: scene?.mergeHead ?? '',
  };
}

/**
 * 防倒退闸的基线闭集：分支起点（`ctx.base`）那棵树，读不到才退回宿主模块。
 * 不拿宿主表当唯一基线：宿主表随主干前进，任何还没跟上主干的在飞副本都会凭空多出
 * 「你删了主干的新码」的假红 —— 与被修掉的那类假红同宗（#209）。
 * 基线读不出来只弱化这一条闸（记进 warnings），不升级成 UNKNOWN：主判定不受影响。
 */
function baselineTables(ctx) {
  const rev = String(ctx?.base ?? '').trim();
  if (rev) {
    let text;
    try { text = git(ctx.dir, ['show', `${rev}:${BLAME_SRC}`]); } catch { text = null; }
    const kind = text && tableKeys(text, KIND_BLOCK);
    const blame = text && tableKeys(text, TABLE_BLOCK);
    if (kind && blame) return { kind, blame, source: `分支起点 ${rev.slice(0, 7)}` };
  }
  ctx?.warnings?.push(`blame-code-mapped 读不到分支起点的归因闭集（base=${rev || '空'}），防倒退闸退回宿主表`);
  return { kind: new Set(Object.keys(CODE_KIND)), blame: new Set(Object.keys(BLAME_TABLE)), source: '宿主表' };
}

export const BLAME_DEFS = [
  {
    id: 'blame-code-mapped',
    level: 'FAIL',
    when: '台账闸码（`recordGate(\'<码>\')` 与决策层 `refuse(\'<码>\')` 的字面量码）没有同时登记进扫描树（HEAD；合并中为合并结果的索引）的 CODE_KIND 与 BLAME_TABLE，或两张表的键集合彼此不一致，或扫描树的闭集比分支起点少了码（`BLAME_TABLE_REGRESSED`）',
    check: '表源 = 被扫描那棵树的 `git show HEAD:lib/concerto-knowledge-blame.js`；**合并中**（`git rev-parse -q --verify MERGE_HEAD` 成功，即 `merge --no-ff --no-commit` 之后、`commit` 之前）改读 `git show :lib/concerto-knowledge-blame.js` —— 合并闸在 `git merge --no-commit` 之后跑测试，此刻 HEAD 仍是主干、索引才是合并结果，读 HEAD 会让「新增闸码并同步登记」的单被自己判红（#226，同一根因见 #209）。不读工作区（脏工作区不能当判据源，手改未暂存不算证据）；也不是进程内 import 的宿主模块：宿主表停在启动那一刻的主干，扫描面是 `dir`，不同源就是「新增闸码的单必被自己判红」。扫 `lib/**/*.js` 的 `recordGate(\'<码>\')` 与 `lib/concerto-gate-policy.js` 的 `refuse(\'<码>\')`（后者是 `recordGate(code)` 变量通路的唯一来源），逐个断言表源里两张表都有键；再双向比对两张表的键集合。防倒退：分支起点（`ctx.base`，读不到退回宿主表）闭集里的每个码必须还在表源里，少一个即 `BLAME_TABLE_REGRESSED`。只认 /^[A-Z][A-Z0-9_]*$/ 的裸字符串字面量（单/双引号皆可，模板字符串 `${}` 拼接仍漏报），函数返回的 `code:` 返回码与普通参数校验码不参与。表源读不出来（文件不在 / git 非零退出 / 解析不出块）判 UNKNOWN 而不是 PASS',
    action: '打回：在 lib/concerto-knowledge-blame.js 的 CODE_KIND 补 kind（test|constraint|state|git|env）、在 BLAME_TABLE 补 { role, stage }，别让新闸码静默变成 unknown；闭集比分支起点少了码就说明有人删了登记换放行',
    run(ctx) {
      const dir = String(ctx.dir ?? '').trim();
      if (!dir) return [];
      const hits = [];
      const table = tableSource(dir);
      if (table.source === 'none') return [];
      // 表源与扫描面必须同一棵树（#209，见文件头）。读不出来 → 退回宿主表，整轮判不了。
      // #226：合并现场的扫描面是「合并结果」，索引就是那份合并结果，同源；工作区手改不算证据。
      const own = table.source === 'tree' || table.source === 'disk' || table.source === 'merge';
      const kind = own ? table.kind : new Set(Object.keys(CODE_KIND));
      const blame = own ? table.blame : new Set(Object.keys(BLAME_TABLE));
      const from = table.source === 'tree' ? '扫描树 HEAD'
        : table.source === 'merge' ? '合并结果的索引（HEAD 仍是主干）'
          : table.source === 'disk' ? '扫描树工作区（HEAD 里没有该文件）' : '宿主表';
      // #217：表源落成显式字段，跟 verdict 一起进 JSON / 工具回执 / 合并闸留痕。
      // 只报「哪份表」不改判定：宿主表出 hits 时另加警告（下面），verdict 的语义一个字不动。
      ctx.tableSource = table.source === 'tree' ? `tree:${table.sha}`
        : table.source === 'merge' ? `merge:${String(table.mergeHead ?? '').slice(0, 7)}..${String(table.sha ?? '').slice(0, 7)}`
          : table.source === 'disk' ? `disk:${table.sha || 'worktree'}`
            : `host:${HOST_TABLE_LOADED_AT}`;
      // #226：合并中读的是索引而非 HEAD —— 报告里显式说一句，别让人以为判据又读了主干表。
      if (table.source === 'merge') {
        ctx.warnings?.push(`blame-code-mapped：本次判据源是合并结果的索引（${ctx.tableSource}），不是 HEAD —— 合并闸在 git merge --no-commit 之后跑测试，此刻 HEAD 仍是主干（#226）`);
      }
      if (table.note) ctx.warnings?.push(`blame-code-mapped：${table.note}`);
      // #217 对账自检：宿主表与被扫树表的键集合不一致时把差集写进 warnings —— 这份差集就是
      // 「在宿主进程内跑出假红」的种子（#209 新增码 → FAIL×3；#196 six codes → FAIL×6）。
      if (own) {
        for (const [name, host, used] of [['CODE_KIND', CODE_KIND, kind], ['BLAME_TABLE', BLAME_TABLE, blame]]) {
          const { missingInHost, extraInHost } = tableKeyDiff(host, used);
          if (missingInHost.length) {
            ctx.warnings?.push(`归因表对账（#217）：宿主 ${name} 少 ${missingInHost.join('、')}（被扫树表里有）—— 在宿主进程内查表会把它们当成未登记/查不到`);
          }
          if (extraInHost.length) {
            ctx.warnings?.push(`归因表对账（#217）：宿主 ${name} 多 ${extraInHost.join('、')}（被扫树表里没有）—— 在宿主进程内跑会凭空多出这些码`);
          }
        }
      }
      if (table.source === 'host') {
        ctx.unknown = `表源=host（${table.reason}）：归因闭集读不出，新闸码有没有登记判不了`;
      }
      // 防倒退（#209）：「从副本读表」本身给了口子——副本删掉一个登记就能把自己判绿。
      // 逐码比对（不只是比数量）：基线闭集里的每个码，扫描树里必须还在。
      const base = baselineTables(ctx);
      for (const code of base.kind) {
        if (kind.has(code)) continue;
        hits.push({ path: BLAME_SRC, evidence: `BLAME_TABLE_REGRESSED：${code} 在${base.source}的 CODE_KIND 里，${from}没有（删登记 = 码静默退化成 unknown）` });
      }
      for (const code of base.blame) {
        if (blame.has(code)) continue;
        hits.push({ path: BLAME_SRC, evidence: `BLAME_TABLE_REGRESSED：${code} 在${base.source}的 BLAME_TABLE 里，${from}没有` });
      }
      for (const [code, where] of ledgerCodeSites(dir)) {
        const missing = [];
        if (!blame.has(code)) missing.push('BLAME_TABLE');
        if (!kind.has(code)) missing.push('CODE_KIND');
        if (!missing.length) continue;
        hits.push({
          path: where.path,
          line: where.line,
          evidence: `${code} 未登记进 ${missing.join(' / ')}（闸码漏归因会静默变 unknown；表源=${from}）`,
        });
      }
      // 双向一致：两张表任一多出的键，另一张缺它就是同一个洞的另一半。
      for (const code of blame) {
        if (kind.has(code)) continue;
        hits.push({ path: BLAME_SRC, evidence: `${code} 在 BLAME_TABLE 里但 CODE_KIND 没有（表源=${from}）` });
      }
      for (const code of kind) {
        if (blame.has(code)) continue;
        hits.push({ path: BLAME_SRC, evidence: `${code} 在 CODE_KIND 里但 BLAME_TABLE 没有（表源=${from}）` });
      }
      // #217：走宿主表时命中的可能是假红（#209 实证 FAIL×3、#196 实证 FAIL×6，六个码在主干里每个都登记了两处）。
      // 不改 verdict —— 只把「这份命中是哪份表判的」摆到人眼前，让人去子进程复算而不是猜。
      if (table.source === 'host' && hits.length) {
        ctx.warnings?.push(`本次归因表来自宿主进程（${ctx.tableSource}），blame-code-mapped 的 ${hits.length} 条命中可能是假红：宿主表停在进程启动那一刻，不是被扫那棵树。请用 node lib/constraint-cli.mjs 复算（子进程现读盘上的表）`);
      }
      return hits;
    },
  },
];
