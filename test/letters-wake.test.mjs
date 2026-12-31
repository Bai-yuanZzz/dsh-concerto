import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPoller } from '../lib/watcher-poll.js';
import { resolveRecipient } from '../lib/concerto-projects.js';
import { archiveLetters, pendingLetters, readLetters, replyLetter, sendLetter } from '../lib/concerto-letters.js';
import { scanMailbox } from '../lib/letter-mailbox.js';
import { buildLetterTool } from '../lib/tools-letter.js';

// 信件方案 C 的轮询唤醒：不起真定时器，用 createPoller 的依赖注入把 tick 抓出来手动跑。
const PARENT = { id: 'sid-277' };
const WAKE = '[Concerto] 你有来信。'; // #285 固定文案 + #286 方括号来源前缀：不含封数、逐封明细与回应要求

function fixture({ throws = false, fail = false, projects = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cs-letters-wake-'));
  mkdirSync(join(root, '.Concerto'), { recursive: true });
  writeFileSync(join(root, '.Concerto', 'watch.json'), JSON.stringify({ enabled: true, intervalMs: 10000 }), 'utf8');
  // #282：projects.json 清单只落在夹具自己的临时目录，opts 经 createPoller 的 env 传给真钩子。
  const projectsFile = join(root, 'projects.json');
  if (projects !== null) writeFileSync(projectsFile, JSON.stringify({ version: 1, projects }), 'utf8');
  const calls = [];
  const state = { fail };
  const env = {
    ctx: { get: () => undefined }, // runScan 早返回，不派单、不碰生产台账
    promptText: async (sid, text) => {
      calls.push({ sid, text });
      if (throws) throw new Error('投递失败');
      return state.fail ? { ok: false, error: 'gone' } : { ok: true };
    },
    ...(projects !== null ? { resolveRecipient, resolveRecipientOpts: { file: projectsFile, workspaces: [] } } : {}),
  };
  const poll = createPoller({ env, ensureConcerto: async () => {}, runGithubSync: async () => ({}) });
  let tick;
  return {
    root,
    calls,
    poll,
    state,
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

test('① pending 非空：promptText 恰好一次，固定文案只报「来信」', async () => {
  await withFixture({}, async (f) => {
    const sent = letter(f.root, { from: 'bob', body: '第一行摘要\n第二行细节' });
    const tick = await f.start();
    await tick();
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].sid, 'sid-277');
    assert.equal(f.calls[0].text, WAKE, '改回「信箱有 N 封未读」+ 明细必红');
    const text = f.calls[0].text;
    assert.ok(!text.includes(sent.id) && !text.includes('bob') && !text.includes('第一行摘要'), '不带逐封明细');
    assert.doesNotMatch(text, /[0-9]|封|未读/, '不含量词/封数');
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
    assert.equal(text, WAKE, '固定一句，改回「信箱有 N 封未读」必红');
    assert.ok(text.startsWith('[Concerto] '), '来源前缀不能被后续改动悄悄丢掉');
    assert.doesNotMatch(text, /请回信|请处理|请确认|请查看|回复|回信|code_letter|VERDICT/);
    // 反向证明：把实现改回「带要求回信措辞」时必有红。
    assert.ok(!text.includes('code_letter reply') && !text.includes('code_letter send'));
  });
});

test('④ #285 同一未读周期连续 N 轮 tick 只投一次（不是靠冷却窗口）', async () => {
  await withFixture({}, async (f) => {
    letter(f.root);
    const tick = await f.start();
    await tick();
    await tick();
    await tick();
    assert.equal(f.calls.length, 1, '「有未读」boolean 轮询会把同一批信每轮投一次');
    assert.equal(f.calls[0].text, WAKE);
    const entry = f.poll.WATCHERS.values().next().value;
    assert.equal(entry.letterBackoffUntil, 0, '去重不是靠 letterBackoffUntil 拉长冷却');
    assert.ok(entry.letterWakeSent.has('director'), '成功的组才记进已提醒集合');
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
    // #469：解析不出 sid 现在回 { ok:false, error }（不再是 null 静默跳过），tick 按失败退避；
    // 冷却过后（等价于清零）仍照常投。
    const entry = f.poll.WATCHERS.values().next().value;
    entry.letterBackoffUntil = 0;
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
    // #469：抛错出口回 { ok:false, error }（落 deliver-failures.jsonl），tick 按失败退避；
    // 清零冷却等价于退避到点，下一轮照常重试。
    const entry = f.poll.WATCHERS.values().next().value;
    assert.equal(f.calls.length, 1);
    entry.letterBackoffUntil = 0;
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

test('多封信只报固定一句：不带数量与逐封明细，一组仍只投一条', async () => {
  await withFixture({}, async (f) => {
    const a = letter(f.root, { from: 'alice', body: 'A 的摘要' });
    const b = letter(f.root, { from: 'bob', body: 'B 的摘要' });
    const tick = await f.start();
    await tick();
    assert.equal(f.calls.length, 1, '两封也只投一条消息');
    const text = f.calls[0].text;
    assert.equal(text, WAKE, '改回「信箱有 2 封未读」+ 每封一行必红');
    assert.equal(text.split('\n').length, 1, '固定一句，没有逐封行');
    assert.ok(!text.includes(a.id) && !text.includes(b.id) && !text.includes('alice') && !text.includes('A 的摘要'));
  });
});

// #281 审校阻断项：按 `to=<会话 id>` 投的信，收件人必须自己读得到 —— 否则信永不归档，
// tick 每轮重复唤醒同一组直到会话结束。判据是「读侧缺省 = 调用者自己的会话 id」。
test('⑦ 收件人唤醒后不带 to 读 inbox：读到寄给自己的信、归档、下一轮不再唤醒', async () => {
  await withFixture({}, async (f) => {
    const sent = sendLetter(f.root, { from: 'alice', to: 'sid-a', body: '寄给会话 sid-a 的信' });
    assert.equal(sent.ok, true, sent.reason ?? '');
    const tick = await f.start();
    await tick();
    assert.equal(f.calls.length, 1);

    const tool = buildLetterTool({ workDir: () => f.root });
    const exec = { agent: { session: { header: { id: 'sid-a' } } } };
    const { report } = await tool.execute({ action: 'inbox' }, exec);
    assert.match(report, /收件箱 1 封/, report);
    assert.match(report, /本次归档 1 封/, report);
    assert.equal(pendingLetters(f.root, { to: 'sid-a' }).letters.length, 0, '读过即归档，不再 pending');

    await tick();
    assert.equal(f.calls.length, 1, '归档后这一组不该再被唤醒');
  });
});

test('⑧ 读侧缺省按会话身份给键：子会话读不到 director 的信，主 Agent 两把键都认', async () => {
  await withFixture({}, async (f) => {
    sendLetter(f.root, { from: 'alice', to: 'sid-a', body: '给子会话的' });
    sendLetter(f.root, { from: 'bob', body: '给主管的' });
    const tool = buildLetterTool({ workDir: () => f.root });

    const worker = await tool.execute(
      { action: 'inbox' },
      { agent: { session: { header: { id: 'sid-a', parentSession: 'sid-root' } } } },
    );
    assert.match(worker.report, /收件箱 1 封/, '子会话只读自己的信');
    assert.ok(worker.report.includes('给子会话的') && !worker.report.includes('给主管的'));
    assert.equal(pendingLetters(f.root, { to: 'director' }).letters.length, 1, '主管的信没被子会话归档');

    const main = await tool.execute({ action: 'inbox' }, { agent: { session: { header: { id: 'sid-root' } } } });
    assert.match(main.report, /收件箱 1 封/, '主 Agent 另含缺省收件键 director');
    assert.ok(main.report.includes('给主管的'));
    assert.equal(scanMailbox(f.root).letters.length, 0, '两封都归档');
  });
});

// --- #282：地址稳定化 + 投递失败退避 ---------------------------------------

test('⑨ #282 resolveRecipient 命中：to=director 投给 projects.json 登记的 sid', async () => {
  const registered = 'sid-director-registered';
  await withFixture({ projects: [{ name: '本项目', path: process.cwd(), directorSessionId: registered }] }, async (f) => {
    letter(f.root);
    const tick = await f.start();
    await tick();
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].sid, registered, '应投给登记值，不是恒等钩子吐回的 director');
    assert.notEqual(f.calls[0].sid, PARENT.id, '不等于 parent 的 sid');
  });
});

test('⑩ #282 未登记项目回落 parent；其它 to 原样当会话 id', async () => {
  await withFixture({ projects: [] }, async (f) => {
    letter(f.root);
    sendLetter(f.root, { from: 'alice', to: 'sid-a', body: '给 A 的' });
    const tick = await f.start();
    await tick();
    assert.equal(f.calls.length, 2);
    const sids = new Set(f.calls.map((c) => c.sid));
    assert.ok(sids.has(PARENT.id), '拿不到登记值（\u2018\u2019）时退回 sessionIdOf(parent)');
    assert.ok(sids.has('sid-a'), 'director 之外的 to 原样当会话 id');
  });
});

test('⑪ #282 wakeOnLetters 返回按 to 分组的结果（含 ok / error）', async () => {
  await withFixture({ fail: true }, async (f) => {
    letter(f.root);
    sendLetter(f.root, { from: 'alice', to: 'sid-a', body: '给 A 的' });
    const results = await f.poll.wakeOnLetters(PARENT, scanMailbox(f.root).letters);
    assert.ok(results instanceof Map, '按 to 分组');
    assert.deepEqual([...results.keys()].sort(), ['director', 'sid-a']);
    assert.equal(results.get('director').ok, false);
    assert.equal(results.get('director').error, 'gone');
  });
});

test('⑫ #282 投递失败：信留 inbox，冷却内不重投，冷却过后可再投', async () => {
  await withFixture({ fail: true }, async (f) => {
    letter(f.root);
    const tick = await f.start();
    await tick();
    assert.equal(f.calls.length, 1);
    assert.equal(pendingLetters(f.root, { to: 'director' }).letters.length, 1, '失败不归档、不删信');
    const entry = f.poll.WATCHERS.values().next().value;
    assert.ok(entry.letterBackoffUntil > Date.now(), '失败后应设退避（与 ghBackoffUntil 同形状）');

    await tick();
    assert.equal(f.calls.length, 1, '冷却内不应重复投递');
    assert.equal(pendingLetters(f.root, { to: 'director' }).letters.length, 1);

    // 冷却到达等价于 Date.now() >= letterBackoffUntil；直接清零避免改全局时钟。
    entry.letterBackoffUntil = 0;
    await tick();
    assert.equal(f.calls.length, 2, '冷却过后应再试一次');
    assert.equal(f.calls[1].text, WAKE, '补投仍是 #285 固定文案');
    assert.equal(pendingLetters(f.root, { to: 'director' }).letters.length, 1, '补投失败仍留信');
  });
});

// --- #285：唤醒去重（未读周期的开始） ---------------------------------------

test('⑬ #285 短期来两封：同一未读周期只占一次唤醒', async () => {
  await withFixture({}, async (f) => {
    letter(f.root, { body: '第一封' });
    const tick = await f.start();
    await tick();
    assert.equal(f.calls.length, 1);
    letter(f.root, { from: 'bob', body: '第二封' });
    await tick();
    await tick();
    assert.equal(f.calls.length, 1, '第二封落在同一未读周期，不另占一次唤醒');
    assert.ok(f.calls.every((c) => c.text === WAKE));
  });
});

test('⑭ #285 读侧归档清空 pending 后复位：新信再唤醒一次', async () => {
  await withFixture({}, async (f) => {
    letter(f.root);
    const tick = await f.start();
    await tick();
    assert.equal(f.calls.length, 1);
    const entry = f.poll.WATCHERS.values().next().value;
    assert.ok(entry.letterWakeSent.has('director'));
    // 读侧归档：根会话头（无 parentSession）含缺省收件键 director，读到的就是这组 pending。
    const tool = buildLetterTool({ workDir: () => f.root });
    const exec = { agent: { session: { header: { id: 'sid-root' } } } };
    const { report } = await tool.execute({ action: 'inbox' }, exec);
    assert.match(report, /本次归档 1 封/, report);
    assert.equal(pendingLetters(f.root, { to: 'director' }).letters.length, 0);
    await tick();
    assert.equal(f.calls.length, 1, 'pending 空时复位，但不该凭空再投');
    assert.equal(entry.letterWakeSent.size, 0, 'pending 空 → 从已提醒集合删掉');
    letter(f.root, { from: 'carol', body: '新信' });
    await tick();
    assert.equal(f.calls.length, 2, '复位后新信才再唤醒一次');
    assert.equal(f.calls[1].text, WAKE);
  });
});

test('⑮ #285 投递失败不计入已提醒：冷却后补投成功才算本周期已唤醒', async () => {
  await withFixture({ fail: true }, async (f) => {
    letter(f.root);
    const tick = await f.start();
    await tick();
    assert.equal(f.calls.length, 1);
    const entry = f.poll.WATCHERS.values().next().value;
    assert.equal(entry.letterWakeSent.size, 0, '失败的组不许记进已提醒集合');
    assert.ok(entry.letterBackoffUntil > Date.now());
    entry.letterBackoffUntil = 0;
    f.state.fail = false;
    await tick();
    assert.equal(f.calls.length, 2, '冷却后应补投');
    assert.equal(entry.letterWakeSent.size, 1, '只有成功的组才算已提醒');
    await tick();
    assert.equal(f.calls.length, 2, '补投成功后同一未读周期不再唤醒');
  });
});
