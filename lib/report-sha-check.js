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
 * 句子里带这些标记词的 token 是**诚实标注的外部/临时/示例**，不是本仓提交号（#426）。
 *
 * #422/#424 现场：写者按施工单在 `.Concerto\tmp` 里造复现仓，引它的 merge sha 是诚实行为，
 * 却因为「token 形态像 sha」被整份退回。判定按**句子**而不是整篇：一句「示例」只豁免那一句，
 * 否则一句「示例」就成了编造 sha 的走私通道。test ⑬ 用清空这张表反证它真的在起作用。
 * 切句是**按标点硬切**（换行、句号、分号、竖线），不认语义：标记词必须和 token 落在同一段标点之间。
 * **逗号/冒号不是句界**（#426 复审实测）：#422 那份被拒报告里「临时仓」距两个 token 89 / 104 字符，
 * 中间夹着 `：` 和 `，` —— 把逗号也当句界等于把要修的真实文本重新切碎（`fc45e71` 那次加严因此被退回，
 * 用例⑮ 直接吃台账里那份原文钉住它）。代价：同一句里标记词之后裸写的 sha 也会被放过，
 * 这是刻意取舍（假阴性有界，假阳性会把整份报告退回）；换句就不放过，见 test ⑪。
 * 引用外部仓库的提交，最稳的写法仍是 `owner/repo@<sha>`（见 `scanReportShas()` 里 `@` 前缀那条豁免）。
 */
export const PLACEHOLDER_HINTS = [
  '临时仓', '临时目录', '复现仓', '探针', '沙箱仓', '示例', '编的', '占位',
  'example', '%TEMP%', '.Concerto\\tmp', '.Concerto/tmp',
];

// 句界只有这几个：逗号/冒号不切，理由见上面 PLACEHOLDER_HINTS 的注释（#426 复审实测）。
const SENTENCE_BREAK = /[\n\r。；;|]/;

/** 取 `[start, start+length)` 这个 token 所在的句子（按 `SENTENCE_BREAK` 标点硬切）。 */
function sentenceAt(text, start, length) {
  let from = start;
  while (from > 0 && !SENTENCE_BREAK.test(text[from - 1])) from -= 1;
  let to = start + length;
  while (to < text.length && !SENTENCE_BREAK.test(text[to])) to += 1;
  return text.slice(from, to);
}

function isPlaceholderSentence(sentence) {
  // 每次现读 PLACEHOLDER_HINTS（不去缓存小写副本）：测试要能清空它反证这条豁免真的生效。
  const lowered = sentence.toLowerCase();
  return PLACEHOLDER_HINTS.some((hint) => lowered.includes(hint.toLowerCase()));
}

/**
 * 报告里所有「像提交号」的 token，分成「本仓必须能解析」与「按 `repo@sha` 豁免」两拨。
 *
 * 豁免有两种：① 外部仓库的提交写成 `repo@sha`（施工单第 4 步）；② 句子自报是临时/复现/示例
 * 的 token（#426，见 `PLACEHOLDER_HINTS`）。`@` 是词边界，正则照样会
 * 把 `@` 后面的 hex 抠出来 —— 必须按位置判，否则豁免只是注释里的一句谎（#227 审校实测）。
 * `@` 前那段如果不是纯 hex（`owner/repo`）不会被匹配；碰巧是 hex 的仓库名（`abcdef0@1234567`）
 * 由「后一个字符是 `@`」挡掉，不当提交号。
 *
 * 纯十进制 7+ 位不当提交号形态：报告里天天出现日期（`20261211`）、单号（`#1234567`）、
 * 计数，拿它们硬拒面太大（审校发现 5）。代价见 `ponytail:` 注：全数字的短 sha 会漏验。
 */
function scanReportShas(text) {
  const raw = String(text ?? '');
  const shas = new Set();
  const exempted = new Set();
  for (const m of raw.matchAll(/\b[0-9a-fA-F]{7,40}\b/g)) {
    const token = m[0].toLowerCase(); // git 接受大写对象名，但统一小写比较好比对/去重
    // ponytail: 全数字 7–39 位不验（日期/单号误伤面大于「编个全数字 sha」的面）；
    // 若实测有人用全数字短 sha 交付，改成「必须出现在 commit/sha/提交 附近」的上下文判据。
    if (!/[a-f]/.test(token) && token.length < 40) continue;
    const next = raw[m.index + m[0].length];
    if (next === '@') continue; // `repo@sha` 的前半段，不是提交号
    if (raw[m.index - 1] === '@') { exempted.add(token); continue; } // 外部仓库提交：本仓不校验
    // #426：临时/复现/示例类的 sha 按句子豁免（必须回显，不能用它走私编造的 sha）。
    if (isPlaceholderSentence(sentenceAt(raw, m.index, m[0].length))) { exempted.add(token); continue; }
    shas.add(token);
  }
  return { shas: [...shas], exempted: [...exempted] };
}

/** 报告里本仓必须能解析的提交号（小写去重）。 */
export function reportShas(text) {
  return scanReportShas(text).shas;
}

/** 报告里按 `repo@sha` 豁免、没拿去本仓校验的 token —— 结算/`set` 的回执必须回显它。 */
export function exemptedReportShas(text) {
  return scanReportShas(text).exempted;
}

/**
 * 豁免清单按**来源**分流（#428）：`{ repo, sentence }`。
 *
 * #426 把判据放宽成两种豁免后，回执只说「按 repo@sha 豁免」就是一句新谎 —— 审计者会去
 * 找那个根本不存在的 `@`。分流读的是豁免 token 在报告里的**写法**（前面紧挨 `@` 就是外部
 * 仓库写法），不重造扫描：判据仍然只有 `scanReportShas` 一份（#426 正在改它，本函数不掺和）。
 * `exempted` 可注入，只为在判据扩宽之前也能单测这条分流。
 */
export function exemptedReportShasByKind(text, exempted = exemptedReportShas(text)) {
  const lowered = String(text ?? '').toLowerCase();
  const out = { repo: [], sentence: [] };
  for (const sha of exempted ?? []) {
    const token = String(sha).toLowerCase();
    (lowered.includes('@' + token) ? out.repo : out.sentence).push(token);
  }
  return out;
}

/**
 * 回执/日志里回显豁免清单的那一句 —— 结算、`set report=`、子会话结束三处共用一份文案，
 * 两种来源分别计数并点名，谁也不许被压成「按 repo@sha 豁免」一句（#428）。
 */
export function exemptedReportNote(text, exempted = exemptedReportShas(text)) {
  const { repo, sentence } = exemptedReportShasByKind(text, exempted);
  if (!repo.length && !sentence.length) return '';
  const parts = [];
  if (repo.length) parts.push(`${repo.length} 个外部仓库写法 owner/repo@sha：${repo.join('、')}`);
  if (sentence.length) parts.push(`${sentence.length} 个句子自报临时/复现/示例：${sentence.join('、')}`);
  return `已豁免 ${repo.length + sentence.length} 个提交号（${parts.join('；')}）`;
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
