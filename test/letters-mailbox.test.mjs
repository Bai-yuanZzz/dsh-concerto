/**
 * #281 信件层改一信一文件：信封规范 / 文件名形态 / 原子落地 / 坏文件 / 老 jsonl 兼容 /
 * groupByTo 分流 / 归档 move + archive.md 幂等 / 按 to 分组唤醒 / resolveRecipient 可替换钩子。
 * 临时目录夹具，不碰生产信件。
 */
import './helpers/coordinate-home.mjs'; // 必须第一行：#147 把 marks.json 落盘目录挪到临时目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import {
  LETTER_SCHEMA, archiveDir, archiveLetters, archivePath, compactAt, groupByTo,
  inboxDir, isEnvelope, letterFileName, lettersPath, lettersRoot, movedPath, normalizeBody,
  scanMailbox, writeLetter,
} from '../lib/letter-mailbox.js';
import { createPoller } from '../lib/watcher-poll.js';

const PARENT = { id: 'sid-director' };
const text = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
const names = (dir) => (existsSync(dir) ? readdirSync(dir) : []);
const jsonNames = (dir) => names(dir).filter((n) => n.endsWith('.json'));
const at = (i) => new Date(Date.parse('2026-01-01T00:00:00.000Z') + i * 1000).toISOString();

function fixture({ extraEnv = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cs-letters-mailbox-'));
  const cwd = join(root, '.Concerto', 'worktrees', 'issue-281');
  mkdirSync(cwd, { recursive: true }); // 建 B 的同时给 A 立起 .Concerto，lettersRoot(A) 才不上溯
  mkdirSync(join(root, '.Concerto', 'letters'), { recursive: true });
  return { root, cwd, extraEnv };
}

function withFixture(opts, fn) {
  const f = fixture(opts);
  try { return fn(f); } finally { rmSync(f.root, { recursive: true, force: true }); }
}


// #329：lettersRoot 上溯边界 —— .git 截断、盘根 .Concerto 不吞临时子树。
test('lettersRoot：仓外祖先有 .Concerto 时，有 .git 的仓根/临时子树不越过边界', () => {
  const outer = mkdtempSync(join(tmpdir(), 'cs-letters-root-git-'));
  try {
    mkdirSync(join(outer, '.Concerto'), { recursive: true });
    const repo = join(outer, 'repo');
    const sub = join(repo, 'tmp', 'work');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(sub, { recursive: true });
    assert.equal(resolve(lettersRoot(sub)), resolve(repo), '无 .git 的临时子树停在仓根，不越过到仓外 .Concerto');
    assert.equal(resolve(lettersRoot(repo)), resolve(repo));
    // .git 文件（worktree 形态）同样截断上溯
    rmSync(join(repo, '.git'), { recursive: true, force: true });
    writeFileSync(join(repo, '.git'), 'gitdir: ../main/.git/worktrees/x\n');
    assert.equal(resolve(lettersRoot(sub)), resolve(repo), '.git 文件也是边界');
    // 副本路径仍按 .Concerto/worktrees/<id> 正则归一到主仓根
    const wtPath = join(outer, '.Concerto', 'worktrees', 'issue-9', 'src');
    mkdirSync(wtPath, { recursive: true });
    assert.equal(resolve(lettersRoot(wtPath)), resolve(outer));
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test('lettersRoot：裸盘根的 .Concerto 不吞 os.tmpdir() 下路径', () => {
  const root = tmpdir();
  const got = resolve(lettersRoot(root));
  assert.notEqual(got, resolve(parse(root).root), 'os.tmpdir() 不得被归一成盘根');
  assert.equal(got, resolve(root), '无 .git/.Concerto 边界时返回原路径');
  const driveRoot = parse(root).root;
  assert.equal(resolve(lettersRoot(driveRoot)), resolve(driveRoot), '传盘根自身仍返回它');
});

/** 造一个只跑 tick 的轮询器：不起真定时器、不派单、不碰生产台账。 */
function pollerFixture(root, extraEnv = {}) {
  writeFileSync(join(root, '.Concerto', 'watch.json'), JSON.stringify({ enabled: true, intervalMs: 10000 }), 'utf8');
  const calls = [];
  const env = { ctx: { get: () => undefined }, promptText: async (sid, t) => { calls.push({ sid, text: t }); return { ok: true }; }, ...extraEnv };
  const poll = createPoller({ env, ensureConcerto: async () => {}, runGithubSync: async () => ({}) });
  return { calls, poll };
}

async function tickOf(poll, root) {
  let tick;
  const original = globalThis.setInterval;
  globalThis.setInterval = (fn) => { tick = fn; return { unref() {} }; };
  try { await poll.ensureWatcher(root, PARENT); } finally { globalThis.setInterval = original; }
  assert.equal(typeof tick, 'function', '轮询器应装上 tick');
  return () => tick();
}

test('信封规范：schema/id/at/from/to/body/state 齐全，from 不接受空白，body 按码点截断', () => withFixture({}, ({ root }) => {
  const sent = writeLetter(root, { from: 'u1', to: 'sid-a', body: '正文', project: 'p1', at: at(0) });
  assert.equal(sent.ok, true);
  assert.equal(sent.schema, LETTER_SCHEMA);
  for (const key of ['id', 'at', 'from', 'to', 'body', 'state', 'project']) assert.ok(key in sent, `缺字段 ${key}`);
  assert.equal(sent.state, 'open');
  assert.equal(sent.body, '正文');
  assert.equal(writeLetter(root, { from: '  ', body: 'x' }).ok, true);
  assert.equal(scanMailbox(root).letters.find((r) => r.body === 'x').from, 'unknown');
  const long = writeLetter(root, { from: 'u1', body: '很'.repeat(5000) });
  assert.equal(Array.from(long.body).length, 4000);
  assert.ok(long.body.endsWith('…(truncated)'));
  assert.equal(normalizeBody('  a  '), 'a');
  assert.equal(isEnvelope({ ...sent, schema: 'other' }), false);
  assert.equal(isEnvelope(null), false);
}));

test('文件名形态 <safe-from>__<at-UTC紧凑>.json；撞名加 -1；同目录 tmp 排他落地不留痕', () => withFixture({}, ({ root }) => {
  assert.equal(compactAt('2026-12-13T07:37:09.123Z'), '20261213T073709Z');
  assert.equal(letterFileName('worker/甲', '2026-12-13T07:37:09.123Z'), 'worker-__20261213T073709Z.json');
  const a = writeLetter(root, { from: 'u1', body: '第一封', at: '2026-12-13T07:37:09.123Z' });
  const b = writeLetter(root, { from: 'u1', body: '第二封', at: '2026-12-13T07:37:09.999Z' });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  const files = names(inboxDir(root));
  assert.deepEqual(files.sort(), ['u1__20261213T073709Z-1.json', 'u1__20261213T073709Z.json']);
  assert.ok(files.every((n) => !n.endsWith('.tmp')), 'tmp 不许留在信箱目录');
  for (const name of files) {
    const row = JSON.parse(readFileSync(join(inboxDir(root), name), 'utf8'));
    assert.equal(isEnvelope(row), true, `${name} 必须是完整信封，不能是半截文件`);
  }
}));

test('同秒同 from 连写两封：已有文件绝不被覆盖（renameSync 会静默丢一封）', () => withFixture({}, ({ root }) => {
  const AT = '2026-12-13T07:37:09.123Z';
  const a = writeLetter(root, { from: 'u1', body: '甲', at: AT });
  const b = writeLetter(root, { from: 'u1', body: '乙', at: AT });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  const files = jsonNames(inboxDir(root)).sort();
  assert.deepEqual(files, ['u1__20261213T073709Z-1.json', 'u1__20261213T073709Z.json']);
  const rows = files.map((name) => JSON.parse(text(join(inboxDir(root), name))));
  assert.deepEqual(new Set(rows.map((r) => r.id)), new Set([a.id, b.id]), '两个 id 都落盘');
  assert.deepEqual(new Set(rows.map((r) => r.body)), new Set(['甲', '乙']), '两个正文都落盘');
  assert.equal(JSON.parse(text(join(inboxDir(root), 'u1__20261213T073709Z.json'))).id, a.id, '先落的那封仍是原件');
}));

/** 起一个真子进程写同一封信：只有跨进程才能撞上「同时看见目标为空」的窗口。 */
function runWriter(root, at, body) {
  const url = new URL('../lib/letter-mailbox.js', import.meta.url).href;
  const script = `import { writeLetter } from ${JSON.stringify(url)};\n`
    + `const out = writeLetter(${JSON.stringify(root)}, { from: 'u1', body: ${JSON.stringify(body)}, at: ${JSON.stringify(at)} });\n`
    + 'if (!out.ok) { console.error(out.code); process.exit(1); }\n'
    + 'console.log(out.id);\n';
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', (error) => resolve({ code: -1, out, err: String(error?.code ?? error) }));
    child.on('close', (code) => resolve({ code, out: out.trim(), err }));
  });
}

test('两个进程同秒同 from 直投：两封都落盘（排他占名，不靠预检）', async (t) => {
  const { root } = fixture();
  try {
    const AT = '2026-12-13T07:37:09.123Z';
    const [a, b] = await Promise.all([runWriter(root, AT, '甲'), runWriter(root, AT, '乙')]);
    if (a.code === -1) { t.skip(`本机起不了子进程（${a.err}），跨进程覆盖由上面同秒连写用例承担`); return; }
    assert.equal(a.code, 0, `写者 A 失败：${a.err}`);
    assert.equal(b.code, 0, `写者 B 失败：${b.err}`);
    assert.notEqual(a.out, b.out, '两个进程必须拿到不同 id');
    const files = jsonNames(inboxDir(root));
    assert.equal(files.length, 2, `两封都要落盘：${files}`);
    const bodies = files.map((name) => JSON.parse(text(join(inboxDir(root), name))).body).sort();
    assert.deepEqual(bodies, ['乙', '甲'].sort(), '两封正文都在');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('坏文件跳过并计 bad，绝不删文件；老 letters.jsonl 只读兼容不重写不删除', () => withFixture({}, ({ root }) => {
  const a = writeLetter(root, { from: 'u1', body: '新信', at: at(1) });
  mkdirSync(inboxDir(root), { recursive: true });
  writeFileSync(join(inboxDir(root), 'broken.json'), '{not json}\n', 'utf8');
  writeFileSync(join(inboxDir(root), 'incomplete.json'), JSON.stringify({ schema: LETTER_SCHEMA }), 'utf8');
  const legacy = { id: 'legacy-1', at: at(0), from: 'old', to: 'director', body: '老信', state: 'open' };
  appendFileSync(lettersPath(root), `${JSON.stringify(legacy)}\n`, 'utf8');
  const before = text(lettersPath(root));
  const snap = scanMailbox(root);
  assert.equal(snap.bad, 2, '坏 json 与缺字段各计一次');
  assert.equal(snap.letters.length, 2);
  assert.ok(snap.letters.some((r) => r.id === legacy.id && r.body === '老信'));
  assert.ok(snap.letters.some((r) => r.id === a.id));
  assert.ok(existsSync(join(inboxDir(root), 'broken.json')) && existsSync(join(inboxDir(root), 'incomplete.json')), '坏文件不许被删');
  assert.equal(text(lettersPath(root)), before, '老 jsonl 一个字节都不动');
}));

test('groupByTo 按 to 分组，不把别人的信混进同组', () => withFixture({}, ({ root }) => {
  writeLetter(root, { from: 'u1', to: 'sid-a', body: 'A1', at: at(0) });
  writeLetter(root, { from: 'u1', to: 'sid-a', body: 'A2', at: at(1) });
  writeLetter(root, { from: 'u2', to: 'sid-b', body: 'B', at: at(2) });
  const groups = groupByTo(scanMailbox(root).letters);
  assert.deepEqual([...groups.keys()].sort(), ['sid-a', 'sid-b']);
  assert.deepEqual(groups.get('sid-a').map((r) => r.body), ['A2', 'A1']);
  assert.deepEqual(groups.get('sid-b').map((r) => r.body), ['B']);
}));

test('归档 = inbox/ 文件 move 进 archive/ + archive.md 幂等追加；.moved.jsonl 不再写', () => withFixture({}, ({ root }) => {
  const a = writeLetter(root, { from: 'u1', body: '完整'.repeat(100), at: at(0) });
  const b = writeLetter(root, { from: 'u2', body: '第二封', at: at(1) });
  const before = text(lettersPath(root));
  const first = archiveLetters(root, [a, b], { by: 'sid-a' });
  assert.equal(first.ok, true, first.reason ?? '');
  assert.equal(first.archived, 2);
  assert.equal(jsonNames(inboxDir(root)).length, 0, 'inbox 里两封都搬走');
  assert.equal(jsonNames(archiveDir(root)).length, 2, 'archive 里两份规范信封');
  const arch = text(archivePath(root));
  assert.ok(arch.includes(a.body) && arch.includes(b.body), '完整 body 不截断');
  assert.ok(arch.includes(`archivedBy: sid-a`));
  assert.ok(arch.indexOf(`## ${a.id}`) < arch.indexOf(`## ${b.id}`), '按时间顺序往后垒');
  assert.equal(text(movedPath(root)), '', '不再写 .moved.jsonl');
  assert.equal(text(lettersPath(root)), before, '老 jsonl 不动');
  assert.equal(archiveLetters(root, [a, b], { by: 'sid-a' }).archived, 0, '重复归档幂等');
  assert.equal((text(archivePath(root)).match(/## /g) ?? []).length, 2, '不重复 append 摘录');
  assert.equal(scanMailbox(root).letters.length, 0);
  assert.equal(scanMailbox(root, { includeArchived: true }).letters.length, 2, 'all 回看含已归档');
}));

test('老信归档：补一份 archive/ 规范信封作已读现场，不动 jsonl', () => withFixture({}, ({ root }) => {
  const legacy = { id: 'legacy-1', at: at(0), from: 'old', to: 'director', body: '老信', state: 'open' };
  appendFileSync(lettersPath(root), `${JSON.stringify(legacy)}\n`, 'utf8');
  const before = text(lettersPath(root));
  assert.equal(archiveLetters(root, [legacy], { by: 'sid-a' }).archived, 1);
  assert.equal(scanMailbox(root).letters.length, 0);
  assert.ok(jsonNames(archiveDir(root)).some((n) => JSON.parse(text(join(archiveDir(root), n))).id === legacy.id));
  assert.equal(text(lettersPath(root)), before);
  assert.equal(scanMailbox(root, { includeArchived: true }).letters.length, 1, '回看不重复（归档信封取代 jsonl 行）');
}));

test('唤醒按 to 分组：固定文案只报「来信」，sid 不是 parent；director 退回 parent', async () => {
  const f = fixture();
  try {
    const a = writeLetter(f.root, { from: 'u1', to: 'sid-a', body: 'A 的正文', at: at(0) });
    const b = writeLetter(f.root, { from: 'u2', to: 'sid-b', body: 'B 的正文', at: at(1) });
    const c = writeLetter(f.root, { from: 'u3', body: '主管的正文', at: at(2) });
    const { calls, poll } = pollerFixture(f.root);
    const tick = await tickOf(poll, f.root);
    await tick();
    assert.equal(calls.length, 3, '三个收件人各投一次');
    assert.deepEqual(new Set(calls.map((c) => c.sid)), new Set(['sid-a', 'sid-b', 'sid-director']));
    assert.ok(!calls.every((c) => c.sid === PARENT.id), '至少一组投给非 parent 会话');
    const bySid = new Map(calls.map((c) => [c.sid, c.text]));
    assert.equal(bySid.get('sid-a'), '[Concerto] 你有来信。', '改回「信箱有 N 封未读」+ 明细必红');
    assert.ok(!bySid.get('sid-a').includes(a.id) && !bySid.get('sid-a').includes('A 的正文'), '不带逐封明细');
    assert.ok(!bySid.get('sid-a').includes('B 的正文') && !bySid.get('sid-a').includes('主管的正文'), '别组正文不许外泄');
    assert.equal(bySid.get('sid-b'), '[Concerto] 你有来信。');
    assert.ok(!bySid.get('sid-b').includes(b.id) && !bySid.get('sid-b').includes('A 的正文'));
    assert.equal(bySid.get('sid-director'), '[Concerto] 你有来信。', 'to=director 恒等钩子退回 parent 会话');
    assert.ok(!bySid.get('sid-director').includes(c.id));
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('换掉 resolveRecipient 后投递目标跟着变（#282 接 projects.json 的钩子位）', async () => {
  const f = fixture();
  try {
    const resolveRecipient = (to) => (to === 'sid-a' ? 'sid-remapped' : undefined);
    writeLetter(f.root, { from: 'u1', to: 'sid-a', body: 'A', at: at(0) });
    writeLetter(f.root, { from: 'u3', body: '主管的', at: at(1) });
    const { calls, poll } = pollerFixture(f.root, { resolveRecipient });
    const tick = await tickOf(poll, f.root);
    await tick();
    assert.equal(calls.length, 2);
    assert.ok(calls.every((c) => c.text === '[Concerto] 你有来信。'));
    assert.deepEqual(new Set(calls.map((c) => c.sid)), new Set(['sid-remapped', 'sid-director']), '解析不出时退回 parent');
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
