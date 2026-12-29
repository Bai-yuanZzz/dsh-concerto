// #227：结算报告里的提交号没人核 —— 写一个不存在的 sha 也能落账。
// 钉住：结算报告里每个 `\b[0-9a-f]{7,40}\b` token 必须在「副本 → 主仓」两级里至少一级解析得出，
// 两级都查不到 ⇒ 拒结算（status 不前移、报告与幽灵 sha 留档、回执点名 + 给出出口）。
// 判不了（两边都不是 git 仓库）⇒ 不拒绝也不当作通过。反证：注掉 settleIssue 里的硬门，①②必红。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';

import { settleIssue } from '../lib/concerto-dispatch-land.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import {
  unresolvedReportShas, reportShas, exemptedReportShas, PLACEHOLDER_HINTS,
  exemptedReportShasByKind, exemptedReportNote,
} from '../lib/report-sha-check.js';

const FAKE = 'abcdef0'; // 7 位，仓库里不存在
// gate: safe 数组参数直传 git，不经过 shell 拼接，无注入面
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
const commit = (cwd, message) => execFileSync('git', [
  '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', message,
], { cwd, encoding: 'utf8' });

function makeRepo(label) {
  const repo = mkdtempSync(join(tmpdir(), `cs-sha227-${label}-`));
  git(repo, 'init', '-q', '-b', 'main');
  commit(repo, 'init');
  return repo;
}

function addCopy(repo, label) {
  const wt = join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt-${label}`);
  git(repo, 'worktree', 'add', '-q', '-b', `issue-${label}`, wt);
  writeFileSync(join(wt, 'f.txt'), 'changed\n');
  git(wt, 'add', '-A');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'work'], { cwd: wt });
  return { wt, sha: git(wt, 'rev-parse', 'HEAD') };
}

function cleanup(repo) {
  rmSync(repo, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  for (const entry of [join(repo, '..')]) void entry;
}

test('① 报告写一个不存在的 sha ⇒ 拒结算，回执点名该 sha 并给出真实值出口', async () => {
  const repo = makeRepo('fake');
  try {
    const { wt } = addCopy(repo, '227a');
    await upsertIssue(repo, { id: '227a', status: 'RUNNING', worktree: wt, title: 't' });
    const res = await settleIssue(repo, '227a', { ok: true, report: `改完了，提交 ${FAKE}，npm test 全绿。` });
    assert.equal(res.ok, false, `必须拒结算：${JSON.stringify(res)}`);
    assert.equal(res.code, 'REPORT_SHA_UNVERIFIED');
    assert.deepEqual(res.unresolved, [FAKE], '回执要点名解析不出来的 token');
    assert.match(res.note, /abcdef0/);
    assert.match(res.note, /log --oneline -1/, '出口必须给出取真实提交号的命令');
    const row = await getIssue(repo, '227a');
    assert.equal(row.status, 'RUNNING', '拒结算 = status 不前移');
    assert.ok(String(row.report ?? '').includes(FAKE), '报告正文必须留档，否则证据跟着报告一起丢');
    assert.deepEqual(row.reportUnverified, [FAKE], '幽灵 sha 记进既有字段');
  } finally { cleanup(repo); }
});

test('② 报告写副本 HEAD 的真 sha ⇒ 放行（RUNNING→REVIEW）', async () => {
  const repo = makeRepo('copy-head');
  try {
    const { wt, sha } = addCopy(repo, '227b');
    await upsertIssue(repo, { id: '227b', status: 'RUNNING', worktree: wt, title: 't' });
    const res = await settleIssue(repo, '227b', { ok: true, report: `改完，提交 ${sha}。` });
    assert.equal(res.ok, true, `副本 HEAD 必须放行：${JSON.stringify(res)}`);
    assert.equal((await getIssue(repo, '227b')).status, 'REVIEW');
  } finally { cleanup(repo); }
});

test('③ 只在主仓能解析的 sha ⇒ 放行；副本已拆也照样先试主仓（不是「全判不可解析」）', async () => {
  const repo = makeRepo('main-only');
  try {
    const { wt } = addCopy(repo, '227c');
    commit(repo, 'main-only'); // 主干上、副本里没有的提交
    const mainSha = git(repo, 'rev-parse', 'HEAD');
    await upsertIssue(repo, { id: '227c', status: 'RUNNING', worktree: wt, title: 't' });
    const res = await settleIssue(repo, '227c', { ok: true, report: `主干提交 ${mainSha}` });
    assert.equal(res.ok, true, `主干 sha 必须放行：${JSON.stringify(res)}`);
    assert.equal((await getIssue(repo, '227c')).status, 'REVIEW');

    // 副本已被 landMerge 拆掉：copyDir 不存在，只许落到主仓，不许把一切都判成不可解析。
    await upsertIssue(repo, { id: '227d', status: 'RUNNING', worktree: join(repo, '..', 'gone-copy-227d'), title: 't' });
    const gone = await settleIssue(repo, '227d', { ok: true, report: `主干提交 ${mainSha}` });
    assert.equal(gone.ok, true, `副本不存在时必须先试主仓：${JSON.stringify(gone)}`);
    // 但假 sha 在同样形态下仍然要拒（证明上一条不是「判不了所以放行」）。
    await upsertIssue(repo, { id: '227e', status: 'RUNNING', worktree: join(repo, '..', 'gone-copy-227e'), title: 't' });
    const stillFake = await settleIssue(repo, '227e', { ok: true, report: `提交 ${FAKE}` });
    assert.equal(stillFake.code, 'REPORT_SHA_UNVERIFIED');
  } finally { cleanup(repo); }
});

test('④ 协议行与计数不误判：TEST-COVERAGE: executed=21/24', async () => {
  const repo = makeRepo('protocol');
  try {
    const { wt } = addCopy(repo, '227f');
    await upsertIssue(repo, { id: '227f', status: 'RUNNING', worktree: wt, title: 't' });
    const report = [
      '改完。',
      'TEST-COVERAGE: executed=21/24',
      'VERDICT: PASS',
    ].join('\n');
    assert.deepEqual(reportShas(report), [], '协议行/计数里没有 7-40 位十六进制 token');
    const res = await settleIssue(repo, '227f', { ok: true, report });
    assert.equal(res.ok, true, `协议行不许误判：${JSON.stringify(res)}`);
  } finally { cleanup(repo); }
});

test('⑤ 一真一假 ⇒ 仍拒，且只点名假的（严格逐 token）', async () => {
  const repo = makeRepo('mixed');
  try {
    const { wt, sha } = addCopy(repo, '227g');
    await upsertIssue(repo, { id: '227g', status: 'RUNNING', worktree: wt, title: 't' });
    const res = await settleIssue(repo, '227g', { ok: true, report: `真提交 ${sha}，另一个 ${FAKE}` });
    assert.equal(res.code, 'REPORT_SHA_UNVERIFIED');
    assert.deepEqual(res.unresolved, [FAKE], '真的那个不许被连坐');
  } finally { cleanup(repo); }
});

test('⑥ 判不了（两边都不是 git 仓库）⇒ 不拒绝、不写标记', async () => {
  const plain = mkdtempSync(join(tmpdir(), 'cs-sha227-plain-'));
  try {
    assert.equal(unresolvedReportShas({ copyDir: undefined, repoDir: plain, text: `提交 ${FAKE}` }), null, '非 git 目录 = 判不了');
    await upsertIssue(plain, { id: '227h', status: 'RUNNING', title: 't' });
    const res = await settleIssue(plain, '227h', { ok: true, report: `改完，提交 ${FAKE}` });
    assert.equal(res.ok, true, '判不了不许当「全错」拒绝');
    const row = await getIssue(plain, '227h');
    assert.equal(row.status, 'REVIEW');
    assert.equal(row.reportUnverified, undefined, '判不了也不许当「全对」写标记');
  } finally { rmSync(plain, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
});

// #227 审校发现 1：`repo@sha` 豁免曾经只是注释里的一句谎（`@` 是词边界，照样被抓去本仓验）。
test('⑦ 外部仓库提交写 repo@sha ⇒ 不拿本仓校验，回执回显豁免清单', async () => {
  const repo = makeRepo('external');
  try {
    const { wt } = addCopy(repo, '227i');
    await upsertIssue(repo, { id: '227i', status: 'RUNNING', worktree: wt, title: 't' });
    const text = '外部仓库 owner/repo@8a6c4f0 已合并到它那边的主干。';
    assert.deepEqual(reportShas(text), [], 'repo@sha 后的 sha 不算本仓提交号');
    assert.deepEqual(exemptedReportShas(text), ['8a6c4f0'], '豁免清单要能单独取出来');
    // 仓库名碰巧是 hex（`abcdef0@...`）也不许把前半段当提交号。
    assert.deepEqual(reportShas('见 owner/abcdef0@1234567'), []);
    const res = await settleIssue(repo, '227i', { ok: true, report: text });
    assert.equal(res.ok, true, `repo@sha 必须放行：${JSON.stringify(res)}`);
    assert.deepEqual(res.exempted, ['8a6c4f0'], '回执必须回显豁免了哪几个 token');
    assert.match(String(res.note ?? ''), /8a6c4f0/, 'note 里也要点名');
    // #428：回执不能再说「按 repo@sha 豁免」—— 豁免现在有两种来源（外部写法 / 句子自报）。
    assert.match(String(res.note ?? ''), /1 个外部仓库写法/, `回执要分来源：${res.note}`);
    assert.match(String(res.note ?? ''), /已豁免 1 个提交号/);
    assert.doesNotMatch(String(res.note ?? ''), /按 repo@sha 豁免本仓校验/, '旧口径整句不许再出现');
  } finally { cleanup(repo); }
});

// #227 审校发现 4：git 接受大写对象名，正则却只认小写 ⇒ 大写幽灵 sha 能落账。
test('⑧ 大写 sha 同等待遇：真值放行、幽灵拒', async () => {
  const repo = makeRepo('upper');
  try {
    const { wt, sha } = addCopy(repo, '227j');
    await upsertIssue(repo, { id: '227j', status: 'RUNNING', worktree: wt, title: 't' });
    assert.deepEqual(reportShas(`提交 ${sha.toUpperCase()}`), [sha], '大写归一为小写后仍要验');
    const res = await settleIssue(repo, '227j', { ok: true, report: `提交 ${sha.toUpperCase()}` });
    assert.equal(res.ok, true, `大写真值必须放行：${JSON.stringify(res)}`);
    await upsertIssue(repo, { id: '227k', status: 'RUNNING', worktree: wt, title: 't' });
    const ghost = await settleIssue(repo, '227k', { ok: true, report: `提交 ${FAKE.toUpperCase()}` });
    assert.equal(ghost.code, 'REPORT_SHA_UNVERIFIED');
    assert.deepEqual(ghost.unresolved, [FAKE], '大写幽灵归一后点名小写');
  } finally { cleanup(repo); }
});

// #227 审校发现 5：硬门把日期/单号这类纯十进制 7+ 位也当提交号，误伤面太大。
test('⑨ 日期/单号/计数这类纯十进制不当提交号', async () => {
  const repo = makeRepo('decimal');
  try {
    const { wt } = addCopy(repo, '227l');
    await upsertIssue(repo, { id: '227l', status: 'RUNNING', worktree: wt, title: 't' });
    const text = '2026-12-11 完成，单号 #1234567，耗时 1234567 毫秒，日期 20261211。';
    assert.deepEqual(reportShas(text), [], '纯十进制 7+ 位不是提交号形态');
    const res = await settleIssue(repo, '227l', { ok: true, report: text });
    assert.equal(res.ok, true, `日期/单号不许被当成幽灵 sha：${JSON.stringify(res)}`);
  } finally { cleanup(repo); }
});

// #426：写者按施工单在 `.Concerto\tmp` 造复现仓，引它造的 merge sha 是诚实行为，
// 却因为「token 形态像 sha」被整份退回。豁免按**句子**判，不按整篇。
test('⑩ 句子自报「临时仓」的真不存在 sha ⇒ 不拿去本仓校验，进 exempted', async () => {
  const repo = makeRepo('tmp-repro');
  try {
    const { wt } = addCopy(repo, '426a');
    await upsertIssue(repo, { id: '426a', status: 'RUNNING', worktree: wt, title: 't' });
    // 夹具保持真实报告的自然写法：标记词与 token 之间夹着逗号/冒号（#422 原文就是这样，89/104 字符）。
    // 谁为了绿去删这个逗号，用例⑮ 会红。
    const text = '在临时仓复现冲突，造的 merge 提交 a1b2c3d 已丢弃。';
    assert.deepEqual(reportShas(text), [], '临时仓里的 sha 不是本仓提交号');
    assert.deepEqual(exemptedReportShas(text), ['a1b2c3d'], '必须回显豁免清单，不能悄悄走私');
    const res = await settleIssue(repo, '426a', { ok: true, report: text });
    assert.equal(res.ok, true, `临时仓 sha 不许整份退回：${JSON.stringify(res)}`);
    assert.deepEqual(res.exempted, ['a1b2c3d'], '回执要回显豁免了哪几个 token');
  } finally { cleanup(repo); }
});

test('⑪ 按句生效：同一份报告里临时的豁免、裸写的仍要拒', async () => {
  const repo = makeRepo('mixed-hint');
  try {
    const { wt } = addCopy(repo, '426b');
    await upsertIssue(repo, { id: '426b', status: 'RUNNING', worktree: wt, title: 't' });
    const text = '临时仓 a1b2c3d 造的复现提交已丢弃。交付 commit deadbeef1。';
    assert.deepEqual(reportShas(text), ['deadbeef1'], '只许豁免带标记词的那一句，没整篇放水');
    const res = await settleIssue(repo, '426b', { ok: true, report: text });
    assert.equal(res.code, 'REPORT_SHA_UNVERIFIED');
    assert.deepEqual(res.unresolved, ['deadbeef1'], '编造的那个仍然挡住');
    assert.deepEqual(res.exempted, ['a1b2c3d']);
  } finally { cleanup(repo); }
});

test('⑫ 回归：repo@sha 外部豁免与句子豁免并存，两者都进 exempted', async () => {
  const repo = makeRepo('both-exempt');
  try {
    const { wt } = addCopy(repo, '426c');
    await upsertIssue(repo, { id: '426c', status: 'RUNNING', worktree: wt, title: 't' });
    const text = '外部 owner/repo@8a6c4f0 已合；示例 sha 0badc0de 是编的。';
    assert.deepEqual(reportShas(text), [], '两种豁免都要生效');
    assert.deepEqual(exemptedReportShas(text).sort(), ['0badc0de', '8a6c4f0'].sort());
    const res = await settleIssue(repo, '426c', { ok: true, report: text });
    assert.equal(res.ok, true, `两种豁免并存时不许误拒：${JSON.stringify(res)}`);
  } finally { cleanup(repo); }
});

// 反证：清空标记词表后 ⑩ 必须变红 —— 证明通过的是这条豁免，不是它本来就不验。
test('⑬ 反证：清空 PLACEHOLDER_HINTS 后 ⑩ 的文本变红', async () => {
  const text = '在临时仓复现冲突，造的 merge 提交 a1b2c3d 已丢弃。';
  const saved = PLACEHOLDER_HINTS.splice(0, PLACEHOLDER_HINTS.length);
  try {
    assert.deepEqual(reportShas(text), ['a1b2c3d'], '没有标记词表时它必须被拿去本仓校验（=会红）');
    assert.deepEqual(exemptedReportShas(text), []);
  } finally { PLACEHOLDER_HINTS.push(...saved); }
  assert.deepEqual(reportShas(text), [], '恢复词表后重新豁免');
});

// 验收③（#426）：直接吃台账里 #422 那份被拒报告的原文，不抄进夹具 ——
// 上一轮为了让 ⑩ 变绿把夹具里的中文逗号删了，绿了但现场仍退回，这条用例就是钉那个。
test('⑮ 真实报告回归：#422 的被拒报告原文不再把临时仓 sha 判成未解析', (t) => {
  let dir = process.cwd();
  let file = null;
  for (let i = 0; i < 6 && !file; i += 1) {
    const candidate = join(dir, '.Concerto', 'issues', '422.json');
    if (existsSync(candidate)) file = candidate;
    dir = dirname(dir);
  }
  if (!file) return t.skip('台账里没有 .Concerto/issues/422.json（浅仓/CI），跳过');
  const row = JSON.parse(readFileSync(file, 'utf8'));
  const text = (row.review?.history ?? []).map((entry) => String(entry.report ?? '')).join('\n');
  assert.ok(text.includes('临时仓'), '原文必须真的带标记词，否则这条用例是空跑');
  const reported = reportShas(text);
  const exempted = exemptedReportShas(text);
  for (const sha of ['5bb19f879c1c', '3c75e9f7d463']) {
    assert.ok(!reported.includes(sha), `${sha} 是临时仓造的 merge 提交，不许进未解析列表`);
    assert.ok(exempted.includes(sha), `${sha} 必须在豁免清单里回显`);
  }
  return undefined;
});

// #428：#426 把豁免放宽成「外部写法 + 句子自报」两种后，回执只说 repo@sha 就是新的一句谎 ——
// 审计者会去找那个不存在的 `@`。分流只读写法（前面紧挨 `@` 算外部写法），不重造扫描。
test('⑯ 豁免清单按来源分流，回执两种计数分别点名（句子豁免由 #426 判据产出）', async () => {
  // 判据扩宽之前在 `exempted` 里注入，照样能钉住这条分流与文案。
  const text = '外部 owner/repo@8a6c4f0 已合并；另 abc1234 是 .Concerto\\tmp 里的临时值。';
  assert.deepEqual(
    exemptedReportShasByKind(text, ['8a6c4f0', 'abc1234']),
    { repo: ['8a6c4f0'], sentence: ['abc1234'] },
    '含 @ 的算外部仓库写法，其余算句子自报',
  );
  const both = exemptedReportNote(text, ['8a6c4f0', 'abc1234']);
  assert.match(both, /已豁免 2 个提交号/);
  assert.match(both, /1 个外部仓库写法 owner\/repo@sha：8a6c4f0/);
  assert.match(both, /1 个句子自报临时\/复现\/示例：abc1234/);
  assert.doesNotMatch(both, /按 repo@sha 豁免本仓校验/, '两种来源不许被压成一句旧口径');
  // 只有一种来源时另一种不出现，计数仍各自成立。
  assert.match(exemptedReportNote(text, ['abc1234']), /已豁免 1 个提交号（1 个句子自报/);
  assert.equal(exemptedReportNote(text, []), '', '没豁免就不产出这一句');
});

// #428 自查：文案只有一份，四处（结算两处 + `set report=` + 子会话结束日志）都得走它。
// 反证：把任一处改回「按 repo@sha 豁免本仓校验」，本条立刻红。
test('⑰ 四处回执/日志不再自称「按 repo@sha 豁免本仓校验」，都走共用文案', async () => {
  for (const file of ['lib/concerto-dispatch-land.js', 'lib/tools-concerto-set.js', 'lib/index-child-end.js']) {
    const src = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /按 repo@sha 豁免本仓校验/, `${file} 还留着旧口径整句`);
    assert.match(src, /exemptedReportNote/, `${file} 必须用共用文案回显豁免`);
  }
});
