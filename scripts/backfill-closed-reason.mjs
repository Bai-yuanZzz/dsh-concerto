#!/usr/bin/env node
/**
 * scripts/backfill-closed-reason.mjs —— 存量 11 单回填（#256 方案 §4）。
 *
 * 为什么要有它：`closedReason` 是 #256 才加的字段，之前的 11 单只有 status，理由散在
 * `mergeCommit` / `error` / 报告正文里。这个脚本把 #255 对账报告逐条核实过的结论补进台账，
 * **不猜**：mergeCommit 一律回 git 里按前缀锚定的 `merge issue-<id>` 主题取，且必须还是 HEAD
 * 的祖先；取不到就**整单跳过**（连 closedReason 都不写）并打印「待人工」原因，不写半条证据。
 *
 * 用法：
 *   node scripts/backfill-closed-reason.mjs <仓库根>            # dry-run（默认）：只打印逐单 diff
 *   node scripts/backfill-closed-reason.mjs <仓库根> --apply    # 真写（幂等：第二次跑无 diff）
 *
 * 边界：只碰下表 8 个编号；写入走 mutateLedger + applyIssuePatch（表级锁 + 行级补丁），
 * 不绕过 #228 的状态单调性守卫。仓库根必须显式传，不从 cwd 往上猜（#166 的根闸）。
 */
import { execFileSync } from 'node:child_process';
import { loadIssues, mutateLedger, applyIssuePatch } from '../lib/concerto-store.js';

/**
 * 回填表：来自 #255 对账报告 §4（每条都在 git 侧核实过）。
 * - mergeCommitFrom：主题前缀锚定的合并提交（`^merge issue-<id>` 后面不再是数字），回填前验祖先
 * - promoteToDone：原来借 FAILED 当中止用，改判关单（DONE + abandoned）
 */
export const BACKFILL_PLAN = Object.freeze([
  { id: '15', mergeCommitFrom: true, closedReason: 'merged' },
  { id: '16', mergeCommitFrom: true, closedReason: 'merged' },
  { id: '33', mergeCommitFrom: true, closedReason: 'merged' },
  { id: '143', mergeCommitFrom: true, closedReason: 'merged' },
  { id: '114', closedReason: 'abandoned', reason: '判定不做（#255 对账确认，存量回填）' },
  { id: '192', closedReason: 'superseded', supersededBy: '182', reason: '被 #182 取代（存量回填）' },
  // #50 / #52 / #53 故意不在表里：它们是 `GAP:FAILED_UNWRITTEN`（FAILED 且 error 为空，现役代码写不出来），
  // 也是 `GAP:ORPHAN_MERGE`。给它们编一个 `closedReason:'merged'` 就是把「不知道谁写的」写成「已落地」，
  // 而 §7 验收明确允许这 3 条常驻告警、由人工逐个看 hunk。机器不替人下这个结论。
  // 这两条是「借 FAILED 当中止」的典型：改判关单。
  { id: '13', closedReason: 'abandoned', promoteToDone: true, reason: '人工中止（存量回填；原为 FAILED + error=人工中止）' },
  { id: '254', closedReason: 'abandoned', promoteToDone: true, reason: '人工中止（存量回填；原为 FAILED + error=人工中止）' },
]);

/**
 * 明确不碰的存量单：`GAP:FAILED_UNWRITTEN`（FAILED 且 error 为空，现役代码写不出来）+ `GAP:ORPHAN_MERGE`。
 * 给它们编一个 `closedReason:'merged'` 就是把「不知道谁写的」写成「已落地」，机器不替人下这个结论；
 * 但 dry-run 必须把它们打印出来，否则验收表里的 11 单看起来只处理了 8 单。
 */
export const NOT_TOUCHED = Object.freeze([
  { id: '50', gap: 'FAILED_UNWRITTEN + ORPHAN_MERGE' },
  { id: '52', gap: 'FAILED_UNWRITTEN + ORPHAN_MERGE' },
  { id: '53', gap: 'FAILED_UNWRITTEN + ORPHAN_MERGE' },
]);

const GIT_TIMEOUT_MS = 30000;

/**
 * 按 `merge issue-<id>` 主题找合并提交。
 * `git log --grep` 是**前缀**匹配：`^merge issue-15` 会撞上 `merge issue-159`，
 * 所以只拿它当粗筛，真正的收口在这里用「id 后面不再是数字」的正则做（规则：锚定后比较）。
 */
export function resolveMergeCommitBySubject(root, id) {
  // 先真的收口：id 不是纯数字就直接判不了（下面两条 `gate: safe` 的依据就在这里，不是口头的）。
  const n = String(id ?? '').trim();
  if (!/^\d+$/.test(n)) return '';
  // gate: safe id 已归一为纯数字（上一行），进正则不构成元字符
  const anchor = new RegExp(`^merge issue-${n}($|[^0-9])`);
  let out;
  try {
    // gate: safe id 已归一为纯数字（同上一处），execFileSync 数组参数不经 shell
    out = execFileSync('git', ['-C', root, 'log', '--all', '--format=%H %s', '--grep', `^merge issue-${n}`], {
      // execFileSync 默认把子进程 stderr 透到父进程（非 git 目录会刷一行 fatal:），显式收口成管道。
      stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: GIT_TIMEOUT_MS, windowsHide: true,
    });
  } catch { return ''; }
  for (const line of String(out).split('\n')) {
    const text = line.trim();
    if (!text) continue;
    const space = text.indexOf(' ');
    const sha = space === -1 ? text : text.slice(0, space);
    const subject = space === -1 ? '' : text.slice(space + 1);
    if (sha && anchor.test(subject)) return sha;
  }
  return '';
}

/** `git merge-base --is-ancestor` 退出码 0 = 祖先；1 = 不是；其它 = 跑不动（当不是，宁缺勿假）。 */
export function isAncestor(root, sha) {
  try {
    execFileSync('git', ['-C', root, 'merge-base', '--is-ancestor', sha, 'HEAD'], {
      stdio: 'ignore', timeout: GIT_TIMEOUT_MS, windowsHide: true,
    });
    return true;
  } catch (error) {
    return error?.status === 0;
  }
}

const pickFields = (row, keys) => Object.fromEntries(keys.map((k) => [k, row?.[k]]));

/**
 * 算一行的补丁（不做 IO 之外的任何写入）。已有值不覆盖：重复跑 = 空补丁。
 *
 * 证据纪律（审校 #256 第 1 条）：`mergeCommitFrom` 的条目拿不到合并提交（或它不是 HEAD 祖先）
 * 就**整单跳过** —— 连 `closedReason:'merged'` 都不写。否则脚本会亲手造出 `MERGED_NO_EVIDENCE`
 * （理由写着 merged、却没有 mergeCommit），把一个「不知道」写成「已落地」。
 *
 * @returns {{patch:object, skip:null|{code:string, reason:string, foundSha?:string}}}
 */
export function patchFor(issue, entry, { root, at } = {}) {
  const id = String(entry.id);
  const patch = { id };
  const status = String(issue?.status ?? '').trim().toUpperCase();
  if (entry.mergeCommitFrom && !String(issue?.mergeCommit ?? '').trim()) {
    const sha = resolveMergeCommitBySubject(root, id);
    if (!sha) return { patch: { id }, skip: { code: 'NO_MERGE_COMMIT', reason: `git 里找不到 "merge issue-${id}" 合并提交` } };
    if (!isAncestor(root, sha)) {
      return { patch: { id }, skip: { code: 'NOT_ANCESTOR', reason: `merge issue-${id} 不是 HEAD 祖先`, foundSha: sha } };
    }
    patch.mergeCommit = sha;
  }
  if (entry.closedReason && !String(issue?.closedReason ?? '').trim()) patch.closedReason = entry.closedReason;
  if (entry.supersededBy && !String(issue?.supersededBy ?? '').trim()) patch.supersededBy = entry.supersededBy;
  if (entry.promoteToDone && status !== 'DONE') patch.status = 'DONE';
  // 非 merged 的理由要交代谁在什么时候关的（与 settleIssue 同规格）。
  if (patch.closedReason && patch.closedReason !== 'merged') {
    patch.closedReasonBy = 'backfill';
    patch.closedReasonAt = String(at ?? new Date().toISOString());
    patch.reason = String(entry.reason ?? '').trim();
  }
  return { patch, skip: null };
}

/**
 * 跑一遍回填。apply=false 只算不写（dry-run）。
 * `skipped` = 证据不足、整单不碰的单（必须由人看 hunk 决定），与 `missing`（台账里没这行）分开。
 * @returns {Promise<{applied:boolean, total:number, changes:object[], missing:string[], skipped:object[]}>}
 */
export async function backfill({ root, apply = false, plan = BACKFILL_PLAN, at } = {}) {
  if (!root) throw new TypeError('backfill: root 必填（仓库根，不从 cwd 猜）');
  const { issues } = await loadIssues(root);
  const rows = new Map((Array.isArray(issues) ? issues : []).map((row) => [String(row.id), row]));
  const changes = [];
  const missing = [];
  const skipped = [];
  for (const entry of plan) {
    const row = rows.get(String(entry.id));
    if (!row) { missing.push(String(entry.id)); continue; }
    const { patch, skip } = patchFor(row, entry, { root, at });
    if (skip) { skipped.push({ id: String(entry.id), ...skip }); continue; }
    const fields = Object.keys(patch).filter((k) => k !== 'id');
    if (!fields.length) continue;
    changes.push({ id: String(entry.id), fields, before: pickFields(row, fields), patch });
  }
  if (apply && changes.length) {
    await mutateLedger(root, (data) => {
      for (const change of changes) applyIssuePatch(data, change.patch);
    }, { ids: changes.map((c) => c.id) });
  }
  return { applied: Boolean(apply) && changes.length > 0, total: rows.size, changes, missing, skipped };
}

const skipCounts = (skipped) => {
  const byCode = {};
  for (const s of skipped) byCode[s.code] = (byCode[s.code] ?? 0) + 1;
  return Object.entries(byCode).map(([k, v]) => `${k} ${v}`).join('，') || '无';
};

export function render(result, { root, apply }) {
  const skipped = result.skipped ?? [];
  const lines = [
    `# closedReason 回填 · ${root}`,
    `台账 ${result.total} 单；回填表命中 ${result.changes.length} 单${result.missing.length ? `；表中缺行 ${result.missing.join('、')}` : ''}`,
    '',
  ];
  for (const change of result.changes) {
    const diffs = change.fields.map((k) => `${k}: ${JSON.stringify(change.before[k] ?? null)} → ${JSON.stringify(change.patch[k])}`);
    lines.push(`- #${change.id} ${diffs.join('；')}`);
  }
  for (const s of skipped) {
    const found = s.foundSha ? `找到了 ${s.foundSha.slice(0, 7)} 但` : '';
    lines.push(`- #${s.id} 待人工：${found}证据不足——${s.reason}；本单不写 closedReason，由人看 hunk 决定`);
  }
  for (const n of NOT_TOUCHED) lines.push(`- #${n.id} 不碰：${n.gap}，不代填理由（#256 口径）`);
  if (!result.changes.length && !skipped.length) lines.push('（无改动：台账已是回填后的样子）');
  lines.push('');
  lines.push(apply
    ? `已写入台账：回填 ${result.changes.length} 单 / 跳过 ${skipped.length} 单（${skipCounts(skipped)}）。`
    : `dry-run：没有写盘（将回填 ${result.changes.length} 单 / 待人工 ${skipped.length} 单）。加 --apply 才写。`);
  return lines.join('\n');
}

const selfPath = (process.argv[1] ?? '').replace(/\\/g, '/');
if (selfPath.endsWith('scripts/backfill-closed-reason.mjs')) {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');
  const root = argv.find((a) => !a.startsWith('--')) ?? '';
  if (!root) {
    console.error('用法：node scripts/backfill-closed-reason.mjs <仓库根> [--apply]');
    process.exitCode = 2;
  } else {
    backfill({ root: root.replace(/\\/g, '/'), apply })
      .then((result) => { console.log(render(result, { root, apply })); })
      .catch((error) => { console.error(error); process.exitCode = 1; });
  }
}
