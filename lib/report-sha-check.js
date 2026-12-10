/**
 * 结算报告里的提交号核验（#227）。
 *
 * 交付报告是纯文本，没人校验它说的是不是真的。实测过一次：报告写「副本 commit `8a6c4f0`」，
 * 而那个对象在副本与主干都解析不出来（#224 现场），报告里「已验证」的段落跟着不可信。
 * 行号类难机器判（#182、#190 各一次），**提交号可以** —— 所以结算前把 token 抠出来丢给 git 验。
 *
 * 判定顺序是「副本 → 主仓」：报告里最该引用的是副本 HEAD（交付就在那儿），但合并已经落地、
 * 副本被 landMerge 拆掉时只剩主仓 —— 副本不存在不许把一切都判成不可解析。
 * 两边都跑不动 git 才返回 null（判不了），调用方不许把 null 当成「全对」或「全错」。
 */

import { execFileSync } from 'node:child_process';

/**
 * 报告里出现的、形如 commit sha 的短 hash（7–40 位十六进制）。
 *
 * 外部仓库的提交要写成 `repo@sha` 形态：`@` 前不是纯 hex，正则从 `@` 后取到的是完整 token，
 * 而 `repo` 前缀会被 `\b` 挡住 —— 于是不会把它当成「本仓必须能解析」的提交号。
 */
export function reportShas(text) {
  const out = new Set();
  for (const m of String(text ?? '').matchAll(/\b[0-9a-f]{7,40}\b/g)) out.add(m[0]);
  return [...out];
}

/**
 * 报告里引用、但在 `dir` 这一个仓库里查不到的 sha。
 *
 * @returns {string[]|null} 查不到的 sha 列表；`null` = 判不了（目录不是 git 仓库、
 *   git 跑不动），调用方不要把它当成「全部有问题」也不要当成「全部没问题」。
 */
export function unverifiedShas(dir, text) {
  const shas = reportShas(text);
  if (!shas.length) return [];
  // 一次 `cat-file --batch-check` 就把整篇报告验完（Windows 上每次 spawn ~50–100ms，
  // 逐个验 36 个 sha 要 2 秒；批量后固定一个进程）。
  // 「不是 git 仓库」也在这里发现：cat-file 直接失败 ⇒ 判不了，省掉单独一次 rev-parse。
  let missing;
  try {
    const out = execFileSync('git', ['--no-optional-locks', '-C', dir, 'cat-file', '--batch-check'], {
      input: shas.join('\n') + '\n',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    missing = out.split('\n')
      .filter((line) => line && / missing$| ambiguous$/.test(line))
      .map((line) => line.split(' ')[0]);
  } catch {
    return null; // 不是 git 仓库 / 查不动 ⇒ 判不了（既不当「全对」也不当「全错」）
  }
  // 40 位整长 sha 查不到就是真没有，不必再展开（省一次进程）。
  const bad = missing.filter((sha) => sha.length >= 40);
  // 被摘要截断的简称（`4f7e8aff`）查不到时，一次 `rev-parse --disambiguate` 把**所有**
  // 前缀一起丢给 git —— 之前一个 ghost 一次 spawn，10 个 ghost 要多 0.5 秒。
  // 它的输出只有对象全名、不标是哪个前缀命中的，所以自己按前缀匹配。
  const shortShas = missing.filter((sha) => sha.length < 40);
  if (shortShas.length) {
    const resolved = new Set();
    try {
      const out = execFileSync('git', [
        '--no-optional-locks', '-C', dir, 'rev-parse',
        ...shortShas.map((sha) => '--disambiguate=' + sha),
      ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
      for (const full of out.split('\n').map((line) => line.trim()).filter(Boolean)) {
        for (const sha of shortShas) if (full.startsWith(sha)) resolved.add(sha);
      }
    } catch { /* 一个都没展开 → 全部记「查不到」 */ }
    for (const sha of shortShas) if (!resolved.has(sha)) bad.push(sha);
  }
  return bad;
}

/**
 * 按「副本 → 主仓」两级目录验一篇报告，返回两级都解析不出的 sha。
 *
 * @param {{copyDir?:string, repoDir?:string, text?:string}} opts
 *   copyDir = 该单副本路径（台账 `issue.worktree`，可能已被 landMerge 拆掉）；
 *   repoDir = 主仓根（台账所在目录）。
 * @returns {string[]|null} 两级都解析不出的 sha；`null` = 判不了（一个目录都跑不动 git）。
 */
export function unresolvedReportShas({ copyDir, repoDir, text } = {}) {
  const shas = reportShas(text);
  if (!shas.length) return [];
  let pending = shas;
  let judged = false; // 至少有一个目录能给出答案（git 跑得动）
  for (const dir of [copyDir, repoDir]) {
    const where = String(dir ?? '').trim();
    if (!where || !pending.length) continue;
    const missing = unverifiedShas(where, pending.join('\n'));
    if (missing === null) continue; // 判不了：换下一个目录，别把「跑不动」当「不存在」
    judged = true;
    pending = missing; // copy 里没有的，去主仓再验一次
  }
  return judged ? pending : null;
}
