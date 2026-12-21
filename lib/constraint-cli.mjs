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
 *   { mode: 'core', dir, rulesRoot?, base?, head? }              —— 只跑受保护核心判定（skipAudit 时仍要跑）
 *   { mode: 'replay', rulesRoot, gateId }                        —— 负例/正例夹具重放（#323）：临时 git 仓 + 盘上判据
 * stdout 出 JSON：
 *   { verdict, report, hits, warnings, tableSource, ruleWarnings, protectedCore } / { protectedCore } / { builtinCount }
 * 参数坏 / 引擎抛错 → stderr 写原因 + exit 1（调用方把 exit≠0 / 输出不是 JSON 判成 UNKNOWN：
 * 判不了 ≠ 通过，不静默放行）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { runReplay } from './constraint-replay.js';

try {
  const payload = JSON.parse(readFileSync(0, 'utf8'));
  // 判据引擎与 gate-policy 优先从可信 rulesRoot（合并目标/主仓）现 import（#323 审校：
  // 否则子进程 CLI 从被测副本自己的 lib 加载引擎，副本篡改 lib 就能影响重放）；
  // rulesRoot 没有 lib（如测试临时工作区）才回退到本文件旁的模块。
  // 用 file:// URL 而不是路径字符串：Windows 下动态 import 绝对路径会报 ERR_UNSUPPORTED_ESM_URL_SCHEME。
  const loadAsync = (rulesRoot, rel, fallback) => {
    const root = String(rulesRoot ?? '').trim();
    if (root) {
      const p = join(root, rel);
      if (existsSync(p)) return import(pathToFileURL(p).href);
    }
    return import(new URL(fallback, import.meta.url).href);
  };
  // #326 受保护核心：guard 与判据引擎同源，从可信 rulesRoot 加载（副本改 guard 不能给自己降级）。
  const computeProtectedCore = async (root, dir, base, head) => {
    const guard = await loadAsync(root, 'lib/concerto-core-guard.js', './concerto-core-guard.js');
    const diffMod = await loadAsync(root, 'lib/constraint-diff.js', './constraint-diff.js');
    const diff = diffMod.collectDiff(dir, { base, head });
    return diff.error
      ? { error: diff.error, hits: [], weakened: [] }
      : { error: '', hits: guard.protectedCoreHits(diff), weakened: guard.weakenedConstraintHits(diff) };
  };
  if (payload.mode === 'count') {
    const mod = await loadAsync('', 'lib/concerto-constraints.js', './concerto-constraints.js');
    process.stdout.write(JSON.stringify({ builtinCount: mod.BUILTIN.length }));
  } else if (payload.mode === 'core') {
    const protectedCore = await computeProtectedCore(payload.rulesRoot, payload.dir, payload.base, payload.head);
    process.stdout.write(JSON.stringify({ protectedCore }));
  } else if (payload.mode === 'replay') {
    // 负例重放（#323）：判据从可信 rulesRoot 加载；diffRoot 是夹具临时仓，不是被测副本。
    const rulesRoot = payload.rulesRoot || payload.dir;
    const mod = await loadAsync(rulesRoot, 'lib/concerto-constraints.js', './concerto-constraints.js');
    const policy = await loadAsync(rulesRoot, 'lib/concerto-gate-policy.js', './concerto-gate-policy.js');
    process.stdout.write(JSON.stringify(runReplay(mod, payload, policy)));
  } else {
    // 判据规则也从盘上现读：rulesRoot 指合并目标 —— 不从副本读（副本里改规则给自己降级
    // 是自证循环，这条防线从旧实现原样保留，只换了执行边界）。
    const rulesRoot = payload.rulesRoot || payload.dir;
    // 默认判定：引擎只认显式传入的可信 rulesRoot，或本文件旁的磁盘模块；
    // 不能按 payload.dir（diff/临时仓）加载引擎 —— 那是被测副本，自检也传临时仓当 dir。
    const mod = await loadAsync(payload.rulesRoot, 'lib/concerto-constraints.js', './concerto-constraints.js');
    const rules = mod.loadConstraints(rulesRoot);
    const result = mod.checkDiff(payload.dir, {
      scope: Array.isArray(payload.scope) ? payload.scope : [],
      declaredDeletes: Array.isArray(payload.declaredDeletes) ? payload.declaredDeletes : undefined,
      base: payload.base,
      head: payload.head,
      constraints: rules.items,
    });
    const protectedCore = await computeProtectedCore(payload.rulesRoot, payload.dir, payload.base, payload.head);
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
      protectedCore,
    }));
  }
} catch (error) {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exitCode = 1;
}
