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
 * 用法：
 *   node scripts/ci-gate.mjs [--base origin/main] [--head HEAD] [--scope "a/**,b/**"]
 * 环境变量（workflow 用 env 传，避免把用户可控文本拼进 shell）：
 *   GATE_BASE / GATE_SCOPE / CONCERTO_PR_BODY / GITHUB_STEP_SUMMARY
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkDiff, formatReport, loadConstraints } from '../lib/concerto-constraints.js';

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

function argOf(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? String(argv[i + 1] ?? '') : '';
}

/** 把结果写进 CI 的 step summary（本地跑没有这个文件就打到 stdout）。 */
function emit(report, env = process.env) {
  const summary = String(env.GITHUB_STEP_SUMMARY ?? '').trim();
  const text = `## gate/concerto\n\n${report}\n`;
  if (summary) {
    try { appendFileSync(summary, text); return; } catch { /* 写不进 summary 就退回 stdout，不影响判定 */ }
  }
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
export function runGate({ dir, base, head = 'HEAD', scope = [], declaredDeletes = [], env = process.env, write = true } = {}) {
  const loaded = loadConstraints(dir);
  const effectiveBase = mergeBaseOf(dir, base, head) || base;
  const result = checkDiff(dir, { base: effectiveBase, head, scope, declaredDeletes, constraints: loaded.items });
  const report = formatReport(result);
  if (write) emit(report, env);
  const verdict = String(result?.verdict ?? 'UNKNOWN').toUpperCase();
  return { ok: verdict === 'PASS' || verdict === 'WARN', verdict, report, result, base: effectiveBase };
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
    const out = runGate({ dir: cwd, base, head, scope: finalScope });
    if (!finalScope.length) {
      process.stderr.write('gate/concerto: 没有 write_scope（PR 正文无标记、GATE_SCOPE 也没给）→ 跳过 outside-write-scope\n');
    }
    process.stderr.write(`gate/concerto: base=${base} head=${head} verdict=${out.verdict}\n`);
    process.exitCode = out.ok ? 0 : 1;
  }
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
  return 'ci-gate self-test PASS';
}
