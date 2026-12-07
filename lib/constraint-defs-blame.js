/**
 * constraint-defs-blame —— 内置判据（闸码归因登记自查，1 条，#142）。
 *
 * lib/studio-knowledge-blame.js 的两张表（CODE_KIND / BLAME_TABLE）是闭集：
 * blameFromSignal() 查不到码就回 unknown/unknown，把「表没跟上」伪装成指标退化
 * （unknownShare 被新闸码抬高）。闸码是 recordGate 写进台账 issue.gate.code 的，
 * 所以「谁 recordGate 谁必须登记」这道自查必须机器判 —— 否则下次加闸照样漏。
 *
 * // ponytail: 只认 recordGate('<字面量>')。recordGate(someVar)（本仓 gates-merge 的
 * // 变量拒绝码那一次调用）扫不到；也只证明「有登记」，不证明「归因语义对」。
 * // 没有扫全仓 `code: '<码>'` 字面量：全仓 179 处里绝大多数是参数校验码（NO_ISSUE_ID 之类），
 * // 它们本来就到不了 signalFromIssue 读的两个面（issue.gate.code / 裸码 issue.error）；
 * // 要求全部登记只会把表灌成噪音。向上抛的码（如 COMMIT_OUT_OF_SCOPE）靠人登记 + 用例守住。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CODE_KIND, BLAME_TABLE } from './studio-knowledge-blame.js';

/** 闸码字面量：只认裸大写下划线形态，`recordGate(code)` 这种变量调用天然扫不到。 */
const RECORD_GATE = /recordGate\(\s*'([A-Z][A-Z0-9_]*)'/g;
/** 跳过构建产物：bundle 里的 recordGate 不是源码声明。 */
const SKIP_DIRS = new Set(['node_modules', 'web-dist', 'dist', 'coverage', '.git']);

/** 收集 lib/ 下所有源码文件（相对 ctx.dir 的路径，正斜杠）。 */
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

/** `recordGate('<码>')` 出现处：码 → 第一处「文件:行」。 */
export function recordedGateCodes(dir) {
  const seen = new Map();
  for (const file of libFiles(dir)) {
    let text;
    try { text = readFileSync(file.abs, 'utf8'); } catch { continue; }
    text.split(/\r?\n/).forEach((line, i) => {
      RECORD_GATE.lastIndex = 0;
      for (let m = RECORD_GATE.exec(line); m; m = RECORD_GATE.exec(line)) {
        if (!seen.has(m[1])) seen.set(m[1], `${file.rel}:${i + 1}`);
      }
    });
  }
  return seen;
}

export const BLAME_DEFS = [
  {
    id: 'blame-code-mapped',
    level: 'FAIL',
    when: '源码里 recordGate(\'<码>\') 的字面量码没有同时登记进 CODE_KIND 与 BLAME_TABLE（或两张表彼此不一致）',
    check: '扫 `lib/**/*.js` 的 `recordGate(\'<码>\')` 字面量，逐个断言两张表都有键；再双向比对两张表的键集合。只认 /^[A-Z][A-Z0-9_]*$/，变量调用与普通错误码不参与',
    action: '打回：在 lib/studio-knowledge-blame.js 的 CODE_KIND 补 kind（test|constraint|state|git|env）、在 BLAME_TABLE 补 { role, stage }，别让新闸码静默变成 unknown',
    run(ctx) {
      const dir = String(ctx.dir ?? '').trim();
      if (!dir) return [];
      const hits = [];
      for (const [code, where] of recordedGateCodes(dir)) {
        const missing = [];
        if (!Object.prototype.hasOwnProperty.call(BLAME_TABLE, code)) missing.push('BLAME_TABLE');
        if (!Object.prototype.hasOwnProperty.call(CODE_KIND, code)) missing.push('CODE_KIND');
        if (!missing.length) continue;
        const [path, line] = where.split(':');
        hits.push({
          path,
          line: Number(line) || undefined,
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
