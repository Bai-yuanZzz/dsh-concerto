import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPoller } from '../lib/watcher-poll.js';
import { archiveLetters, pendingLetters, readLetters, replyLetter, sendLetter } from '../lib/studio-letters.js';

// 信件方案 C 的轮询唤醒：不起真定时器，用 createPoller 的依赖注入把 tick 抓出来手动跑。
const PARENT = { id: 'sid-277' };

function fixture({ throws = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cs-letters-wake-'));
  mkdirSync(join(root, '.coordinate'), { recursive: true });
  writeFileSync(join(root, '.coordinate', 'watch.json'), JSON.stringify({ enabled: true, intervalMs: 10000 }), 'utf8');
  const calls = [];
  const env = {
    ctx: { get: () => undefined }, // runScan 早返回，不派单、不碰生产台账
    promptText: async (sid, text) => {
      calls.push({ sid, text });
      if (throws) throw new Error('投递失败');
      return { ok: true };
    },
  };
  const poll = createPoller({ env, ensureStudio: async () => {}, runGithubSync: async () => ({}) });
  let tick;
  return {
    root,
    calls,
    poll,
    async start() {
      const original = globalThis.setInterval;
      globalThis.setInterval = (fn) => { tick = fn; return { unref() {} }; };
      try { await poll.ensureWatcher(root, PARENT); } finally { globalThis.setInterval = original; }
      assert.equal(typeof tick, 'function', '轮询器应装上 tick');
      return () => tick();
    },
    parentOf(value) { for (const entry of poll.WATCHERS.values()) entry.parent = value; },
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
}

async function withFixture(opts, fn) {
  const f = fixture(opts);
  try { await fn(f); } finally { f.cleanup(); }
}

function letter(root, { from = 'alice', body = '轮询节拍已核对' } = {}) {
  const sent = sendLetter(root, { from, body });
  assert.equal(sent.ok, true, `发信失败：${sent.reason ?? ''}`);
  return sent;
}

test('① pending 非空：promptText 恰好一次，文本含 id/from/一行摘要', async () => {
  await withFixture({}, async (f) => {
    const sent = letter(f.root, { from: 'bob', body: '第一行摘要\n第二行细节' });
    const tick = await f.start();
    await tick();
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].sid, 'sid-277');
    assert.ok(f.calls[0].text.includes(sent.id), '文本应含信件 id');
    assert.ok(f.calls[0].text.includes('bob'), '文本应含发信人');
    assert.ok(f.calls[0].text.includes('第一行摘要 第二行细节'), '摘要应压平成一行');
    assert.match(f.calls[0].text, /信箱有 1 封未读/);
  });
});

test('② pending 空：0 次投递', async () => {
  await withFixture({}, async (f) => {
    const tick = await f.start();
    await tick();
    assert.equal(f.calls.length, 0);
  });
});

test('③ 反向断言：文本只报事实，不含要求回应字样或信件指令', async () => {
  await withFixture({}, async (f) => {
    letter(f.root);
    const tick = await f.start();
    await tick();
    assert.equal(f.calls.length, 1);
    const text = f.calls[0].text;
    assert.doesNotMatch(text, /请回信|请处理|请确认|请查看|回复|回信|code_letter|VERDICT/);
    // 反向证明：把实现改回「带要求回信措辞」时必有红。
    assert.ok(!text.includes('code_letter reply') && !text.includes('code_letter send'));
  });
});

test('④ 连续两轮 tick 各投一次：间隔本身就是节流，没有额外冷却窗口', async () => {
  await withFixture({}, async (f) => {
    const sent = letter(f.root);
    const tick = await f.start();
    await tick();
    await tick();
    assert.equal(f.calls.length, 2, '按数量去重/另设冷却会把第二轮吞掉');
    assert.ok(f.calls.every((c) => c.text.includes(sent.id)));
    assert.equal(f.poll.WATCHERS.size, 1);
  });
});

test('⑤ sid 拿不到：静默跳过且下一轮照判', async () => {
  await withFixture({}, async (f) => {
    letter(f.root);
    const tick = await f.start();
    f.parentOf({});
    await tick();
    assert.equal(f.calls.length, 0, 'sid 缺失不应投递');
    f.parentOf(PARENT);
    await tick();
    assert.equal(f.calls.length, 1, 'sid 恢复后下一轮应照常投');
  });
});

test('⑤ promptText 抛错：不打断轮询，下一轮仍尝试投递', async () => {
  await withFixture({ throws: true }, async (f) => {
    letter(f.root);
    const tick = await f.start();
    await tick();
    await tick();
    assert.equal(f.calls.length, 2, '抛错若冲出 try/catch，entry.busy 会卡住第二轮');
  });
});

test('⑥ state:replied 但已归档的信不触发唤醒', async () => {
  await withFixture({}, async (f) => {
    const sent = letter(f.root);
    const replied = replyLetter(f.root, { id: sent.id, by: 'director', body: '已阅' });
    assert.equal(replied.ok, true, `回信失败：${replied.reason ?? ''}`);
    // 回信本身也是一封 to:alice 的未读信；#281 起轮询按 to 分组唤醒，得连它一起归档才能测「已归档不唤醒」。
    const archived = archiveLetters(f.root, [sent, replied], { by: 'director' });
    assert.equal(archived.ok, true, `归档失败：${archived.reason ?? ''}`);
    assert.equal(archived.archived, 2);
    const derived = readLetters(f.root, { to: 'director' }).letters.find((it) => it.id === sent.id);
    assert.equal(derived?.state, 'replied', '夹具应先造出派生 replied');
    assert.equal(pendingLetters(f.root, { to: 'director' }).letters.length, 0, '归档后 pending 应为空');
    const tick = await f.start();
    await tick();
    assert.equal(f.calls.length, 0);
  });
});

test('多封信：每封一行，N 只用于显示、不做判据', async () => {
  await withFixture({}, async (f) => {
    const a = letter(f.root, { from: 'alice', body: 'A 的摘要' });
    const b = letter(f.root, { from: 'bob', body: 'B 的摘要' });
    const tick = await f.start();
    await tick();
    assert.equal(f.calls.length, 1, 'N 不参与判据：两封也只投一条消息');
    const text = f.calls[0].text;
    assert.match(text, /信箱有 2 封未读/);
    const lines = text.split('\n');
    assert.equal(lines.length, 3);
    assert.ok(lines[1].startsWith(`- ${a.id} alice：`) || lines[1].startsWith(`- ${b.id} bob：`));
    assert.ok(text.includes(`${a.id} alice：A 的摘要`));
    assert.ok(text.includes(`${b.id} bob：B 的摘要`));
  });
});
