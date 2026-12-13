/**
 * #276 信件方案 B / #281 一信一文件：inbox 读即归档。
 * 判据是 pending 集合（`inbox/*.json` + 老 `letters.jsonl` 未归档行），不是 replyLetter 派生的 replied。
 * 归档 = 信文件从 `inbox/` move 进 `archive/` + `archive.md` 幂等追加；`.moved.jsonl` 不再写。
 * 临时目录夹具，不碰生产信件。
 */
import './helpers/coordinate-home.mjs'; // 必须第一行：#147 把 marks.json 落盘目录挪到临时目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildLetterTool } from '../lib/tools-letter.js';
import { installPreset } from '../lib/preset.js';
import { archiveDir, inboxDir, letterFileName } from '../lib/letter-mailbox.js';
import { archivePath, lettersPath, lettersRoot, movedPath, pendingLetters, replyLetter, sendLetter } from '../lib/studio-letters.js';

const SECTION = 'code-studio: letters pending';
const SESSION = 'session-abc';

function fixture() {
  // 两个真实目录：root 在临时目录 A（主仓，信箱在这），cwd 在 A 的 .coordinate/worktrees 副本 B。
  // 把 cwd 与 root 设成同一目录时，「读侧按 cwd / 写侧按 root」的根不一致缺陷全绿（#278）。
  const root = mkdtempSync(join(tmpdir(), 'cs-letters-archive-'));
  const cwd = join(root, '.coordinate', 'worktrees', 'issue-278');
  mkdirSync(cwd, { recursive: true }); // 建 B 的同时给 A 立起 .coordinate，lettersRoot(A) 才不上溯
  mkdirSync(join(root, '.coordinate', 'letters'), { recursive: true });
  const tool = buildLetterTool({ workDir: () => cwd });
  const exec = { agent: { session: { header: { id: SESSION } } } };
  return {
    root,
    cwd,
    inbox: (args = {}) => tool.execute({ action: 'inbox', ...args }, exec).then((v) => v.report),
    inboxNoSession: (args = {}) => tool.execute({ action: 'inbox', ...args }, {}).then((v) => v.report),
  };
}

const text = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
const names = (dir) => (existsSync(dir) ? readdirSync(dir) : []);
const jsonNames = (dir) => names(dir).filter((n) => n.endsWith('.json'));
const archivedIds = (root) => jsonNames(archiveDir(root))
  .map((n) => JSON.parse(text(join(archiveDir(root), n))).id);
const headingCount = (root, id) => text(archivePath(root)).split(/\r?\n/)
  .filter((l) => l.trim() === `## ${id}`).length;

function lettersSection() {
  const sections = new Map();
  const prompt = {
    section: (spec) => { sections.set(spec.name, spec); return () => {}; },
    getSectionOrder: () => 3100,
  };
  installPreset({ ctx: { get: (key) => (key === 'systemPrompt' ? prompt : undefined) } });
  return sections.get(SECTION);
}

const textOf = (section, cwd) => section.text({ scope: { session: { header: { cwd } } } });
const at = (i) => new Date(Date.parse('2026-01-01T00:00:00.000Z') + i * 1000).toISOString();

test('inbox 返回 2 封 → 两封全进 archive/ 与 archive.md（完整 body）；再读 0 封且不重复追加', async () => {
  const { root, inbox } = fixture();
  try {
    const long = '正文'.repeat(100); // 回执只留 120 字，归档必须是完整正文
    const a = sendLetter(root, { from: 'u1', body: long, at: at(0) });
    const b = sendLetter(root, { from: 'u2', body: '第二封', at: at(1) });
    assert.equal(jsonNames(inboxDir(root)).length, 2, '一信一文件');

    const report = await inbox();
    assert.match(report, /收件箱 2 封/);
    assert.match(report, /本次归档 2 封/);
    assert.ok(report.includes(b.id) && report.includes(a.id), '回执仍按新的在前列出 id');
    assert.ok(report.indexOf(b.id) < report.indexOf(a.id), '新的在前');

    const arch = text(archivePath(root));
    assert.ok(arch.includes(a.body) && arch.includes(b.body), '完整 body 不截断');
    assert.ok(arch.includes('archivedAt:') && arch.includes(`archivedBy: ${SESSION}`), '归档时间与会话 id');
    assert.ok(arch.includes(`## ${a.id}`) && arch.includes(`## ${b.id}`), '每条带 id');
    assert.ok(arch.indexOf(`## ${a.id}`) < arch.indexOf(`## ${b.id}`), '按时间顺序往后垒');
    assert.deepEqual(new Set(archivedIds(root)), new Set([a.id, b.id]));
    assert.equal(jsonNames(archiveDir(root)).length, 2, 'archive/ 恰好两份信封');
    assert.equal(jsonNames(inboxDir(root)).length, 0, 'inbox/ 已搬空');
    assert.equal(text(movedPath(root)), '', '不再写 .moved.jsonl');
    assert.equal(text(lettersPath(root)), '', '老 letters.jsonl 一个字节都不写');

    const second = await inbox();
    assert.match(second, /收件箱 0 封/);
    assert.match(second, /本次归档 0 封/);
    assert.equal(text(archivePath(root)), arch, '归档文件不重复追加');
    assert.equal(jsonNames(archiveDir(root)).length, 2, '不重复搬文件');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('to 不匹配的信不被归档（越权归档别人的信必红）', async () => {
  const { root, inbox } = fixture();
  try {
    const other = sendLetter(root, { from: 'u1', to: 'someone-else', body: '别人的信', at: at(0) });
    const mine = sendLetter(root, { from: 'u1', body: '主管的信', at: at(1) });
    const report = await inbox();
    assert.match(report, /收件箱 1 封/);
    assert.match(report, /本次归档 1 封/);
    assert.deepEqual(archivedIds(root), [mine.id]);
    assert.equal(jsonNames(inboxDir(root)).length, 1, '别人的信仍在 inbox/');
    const arch = text(archivePath(root));
    assert.ok(arch.includes('主管的信') && !arch.includes('别人的信'), '只归档 to 匹配的信');
    assert.equal(pendingLetters(root, {}).letters.length, 0, '别人的信不在 director 的 pending 集合里');

    const theirs = await inbox({ to: 'someone-else' });
    assert.match(theirs, /收件箱 1 封/);
    assert.deepEqual(new Set(archivedIds(root)), new Set([mine.id, other.id]));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('limit 约束归档集合：只归档真正返回的那几封', async () => {
  const { root, inbox } = fixture();
  try {
    const sent = [0, 1, 2].map((i) => sendLetter(root, { from: 'u1', body: `第${i}封`, at: at(i) }));
    const report = await inbox({ limit: 2 });
    assert.match(report, /收件箱 2 封/);
    assert.match(report, /本次归档 2 封/);
    assert.deepEqual(new Set(archivedIds(root)), new Set([sent[2].id, sent[1].id]));
    assert.equal(pendingLetters(root, {}).letters.length, 1, '没返回的那封仍算未读');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('since / all 是只读回看：调用后 inbox/ 不搬走、archive.md 不变', async () => {
  const { root, inbox } = fixture();
  try {
    sendLetter(root, { from: 'u1', body: '第一封', at: at(0) });
    sendLetter(root, { from: 'u1', body: '第二封', at: at(1) });
    const before = { files: jsonNames(inboxDir(root)), arch: text(archivePath(root)) };
    assert.equal(before.files.length, 2);
    assert.equal(before.arch, '');

    assert.match(await inbox({ since: at(0) }), /收件箱 2 封/);
    assert.match(await inbox({ all: true }), /收件箱 2 封/);
    assert.deepEqual(jsonNames(inboxDir(root)), before.files, 'since 不搬信文件');
    assert.equal(text(archivePath(root)), before.arch, 'all 不写 archive.md');
    assert.match(await inbox({ all: true }), /本次归档 0 封/);

    assert.match(await inbox(), /本次归档 2 封/);
    assert.equal(archivedIds(root).length, 2);
    assert.match(await inbox({ all: true }), /收件箱 2 封/, 'all 回看全部历史（含已归档）');
    assert.equal(archivedIds(root).length, 2, '回看不追加归档');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('注入段用 pending 集合：归档后空串，归档前 N 是真计数（>20 封不被截到 20）', async () => {
  const { root, inbox } = fixture();
  try {
    for (let i = 0; i < 23; i += 1) sendLetter(root, { from: 'u1', body: `第${i}封`, at: at(i) });
    const section = lettersSection();
    assert.match(textOf(section, root), /信箱：23 封未读/);
    assert.match(await inbox(), /收件箱 20 封/); // 默认 limit 20
    assert.match(textOf(section, root), /信箱：3 封未读/);
    await inbox();
    assert.equal(textOf(section, root), '', '归档完注入段为空');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(' replied 只是展示，不再参与注入/归档判据', async () => {
  const { root, inbox } = fixture();
  try {
    const first = sendLetter(root, { from: 'u1', body: '要回的', at: at(0) });
    const second = sendLetter(root, { from: 'u1', body: '还在的', at: at(1) });
    const reply = replyLetter(root, { id: first.id, by: 'director', body: '收到' });
    assert.equal(reply.ok, true);
    assert.equal(pendingLetters(root, {}).letters.find((r) => r.id === first.id)?.state, 'replied');
    assert.match(textOf(lettersSection(), root), /信箱：2 封未读/, '回过不等于读过；注入段按 to=director 分流');
    assert.match(await inbox(), /收件箱 2 封/);
    assert.deepEqual(new Set(archivedIds(root)), new Set([first.id, second.id]));
    assert.match(await inbox({ to: 'u1' }), /收件箱 1 封/, '回信投给 u1，不在 director 信箱');
    assert.equal(textOf(lettersSection(), root), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pendingLetters 是纯读：不建归档、不搬信文件；归档才把信文件搬走', async () => {
  const { root, inbox } = fixture();
  try {
    sendLetter(root, { from: 'u1', body: '唯一一封', at: at(0) });
    const before = jsonNames(inboxDir(root));
    assert.equal(pendingLetters(root, {}).letters.length, 1);
    assert.equal(text(archivePath(root)), '', '纯读不建归档');
    assert.equal(text(movedPath(root)), '', '纯读不建台账');
    assert.deepEqual(jsonNames(inboxDir(root)), before, '纯读不动信文件');
    await inbox();
    assert.equal(jsonNames(inboxDir(root)).length, 0, '归档把信文件搬走');
    const added = sendLetter(root, { from: 'u1', body: '新来的', at: at(1) });
    assert.equal(pendingLetters(root, {}).letters.length, 1);
    assert.equal(pendingLetters(root, {}).letters[0].id, added.id);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('老数据兼容：手工老 letters.jsonl 仍可见；裸 id 台账也认', async () => {
  const { root, inbox } = fixture();
  try {
    const a = { id: 'legacy-a', at: at(0), from: 'old', to: 'director', body: '老信', state: 'open' };
    appendFileSync(lettersPath(root), `${JSON.stringify(a)}\n`, 'utf8');
    const b = sendLetter(root, { from: 'u1', body: '新信', at: at(1) });
    assert.equal(text(movedPath(root)), '', '夹具没有 .moved.jsonl');
    assert.equal(pendingLetters(root, {}).letters.length, 2);
    assert.match(textOf(lettersSection(), root), /信箱：2 封未读/);
    const before = text(lettersPath(root));

    // 手工老台账：裸 id 一行。pendingLetters 要认，archiveLetters 不能重复归档。
    writeFileSync(movedPath(root), `${a.id}\n`, 'utf8');
    assert.equal(pendingLetters(root, {}).letters.length, 1);
    assert.match(await inbox(), /收件箱 1 封/);
    assert.deepEqual(archivedIds(root), [b.id], '只归档新信，老台账那封算已读');
    assert.ok(text(movedPath(root)).includes(`${a.id}\n`), '老台账不重写');
    assert.equal(text(lettersPath(root)), before, '老 jsonl 一个字节不动');
    assert.equal(pendingLetters(root, {}).letters.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('拿不到归档会话 id 时写 unknown（测试夹具没有会话头）', async () => {
  const { root, inboxNoSession } = fixture();
  try {
    sendLetter(root, { from: 'u1', body: '没会话头', at: at(0) });
    assert.match(await inboxNoSession(), /本次归档 1 封/);
    assert.ok(text(archivePath(root)).includes('archivedBy: unknown'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('归档失败回执只带一个「归档失败：」前缀（reason 自带前缀，tools-letter 不再叠一层）', async () => {
  const { root, inbox } = fixture();
  try {
    sendLetter(root, { from: 'u1', body: '归档不了', at: at(0) });
    mkdirSync(archivePath(root), { recursive: true }); // 真 EISDIR：append archive.md 就失败，不走测试替身
    const report = await inbox();
    assert.equal((report.match(/归档失败：/g) ?? []).length, 1, '回执里「归档失败：」只出现一次');
    assert.match(report, /归档失败：EISDIR/);
    assert.equal(pendingLetters(root, {}).letters.length, 1, '失败不静默丢信');
    assert.equal(jsonNames(inboxDir(root)).length, 1, '信文件仍在 inbox/');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('归档重试幂等：archive.md 写成功、搬文件失败后，再读不重复写 ## 摘录', async () => {
  const { root, inbox } = fixture();
  try {
    const sent = sendLetter(root, { from: 'u1', body: '要归档的', at: at(0) });
    // 真 IO 故障：把 archive/ 里目标文件名的 1000 个候选全占住，uniqueArchiveFile 抛「归档同名文件过多」。
    const dir = archiveDir(root);
    mkdirSync(dir, { recursive: true });
    const base = letterFileName(sent.from, sent.at).slice(0, -5);
    for (let n = 0; n < 1000; n += 1) writeFileSync(join(dir, `${base}${n ? `-${n}` : ''}.json`), '', 'utf8');
    const first = await inbox();
    assert.equal((first.match(/归档失败：/g) ?? []).length, 1);
    assert.equal(headingCount(root, sent.id), 1, '第一次已把摘录落进 archive.md');
    assert.equal(pendingLetters(root, {}).letters.length, 1, '文件没搬走，信仍 pending');
    assert.equal(jsonNames(inboxDir(root)).length, 1, '信文件仍在 inbox/');
    for (const name of jsonNames(dir)) rmSync(join(dir, name), { force: true }); // 故障排除，重试要能搬文件
    assert.match(await inbox(), /本次归档 1 封/);
    assert.equal(headingCount(root, sent.id), 1, '重试不重复写摘录');
    assert.deepEqual(archivedIds(root), [sent.id], '重试把信封搬进 archive/');
    assert.equal(pendingLetters(root, {}).letters.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('夹具根分离：cwd 在副本、root 在主仓，两侧 pending 与归档落点相同；replied 不参与注入判据', async () => {
  const { root, cwd, inbox } = fixture();
  try {
    assert.notEqual(root, cwd);
    assert.equal(resolve(lettersRoot(cwd)), resolve(lettersRoot(root)), '写侧按 root、读侧按 cwd 都归一到同一个信件根');
    const first = sendLetter(root, { from: 'u1', body: '要回的', at: at(0) });
    sendLetter(root, { from: 'u2', body: '还在的', at: at(1) });
    assert.equal(replyLetter(root, { id: first.id, by: 'director', body: '收到' }).ok, true);
    assert.deepEqual(
      pendingLetters(cwd, { to: 'director' }).letters.map((r) => r.id),
      pendingLetters(root, { to: 'director' }).letters.map((r) => r.id),
      '在 B 里读 pending 得到的集合与 A 一致',
    );
    assert.equal(pendingLetters(cwd, {}).letters.find((r) => r.id === first.id)?.state, 'replied');
    assert.match(textOf(lettersSection(), cwd), /信箱：2 封未读/, 'replied 不是注入段判据：回过仍算未读');
    assert.match(await inbox(), /本次归档 2 封/);
    assert.ok(text(archivePath(root)).includes(`## ${first.id}`), '归档落到主仓信箱');
    assert.equal(textOf(lettersSection(), cwd), '', '归档后副本侧注入段也空');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
