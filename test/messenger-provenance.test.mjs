// #345 跨会话投递改走信箱：正文落 inbox 信封，user 消息只发固定唤醒文本（不含正文、不含回信指令）。
// 判据：投递后信箱里能读到逐字正文，prompt 内容恰为 LETTER_WAKE_TEXT —— 不把正文拼进 user 消息。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { messengerAction } from '../lib/tools-concerto-messenger.js';
import { pendingLetters } from '../lib/concerto-letters.js';
import { LETTER_WAKE_TEXT } from '../lib/letter-mailbox.js';
import { markChild } from '../lib/session-roles.js';
import { upsertProject } from '../lib/concerto-projects.js';

const BODY = '第三轮审校已开始，报告稍后投回。';

function fakeHost(sent) {
  return {
    get: (name) => (name === 'sessionController' ? {
      resolveAgent: async () => ({ agent: null }),
      async prompt(req) { sent.push({ text: req.content[0].text, requestId: req.requestId }); return { mode: 'queue' }; },
    } : null),
  };
}

function root() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-messenger-'));
  return { dir, done: () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 占用清不掉不影响断言 */ } } };
}

test('直投：正文落来信箱（逐字），唤醒文本固定且不含正文，回执带信件 id', async () => {
  const sent = [];
  const r = root();
  try {
    markChild('cs-345-sender', { role: 'worker', label: '345-sender' });
    const out = await messengerAction({
      deps: { ctx: fakeHost(sent), workDir: () => r.dir },
      exec: { agent: { session: { header: { id: 'cs-345-sender' } } } },
      args: { sessionId: 'cs-345-target', text: BODY, from: 'lead', byRole: 'main' },
    });
    assert.deepEqual(sent.map((x) => x.text), [LETTER_WAKE_TEXT], '只发固定唤醒文本，不拼正文');
    assert.equal(LETTER_WAKE_TEXT, '[Concerto] 你有来信。');
    const inbox = pendingLetters(r.dir, { to: 'cs-345-target' });
    assert.equal(inbox.letters.length, 1, JSON.stringify(inbox));
    assert.equal(sent[0].requestId, `letter:${inbox.letters[0].id}`, '唤醒的 requestId 由信件 id 派生（同目标多信不被去重吞）');
    assert.equal(inbox.letters[0].body, BODY, '正文逐字节保真落信箱');
    assert.equal(inbox.letters[0].to, 'cs-345-target');
    assert.equal(inbox.letters[0].from, 'cs-345-sender', 'from 取会话身份，不看 args 自称');
    assert.ok(out.report.includes(`信件 [${inbox.letters[0].id}]`), out.report);
    assert.match(out.report, /已投给会话 cs-345-target/);
  } finally { r.done(); }
});

test('唤醒失败：信仍落信箱，回执说清已落信与失败原因', async () => {
  const sent = [];
  const ctx = {
    get: () => ({
      resolveAgent: async () => ({ agent: null }),
      async prompt() { sent.push(1); throw new Error('gone'); },
    }),
  };
  const r = root();
  try {
    const out = await messengerAction({
      deps: { ctx, workDir: () => r.dir },
      exec: { agent: { id: 'cs-345-unknown' } },
      args: { sessionId: 'cs-345-target', text: BODY },
    });
    assert.equal(sent.length, 1);
    assert.equal(pendingLetters(r.dir, { to: 'cs-345-target' }).letters.length, 1, '唤醒失败不许丢信');
    assert.match(out.report, /信已落信箱/);
    assert.match(out.report, /唤醒会话 cs-345-target 失败/);
  } finally { r.done(); }
});

test('自己投给自己被拒，不落信', async () => {
  const sent = [];
  const r = root();
  try {
    const out = await messengerAction({
      deps: { ctx: fakeHost(sent), workDir: () => r.dir },
      exec: { agent: { id: 'cs-345-self' } },
      args: { sessionId: 'cs-345-self', text: BODY },
    });
    assert.match(out.report, /SELF_TARGET/);
    assert.equal(sent.length, 0);
    assert.equal(pendingLetters(r.dir, { to: 'cs-345-self' }).letters.length, 0);
  } finally { r.done(); }
});

test('同目标连投两封（同正文）：两次唤醒 requestId 不同，未被宿主去重吞掉', async () => {
  const sent = [];
  const r = root();
  try {
    const deps = { ctx: fakeHost(sent), workDir: () => r.dir };
    const exec = { agent: { id: 'cs-345-root' } };
    await messengerAction({ deps, exec, args: { sessionId: 'cs-345-target', text: BODY } });
    await messengerAction({ deps, exec, args: { sessionId: 'cs-345-target', text: BODY } });
    assert.equal(sent.length, 2, '两封信各唤醒一次');
    assert.notEqual(sent[0].requestId, sent[1].requestId, 'requestId 按信件 id 派生，同目标第二封不能撞键');
    const inbox = pendingLetters(r.dir, { to: 'cs-345-target' });
    assert.equal(inbox.letters.length, 2);
    assert.deepEqual(inbox.letters.map((l) => l.body), [BODY, BODY]);
  } finally { r.done(); }
});

test('work=<项目> 分支：正文落目标项目信箱，唤醒固定且 requestId 唯一', async () => {
  const sent = [];
  const r = root();
  const repo = join(r.dir, 'alpha');
  try {
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, '.Concerto'), { recursive: true });
    await upsertProject({ path: repo, name: 'alpha', directorSessionId: 'cs-345-director' });
    const out = await messengerAction({
      deps: { ctx: fakeHost(sent), workDir: () => r.dir },
      exec: { agent: { id: 'cs-345-root' } },
      args: { work: 'alpha', text: BODY },
    });
    assert.deepEqual(sent.map((x) => x.text), [LETTER_WAKE_TEXT], '唤醒仍是固定文本');
    const inbox = pendingLetters(repo, { to: 'cs-345-director' });
    assert.equal(inbox.letters.length, 1, out.report);
    assert.equal(inbox.letters[0].body, BODY, '正文逐字落目标项目 root 信箱');
    assert.equal(inbox.letters[0].to, 'cs-345-director');
    assert.equal(sent[0].requestId, `letter:${inbox.letters[0].id}`, 'requestId 按信件 id 派生');
    assert.match(out.report, /已投给「alpha」/);
  } finally { r.done(); }
});

test('跨工作区直投：信落收件方会话的 cwd（B 仓），不落发送方 A 仓，唤醒照发', async () => {
  const sent = [];
  const r = root();
  const repoA = join(r.dir, 'A');
  const repoB = join(r.dir, 'B');
  try {
    mkdirSync(join(repoA, '.git'), { recursive: true });
    mkdirSync(join(repoB, '.git'), { recursive: true });
    const ctx = {
      get: (name) => (name === 'sessionController' ? {
        resolveAgent: async (sid) => (sid === 'director-B'
          ? { agent: { session: { header: { cwd: repoB } } } }
          : { agent: null }),
        async prompt(req) { sent.push({ sid: req.sessionId, text: req.content[0].text }); },
      } : null),
    };
    const out = await messengerAction({
      deps: { ctx, workDir: () => repoA },
      exec: { agent: { session: { header: { id: 'cs-345-sender', cwd: repoA } } } },
      args: { sessionId: 'director-B', text: BODY },
    });
    assert.equal(sent.length, 1, '唤醒照发');
    assert.equal(pendingLetters(repoB, { to: 'director-B' }).letters.length, 1, out.report);
    assert.equal(pendingLetters(repoB, { to: 'director-B' }).letters[0].body, BODY);
    assert.equal(pendingLetters(repoA, { to: 'director-B' }).letters.length, 0, '不许落发送方 A 仓');
    assert.ok(!/归属未知|可能读不到/.test(out.report), out.report);
  } finally { r.done(); }
});

test('直投查不到目标工作区：退发送方根并在回执里明说落点', async () => {
  const sent = [];
  const r = root();
  const repoA = join(r.dir, 'A');
  try {
    mkdirSync(join(repoA, '.git'), { recursive: true });
    const out = await messengerAction({
      deps: { ctx: fakeHost(sent), workDir: () => repoA },
      exec: { agent: { id: 'cs-345-sender' } },
      args: { sessionId: 'cs-345-target', text: BODY },
    });
    assert.equal(pendingLetters(repoA, { to: 'cs-345-target' }).letters.length, 1, out.report);
    assert.match(out.report, /落在发送方工作区/);
    assert.match(out.report, /可能读不到/);
  } finally { r.done(); }
});

test('发给 issue:<id> 不存在的单：NO_CHILD，不投不落信', async () => {
  const sent = [];
  const r = root();
  try {
    const out = await messengerAction({
      deps: { ctx: fakeHost(sent), workDir: () => r.dir },
      exec: { agent: { id: 'cs-345-root' } },
      args: { sessionId: 'issue:no-such-345', text: BODY },
    });
    assert.match(out.report, /NO_CHILD/);
    assert.equal(sent.length, 0);
  } finally { r.done(); }
});
