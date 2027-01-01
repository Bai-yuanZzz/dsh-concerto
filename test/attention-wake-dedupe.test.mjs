// #492 注意力唤醒固定口令 + 投递前队列去重。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPoller } from '../lib/watcher-poll.js';
import {
  ATTENTION_WAKE_TEXT, attentionEventsPath, attentionWakeText, pendingAttention, raiseAttention,
} from '../lib/concerto-attention.js';

const PARENT_A = { id: 'sid-a' };
const PARENT_B = { id: 'sid-b' };

function makeRoot(tag) {
  const root = mkdtempSync(join(tmpdir(), `cs-attn-492-${tag}-`));
  mkdirSync(join(root, '.Concerto'), { recursive: true });
  writeFileSync(join(root, '.Concerto', 'watch.json'), JSON.stringify({ enabled: true, intervalMs: 10000 }), 'utf8');
  return root;
}

function readJsonl(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    .flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
}

async function arm(root, env, parents) {
  const poll = createPoller({ env, ensureConcerto: async () => {}, runGithubSync: async () => ({}) });
  const ticks = [];
  const original = globalThis.setInterval;
  globalThis.setInterval = (fn) => { ticks.push(fn); return { unref() {} }; };
  try {
    for (const parent of parents) await poll.ensureWatcher(root, parent);
  } finally {
    globalThis.setInterval = original;
  }
  return { poll, ticks };
}

test('① 固定口令：attentionWakeText 不含 severity/kind/subject/reason 明细', () => {
  const row = { severity: 'high', kind: 'issue-failed', subject: '#7', reason: '子会话挂了' };
  const text = attentionWakeText([row]);
  assert.equal(text, ATTENTION_WAKE_TEXT, '固定口令');
  assert.equal(text, '[Concerto] 注意力唤醒');
  for (const detail of ['high', 'issue-failed', '#7', '子会话挂了', 'reason', 'severity']) {
    assert.ok(!text.includes(detail), `固定口令不该带 ${detail}`);
  }
});

test('② 队列里已有同口令 queued 项 → 不投递、事件留 pending', async () => {
  const root = makeRoot('dup');
  try {
    const ev = raiseAttention({ kind: 'issue-failed', subject: '#7', reason: '挂了' }, root);
    const calls = [];
    let queue = [{ id: 'q1', placement: 'queued', content: [{ type: 'text', text: ATTENTION_WAKE_TEXT }] }];
    const env = {
      ctx: { get: () => undefined },
      promptText: async (sid, text) => { calls.push({ sid, text }); return { ok: true }; },
      sessionQueue: async () => queue,
    };
    const { ticks } = await arm(root, env, [PARENT_A]);
    const tick = ticks[0];
    await tick();
    assert.equal(calls.length, 0, '队列里有同口令，不再调 promptText');
    assert.equal(pendingAttention(root).length, 1, '事件仍 pending（未 markDelivered）');
    const row = readJsonl(attentionEventsPath(root)).find((it) => it.id === ev.id);
    assert.ok(row && row.deliveredAt === null, 'deliveredAt 仍为空');

    queue = [{ id: 'q2', placement: 'queued', content: [{ type: 'text', text: '别的话，不是同口令' }] }];
    await tick();
    assert.equal(calls.length, 1, '队列里只有不同文本时照常投递');
    assert.equal(calls[0].text, ATTENTION_WAKE_TEXT);
    assert.equal(pendingAttention(root).length, 0, '投递成功后出 pending');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('③ 两个 watcher entry 的 tick 并发 → 同一批 pending 只投一次', async () => {
  const root = makeRoot('concurrent');
  try {
    const ev = raiseAttention({ kind: 'issue-failed', subject: '#8', reason: '挂了' }, root);
    const calls = [];
    const queue = [];
    const env = {
      ctx: { get: () => undefined },
      resolveRecipient: async () => 'sid-director',
      sessionQueue: async () => [...queue],
      promptText: async (sid, text) => {
        calls.push({ sid, text });
        await new Promise((resolve) => setTimeout(resolve, 10));
        queue.push({ id: `q${calls.length}`, placement: 'queued', content: [{ type: 'text', text }] });
        return { ok: true };
      },
    };
    const { ticks } = await arm(root, env, [PARENT_A, PARENT_B]);
    assert.equal(ticks.length, 2, '两个 entry 各装一个 tick');
    await Promise.all(ticks.map((tick) => tick()));
    assert.equal(calls.length, 1, '并发 tick 只投一次');
    assert.equal(calls[0].sid, 'sid-director');
    assert.equal(calls[0].text, ATTENTION_WAKE_TEXT);
    assert.equal(pendingAttention(root).length, 0, '投递成功后事件出 pending');
    assert.ok(readJsonl(attentionEventsPath(root)).find((it) => it.id === ev.id)?.deliveredAt, 'deliveredAt 回填');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('④ 没有队列钩子 / queue 为 null / 读队列抛错 → 保持旧行为照常投', async () => {
  const cases = [
    ['无钩子', {}],
    ['queue=null', { sessionQueue: async () => null }],
    ['钩子抛错', { sessionQueue: async () => { throw new Error('state失败'); } }],
  ];
  for (const [index, [label, extra]] of cases.entries()) {
    const root = makeRoot(`old-${index}`);
    try {
      raiseAttention({ kind: 'issue-failed', subject: '#9', reason: '挂了' }, root);
      const calls = [];
      const env = {
        ctx: { get: () => undefined },
        promptText: async (sid, text) => { calls.push({ sid, text }); return { ok: true }; },
        ...extra,
      };
      const { ticks } = await arm(root, env, [PARENT_A]);
      await ticks[0]();
      assert.equal(calls.length, 1, `${label}：照常投递一次`);
      assert.equal(calls[0].text, ATTENTION_WAKE_TEXT);
      assert.equal(pendingAttention(root).length, 0, `${label}：投递成功后出 pending`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});
