#!/usr/bin/env node
/**
 * #393：`gate/concerto` 的 CI 侧实现 —— 每次 PR 头都重算，不再靠本地插件往 head 上 POST 状态。
 *
 * 为什么要有它：`gate/concerto` 原来是 Charon 在 `code_merge` 时 POST 到 PR 头提交的 commit status，
 * 于是 head 一换（`gh pr update-branch`、追主干、rebase）它就消失，必需检查永远停在 Expected，
 * `gh pr merge` 报 "base branch policy prohibits the merge"，人只能每让 main 走一步就重盖一次章。
 *
 * 纪律：**判据表只有一份**。这里不复制任何规则，直接 import `lib/constraint-engine.js` 的
 * `checkDiff` / `formatReport` —— 和 `code_constraints check`（lib/constraint-cli.mjs）跑的是同一个
 * 函数、同一份 `lib/constraint-defs*.js`。CI 里进程是新起的，不需要那套子进程隔离（那是为 DSH 进程内
 * 模块缓存准备的），但「同一个函数」这条不能省：两份判据表迟早给出相反结论。
 *
 * 口径与 `code_constraints check` 一致：
 *   base=origin/<base>（workflow 传 github.base_ref），head=HEAD，
 *   scope 取 PR 的 write_scope（PR 正文里的机器可读标记，见 lib/concerto-pr-create.js），没有就跳过该条。
 *
 * 退出码：PASS / WARN → 0；FAIL / UNKNOWN → 1。UNKNOWN 是「判不了」（git 跑不动、基线取不到），
 * 不是通过 —— 与合并闸 CONSTRAINT_UNVERIFIED 同口径，这里必须红。
 *
 * 用法（本地；CI 跑的是**目标分支那份**：`node .gate-base/scripts/ci-gate.mjs`，见 gate.yml）：
 *   node scripts/ci-gate.mjs [--base origin/main] [--head HEAD] [--scope "a/**,b/**"]
 * 环境变量（workflow 用 env 传，避免把用户可控文本拼进 shell）：
 *   GATE_BASE / GATE_SCOPE / CONCERTO_PR_BODY / GATE_RULES_ROOT / GITHUB_STEP_SUMMARY
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as localEngine from '../lib/concerto-constraints.js';

/**
 * 审校④：判据引擎与规则表从**可信根**（目标分支的检出）现 import —— 合并闸的纪律是「规则取主仓、
 * 不从副本读」（lib/concerto-gates-merge.js 的 runConstraintGate 传 rulesRoot=合并目标）：PR 里改
 * docs/constraints.md、或删掉一条内置判据，就能给自己降级，那是自证循环。CI 里 `GATE_RULES_ROOT`
 * 指向 base 分支的第二个检出；本地自检/临时仓没有 lib/ 时退回本文件旁那一份，并把来源写进报告。
 */
async function loadEngine(rulesRoot) {
  const root = String(rulesRoot ?? '').trim();
  if (root) {
    const trusted = resolve(root);
    const p = resolve(trusted, 'lib', 'concerto-constraints.js');
    if (existsSync(p)) {
      try {
        const mod = await import(pathToFileURL(p).href);
        if (typeof mod.checkDiff === 'function' && typeof mod.loadConstraints === 'function') {
          return { mod: { ...localEngine, ...mod }, source: p, rulesRoot: trusted, fallbackReason: '' };
        }
        return { mod: localEngine, source: '', rulesRoot: trusted, fallbackReason: 'engine-incomplete' };
      } catch {
        return { mod: localEngine, source: '', rulesRoot: trusted, fallbackReason: 'engine-unloadable' };
      }
    }
    // 规则表来源仍是可信根（docs/constraints.md），只是那份树里没有 lib/（本地自检、临时仓），
    // 引擎用本文件旁这份 —— 报告里必须分开写，别让人以为整份判据都来自 PR 头。
    return { mod: localEngine, source: '', rulesRoot: trusted, fallbackReason: 'engine-missing' };
  }
  return { mod: localEngine, source: '', rulesRoot: '', fallbackReason: 'no-rules-root' };
}

/** 目标分支那份引擎没接上时的说明：规则表仍是可信根，但判定代码来自 PR 头，得说清楚。 */
const ENGINE_FALLBACK = {
  'engine-missing': '该树没有 lib/concerto-constraints.js',
  'engine-incomplete': '该树的 lib/concerto-constraints.js 导出不全',
  'engine-unloadable': '该树的 lib/concerto-constraints.js 加载失败',
};

/** `a/** b/**` / `a/**,b/**` / 数组 → 去空的字符串数组。 */
export function parseScope(value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(/[\s,]+/);
  return list.map((s) => String(s ?? '').trim()).filter(Boolean);
}

/**
 * PR 正文里的写域标记（由 `prBodyForIssue` 写入）。拿不到返回空数组 = 跳过 outside-write-scope，
 * 与 `code_constraints check` 不给 scope 时同一条口径（引擎会给 warning，不会静默放行别的东西）。
 */
export function scopeFromPrBody(body) {
  const m = /<!--\s*concerto-write-scope:\s*([^>]*?)\s*-->/.exec(String(body ?? ''));
  return m ? parseScope(m[1]) : [];
}

/**
 * 审校③：声明删除的正文标记，与写域同一条通道（由 `prBodyForIssue` 写入）。
 * 不认它，声明删除的单在 CI 侧就成了「写域外未声明删除」= FAIL，同一个 context 两个来源结论相反。
 */
export function declaredDeletesFromPrBody(body) {
  const m = /<!--\s*concerto-declared-deletes:\s*([^>]*?)\s*-->/.exec(String(body ?? ''));
  return m ? parseScope(m[1]) : [];
}

function argOf(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? String(argv[i + 1] ?? '') : '';
}

/**
 * 报告进 step summary，**同时**打到 stdout。
 *
 * 只进 summary 是个坑：CI 里 red 的时候人看的是 job 日志，日志上只剩结算那一行；更要命的是
 * 「跳过 outside-write-scope」这类明细原本只随报告走，一进 summary，stdout/stderr 就什么都不剩，
 * 判据看得见、人看不见。summary 是给 PR 页面加注解的，不是取日志的替代品。
 */
function emit(report, env = process.env) {
  const summary = String(env.GITHUB_STEP_SUMMARY ?? '').trim();
  const text = `## gate/concerto\n\n${report}\n`;
  // summary 写不进（只读/不存在）不影响判定，报告照样在 stdout 上。
  if (summary) { try { appendFileSync(summary, text); } catch { /* 见上 */ } }
  process.stdout.write(text);
}

/**
 * 基线的三方点。`git diff A B` 是**两棵树**之间的差，不是 merge-base 差 —— 直接拿 `origin/main` 当 base，
 * 「main 上别人新加的提交」会被算成本 PR 反向改了什么（真跑就看见一堆 outside-write-scope：main 的新文件
 * 显示成被删、main 的新代码显示成被改回去），于是每个落后于 main 的分支都红。CI 的检出天然落后，所以这
 * 一步必须做，失败才退回原 base（由 checkDiff 自己判 UNKNOWN）。
 */
function mergeBaseOf(dir, base, head) {
  const named = String(base ?? '').trim();
  if (!named || /^[0-9a-f]{7,40}$/i.test(named)) return '';
  try {
    return execFileSync('git', ['--no-optional-locks', '-C', dir, 'merge-base', named, String(head ?? 'HEAD')], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    }).trim();
  } catch { return ''; }
}

/**
 * 跑一次判定并给出退出码。导出给测试直接驱动（测试用真 git 仓，不起子进程也能验越界会红；
 * 但 test/ci-gate.test.mjs 仍以**新进程**跑本文件，验证的正是 CI 里那条边界）。
 */
export async function runGate({ dir, base, head = 'HEAD', scope = [], declaredDeletes = [], rulesRoot = '', env = process.env, write = true } = {}) {
  const engine = await loadEngine(rulesRoot);
  // 规则（内置判据 + docs/constraints.md）也取自可信根；没给就退回 PR 头并在报告里明写，不静默。
  const loaded = engine.mod.loadConstraints(String(rulesRoot ?? '').trim() || dir);
  const effectiveBase = mergeBaseOf(dir, base, head) || base;
  const result = engine.mod.checkDiff(dir, { base: effectiveBase, head, scope, declaredDeletes, constraints: loaded.items });
  // 归因：判据表也可能自我降级（WARN）—— 规则来源必须留在报告里，否则事后看不出用的是哪份表。
  const fallback = ENGINE_FALLBACK[engine.fallbackReason];
  const origin = engine.source
    ? `规则源（目标分支）：${engine.source}`
    : engine.rulesRoot
      // 规则表仍是可信根，但判定代码来自 PR 头 —— 措辞不能让人以为判据整体可信。
      ? `规则源（目标分支）：${engine.rulesRoot}；⚠ ${fallback}，判定引擎用 PR 头那份：本次结论不能当作「不可自降级」的保证`
      : `⚠ 规则源=PR 头（${resolve(dir)}）：没给 --rules-root / GATE_RULES_ROOT，改判据表可能给自己降级`;
  const report = `${engine.mod.formatReport(result)}\n${origin}\n`;
  if (write) emit(report, env);
  const verdict = String(result?.verdict ?? 'UNKNOWN').toUpperCase();
  return { ok: verdict === 'PASS' || verdict === 'WARN', verdict, report, result, base: effectiveBase, engine: { source: engine.source, rulesRoot: engine.rulesRoot, fallbackReason: engine.fallbackReason } };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2);
  if (argv.includes('--self-test')) {
    process.stdout.write(`${selfTest()}\n`);
  } else {
    const cwd = process.cwd();
    const base = (argOf(argv, '--base') || process.env.GATE_BASE || 'origin/main').trim();
    const head = (argOf(argv, '--head') || process.env.GATE_HEAD || 'HEAD').trim();
    const scope = parseScope(argOf(argv, '--scope') || process.env.GATE_SCOPE || '');
    const finalScope = scope.length ? scope : scopeFromPrBody(process.env.CONCERTO_PR_BODY ?? '');
    const rulesRoot = (argOf(argv, '--rules-root') || process.env.GATE_RULES_ROOT || process.env.CONSTRAINTS_ROOT || '').trim();
    const declaredDeletes = declaredDeletesFromPrBody(process.env.CONCERTO_PR_BODY ?? '');
    const out = await runGate({ dir: cwd, base, head, scope: finalScope, declaredDeletes, rulesRoot });
    if (!finalScope.length) {
      process.stderr.write('gate/concerto: 没有 write_scope（PR 正文无标记、GATE_SCOPE 也没给）→ 跳过 outside-write-scope\n');
    }
    if (out.engine.rulesRoot && out.engine.fallbackReason) {
      process.stderr.write(`gate/concerto: ⚠ 判定引擎没从可信根加载（${ENGINE_FALLBACK[out.engine.fallbackReason]}）→ 结论不能当作「不可自降级」的保证\n`);
    }
    // 日志里的一行结论（完整报告在 stdout 上、也进 step summary，那是段落，一个 grep 抓不到结论）：
    // 只吐一个 verdict=FAIL，读日志的人就不知道是哪条判据、判不了还是越界 —— 判据明细必须留在这一行里。
    process.stderr.write(`gate/concerto: base=${base} head=${head} rulesRoot=${rulesRoot || '(PR 头)'} verdict=${out.verdict}${verdictDetail(out)}\n`);
    process.exitCode = out.ok ? 0 : 1;
  }
}

/** 给 stderr 那行附上「为什么」：判不了的原因 + 命中判据（id:level）。PASS 时为空。 */
function verdictDetail(out) {
  if (out?.ok) return '';
  // 压平换行：这条是日志的一行，多行 reason（git 的 fatal 常常带两行）会把后续行从 grep 里切碎。
  const reason = String(out?.result?.reason ?? '').replace(/\s+/g, ' ').trim();
  const hits = Array.isArray(out?.result?.hits) ? out.result.hits : [];
  const ids = [...new Set(hits.map((hit) => `${hit.id}:${hit.level}`))];
  return `${reason ? ` reason=${reason}` : ''}${ids.length ? ` 命中=${ids.join(',')}` : ' 命中=(无)'}`;
}

/** 只读自检：`node scripts/ci-gate.mjs --self-test` 不需要真 PR。 */
export function selfTest() {
  const cases = [
    ['a/** b/**', ['a/**', 'b/**']],
    ['a/**,b/**', ['a/**', 'b/**']],
    ['', []],
  ];
  for (const [input, want] of cases) {
    const got = parseScope(input);
    if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`parseScope(${JSON.stringify(input)}) = ${JSON.stringify(got)}`);
  }
  const scoped = scopeFromPrBody('body\n<!-- concerto-write-scope: lib/**, docs/** -->\n');
  if (JSON.stringify(scoped) !== JSON.stringify(['lib/**', 'docs/**'])) throw new Error(`scopeFromPrBody = ${JSON.stringify(scoped)}`);
  if (scopeFromPrBody('no marker').length) throw new Error('无标记时应返回空（跳过该条）');
  const deletes = declaredDeletesFromPrBody('body\n<!-- concerto-declared-deletes: lib/old.js, docs/x.md -->\n');
  if (JSON.stringify(deletes) !== JSON.stringify(['lib/old.js', 'docs/x.md'])) throw new Error(`declaredDeletesFromPrBody = ${JSON.stringify(deletes)}`);
  if (declaredDeletesFromPrBody('no marker').length) throw new Error('无声明删除标记时应返回空');
  return 'ci-gate self-test PASS';
}
