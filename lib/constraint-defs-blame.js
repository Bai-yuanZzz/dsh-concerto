/**
 * constraint-defs-blame —— 内置判据（闸码归因登记自查，1 条，#142）。
 *
 * lib/studio-knowledge-blame.js 的两张表（CODE_KIND / BLAME_TABLE）是闭集：
 * blameFromSignal() 查不到码就回 unknown/unknown，把「表没跟上」伪装成指标退化
 * （unknownShare 被新闸码抬高）。所以「谁把码写进台账，谁必须登记」这道自查必须机器判。
 *
 * 台账 issue.gate.code 的两条写入通路（这就是本判据的两个扫描面）：
 *   ① 直接写：`recordGate('<码>')` —— 全仓只有 lib/studio-gates-merge.js 调，10 处字面量。
 *   ② 间接写：`recordGate(code)`（gates-merge 决策码那次调用），code 来自
 *      `decideRelease()` 的返回值，而 decideRelease 里所有 code 都出自
 *      `lib/studio-gate-policy.js` 的 `refuse('<码>', …)`（REVIEW_REQUIRED / AUDIT_FAILED /
 *      CONSTRAINT_UNVERIFIED / CONSTRAINT_FAILED）。
 * 所以**扫 refuse 字面量就等于覆盖了 recordGate(IDENT) 那条变量通路** —— 不必解析 AST，
 * 也不必改 recordGate 的调用形态。下一任看代码别以为变量形态是漏扫。
 *
 * 不在覆盖面内的：
 *   - 函数返回的 `code:` 值（如 lib/studio-worktree.js:397 的 COMMIT_OUT_OF_SCOPE，
 *     由 studio-dispatch-send 转发）—— 它不进台账 issue.gate.code，不是归因表的输入面；
 *     登记了也无害，但本判据守不住它。
 *   - 全仓 `code: '<码>'` 字面量（179 处，绝大多数是 NO_ISSUE_ID 之类参数校验码，
 *     到不了 signalFromIssue 读的两个面，强行全登记只会把表灌成噪音）。
 *
 * // ponytail: 只认字面量，不解析 AST。只认裸字符串字面量（单/双引号皆可），
 * // 模板字符串 `${}` 拼接仍漏报。以后新增「别的模块自己拼码再写台账」的通路时，
 * // 这里要人工补一个扫描面（形状与 refuse 面相同）。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CODE_KIND, BLAME_TABLE } from './studio-knowledge-blame.js';

/** 闸码字面量：只认裸大写下划线形态（第 1 组），单/双引号皆可。
 * ① 直接写台账：recordGate('<码>') —— 扫 lib/ 全部源码。
 * ② 间接写台账：refuse('<码>') —— 只扫决策层，那是 recordGate(code) 的唯一来源。
 * 用字面正则而非模板拼接：self-check 的 shell-injection 判据会误判 `` `…${…}` ``。
 */
const RECORD_GATE = /recordGate\(\s*['"]([A-Z][A-Z0-9_]*)['"]/g;
const REFUSE = /refuse\(\s*['"]([A-Z][A-Z0-9_]*)['"]/g;
export { RECORD_GATE, REFUSE };
const REFUSE_FILE = 'lib/studio-gate-policy.js';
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

export const BLAME_DEFS = [
  {
    id: 'blame-code-mapped',
    level: 'FAIL',
    when: '台账闸码（`recordGate(\'<码>\')` 与决策层 `refuse(\'<码>\')` 的字面量码）没有同时登记进 CODE_KIND 与 BLAME_TABLE，或两张表的键集合彼此不一致',
    check: '扫 `lib/**/*.js` 的 `recordGate(\'<码>\')` 与 `lib/studio-gate-policy.js` 的 `refuse(\'<码>\')`（后者是 `recordGate(code)` 变量通路的唯一来源），逐个断言两张表都有键；再双向比对两张表的键集合。只认 /^[A-Z][A-Z0-9_]*$/ 的裸字符串字面量（单/双引号皆可，模板字符串 `${}` 拼接仍漏报），函数返回的 `code:` 返回码与普通参数校验码不参与',
    action: '打回：在 lib/studio-knowledge-blame.js 的 CODE_KIND 补 kind（test|constraint|state|git|env）、在 BLAME_TABLE 补 { role, stage }，别让新闸码静默变成 unknown',
    run(ctx) {
      const dir = String(ctx.dir ?? '').trim();
      if (!dir) return [];
      const hits = [];
      for (const [code, where] of ledgerCodeSites(dir)) {
        const missing = [];
        if (!Object.prototype.hasOwnProperty.call(BLAME_TABLE, code)) missing.push('BLAME_TABLE');
        if (!Object.prototype.hasOwnProperty.call(CODE_KIND, code)) missing.push('CODE_KIND');
        if (!missing.length) continue;
        hits.push({
          path: where.path,
          line: where.line,
          evidence: `${code} 未登记进 ${missing.join(' / ')}（闸码漏归因会静默变 unknown）`,
        });
      }
      // 双向一致：两张表任一多出的键，另一张缺它就是同一个洞的另一半。
      for (const code of Object.keys(BLAME_TABLE)) {
        if (Object.prototype.hasOwnProperty.call(CODE_KIND, code)) continue;
        hits.push({ path: 'lib/studio-knowledge-blame.js', evidence: `${code} 在 BLAME_TABLE 里但 CODE_KIND 没有` });
      }
      for (const code of Object.keys(CODE_KIND)) {
        if (Object.prototype.hasOwnProperty.call(BLAME_TABLE, code)) continue;
        hits.push({ path: 'lib/studio-knowledge-blame.js', evidence: `${code} 在 CODE_KIND 里但 BLAME_TABLE 没有` });
      }
      return hits;
    },
  },
];
