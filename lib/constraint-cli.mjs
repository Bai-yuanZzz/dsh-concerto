#!/usr/bin/env node
/**
 * #93 判据子进程入口：合并闸每次判定都现读盘上的 lib/concerto-constraints.js。
 *
 * 为什么存在：DSH 进程启动时把 lib/concerto-constraints.js 装进了模块缓存，进程内直接调用
 * 永远测的是「启动那一刻」的旧代码 —— 判据引擎改动合进 main / 插件升级落盘后，不重启
 * DSH 就不生效。危险方向是闸变松不生效：旧判据继续假 FAIL，会把人逼去 skipAudit，
 * 把整道机器闸废掉。一次性子进程是唯一能保证「现在盘上是什么就跑什么」的边界。
 * 禁止用 query-string 缓存穿透替代：那只改这一处 import，别处静态引用仍是旧模块，
 * 还会让判据与 formatReport 来自两个版本。
 *
 * 协议：stdin 收 JSON
 *   { dir, rulesRoot?, scope?, declaredDeletes?, base?, head? }  —— 跑一次判定
 *   { mode: 'count' }                                            —— 取盘上 BUILTIN.length
 *   { mode: 'replay', rulesRoot, gateId }                        —— 负例/正例夹具重放（#323）：临时 git 仓 + 盘上判据
 * stdout 出 JSON：
 *   { verdict, report, hits, warnings, tableSource, ruleWarnings } / { builtinCount }
 * 参数坏 / 引擎抛错 → stderr 写原因 + exit 1（调用方把 exit≠0 / 输出不是 JSON 判成 UNKNOWN：
 * 判不了 ≠ 通过，不静默放行）。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

function writeFixtureFiles(root, files) {
  for (const [rel, content] of Object.entries(files && typeof files === 'object' ? files : {})) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, String(content ?? ''), 'utf8');
  }
}

function runFixture(mod, rules, fx) {
  const dir = mkdtempSync(join(tmpdir(), 'gate-replay-'));
  try {
    writeFixtureFiles(dir, fx.base);
    if (!Object.keys(fx.base ?? {}).length) writeFileSync(join(dir, '.fixture'), 'base\n', 'utf8');
    const git = (args) => execFileSync('git', args, {
      cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_AUTHOR_NAME: 'replay', GIT_AUTHOR_EMAIL: 'replay@example.invalid',
        GIT_COMMITTER_NAME: 'replay', GIT_COMMITTER_EMAIL: 'replay@example.invalid' },
    });
    git(['init', '-q']);
    git(['add', '-A']);
    git(['commit', '-q', '--allow-empty', '-m', 'base']);
    writeFixtureFiles(dir, fx.files);
    for (const rel of Array.isArray(fx.deletes) ? fx.deletes : []) rmSync(join(dir, rel), { force: true });
    const result = mod.checkDiff(dir, {
      scope: Array.isArray(fx.scope) ? fx.scope : [],
      declaredDeletes: [],
      base: 'HEAD',
      head: 'WORKTREE',
      constraints: rules.items,
    });
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runReplay(mod, payload, policy) {
  const rules = mod.loadConstraints(payload.rulesRoot || payload.dir);
  const def = (rules.items ?? []).find((d) => String(d.id) === String(payload.gateId));
  if (!def) return { status: 'unverified', red: false, reason: 'NO_DEF' };
  const fx = def.negativeFixture;
  if (!fx || typeof fx !== 'object') return { status: 'unverified', red: false, reason: 'NO_FIXTURE' };
  try {
    const negative = runFixture(mod, rules, fx);
    const hits = Array.isArray(negative.hits) ? negative.hits : [];
    const hit = hits.find((h) => String(h.id) === String(def.id));
    const level = String(hit?.level ?? def.level ?? 'WARN').toUpperCase();
    const sensitive = Array.isArray(policy?.INPUT_SENSITIVE) ? policy.INPUT_SENSITIVE.includes(String(def.id)) : false;
    const red = !!hit && (level === 'FAIL' || sensitive);
    // 正例（#323 §3.3）：修复样本不该命中这条闸，也不该把整闸判 FAIL。
    let positive = { checked: false, pass: null };
    const posFx = def.positiveFixture;
    if (posFx && typeof posFx === 'object') {
      const posResult = runFixture(mod, rules, posFx);
      const posHits = Array.isArray(posResult.hits) ? posResult.hits : [];
      const posHit = posHits.find((h) => String(h.id) === String(def.id));
      const pass = !posHit && posResult.verdict !== 'FAIL';
      positive = {
        checked: true, pass, hit: !!posHit, verdict: posResult.verdict,
        ...(pass ? {} : { reason: posHit ? 'POSITIVE_HIT' : `POSITIVE_VERDICT_${posResult.verdict}` }),
      };
    }
    return {
      status: red ? 'red' : 'not_red',
      red,
      hit: !!hit,
      verdict: negative.verdict,
      positive,
      ...(red ? {} : { reason: hit ? 'NEGATIVE_NOT_BLOCKING' : 'NEGATIVE_NOT_HIT' }),
    };
  } catch (error) {
    // 重放执行失败（git/引擎抛错）是「判不了」，不是弱闸。
    return { status: 'unverified', red: false, reason: `REPLAY_ERROR_${error?.code ?? 'UNKNOWN'}` };
  }
}

try {
  const payload = JSON.parse(readFileSync(0, 'utf8'));
  // 关键一行：运行时按本文件的位置现 import —— 读的是此刻磁盘上的模块，不是调用方进程的缓存。
  // 用 file:// URL 而不是路径字符串：Windows 下动态 import 绝对路径会报 ERR_UNSUPPORTED_ESM_URL_SCHEME。
  const mod = await import(new URL('./concerto-constraints.js', import.meta.url).href);
  if (payload.mode === 'count') {
    process.stdout.write(JSON.stringify({ builtinCount: mod.BUILTIN.length }));
  } else if (payload.mode === 'replay') {
    // 负例重放（#323）：判据从可信 rulesRoot 加载；diffRoot 是夹具临时仓，不是被测副本。
    const policy = await import(new URL('./concerto-gate-policy.js', import.meta.url).href);
    process.stdout.write(JSON.stringify(runReplay(mod, payload, policy)));
  } else {
    // 判据规则也从盘上现读：rulesRoot 指合并目标 —— 不从副本读（副本里改规则给自己降级
    // 是自证循环，这条防线从旧实现原样保留，只换了执行边界）。
    const rules = mod.loadConstraints(payload.rulesRoot || payload.dir);
    const result = mod.checkDiff(payload.dir, {
      scope: Array.isArray(payload.scope) ? payload.scope : [],
      declaredDeletes: Array.isArray(payload.declaredDeletes) ? payload.declaredDeletes : undefined,
      base: payload.base,
      head: payload.head,
      constraints: rules.items,
    });
    process.stdout.write(JSON.stringify({
      verdict: result.verdict,
      report: mod.formatReport(result),
      hits: Array.isArray(result.hits) ? result.hits : [],
      warnings: Array.isArray(result.warnings) ? result.warnings : [],
      ...(result.reason ? { reason: String(result.reason) } : {}),
      // #217：判据用的是哪份归因表（`tree:<sha>` / `host:<startedAt>`）—— 回执里要跟 verdict 一起，
      // 否则同一棵副本在宿主侧与子进程侧给出相反结论时，人分不清是谁判的。
      ...(result.tableSource ? { tableSource: String(result.tableSource) } : {}),
      ruleWarnings: Array.isArray(rules.warnings) ? rules.warnings : [],
    }));
  }
} catch (error) {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exitCode = 1;
}
