import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPoller } from '../lib/watcher-poll.js';
import {
  ATTENTION_WAKE_TEXT, ATTENTION_WINDOW_MS, attentionEventsPath, attentionSectionText, pendingAttention, raiseAttention,
} from '../lib/concerto-attention.js';
import { makePresetHarness } from './helpers/preset-harness.mjs';
import { runCommand } from '../lib/runner.js';
import { upsertIssue } from '../lib/concerto-store.js';
import { settleIssue } from '../lib/concerto-dispatch-land.js';
import { recordReview, stampReviewStart } from '../lib/concerto-review-record.js';
import { buildMergeTool } from '../lib/tools-merge.js';

// #436 注意力通道：不起真定时器，用 createPoller 的依赖注入把 tick 抓出来手动跑。
const PARENT = { id: 'sid-436' };

function fixture({ throws = false, fail = false, hosted = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cs-attention-'));
  mkdirSync(join(root, '.Concerto'), { recursive: true });
  writeFileSync(join(root, '.Concerto', 'watch.json'), JSON.stringify({ enabled: true, intervalMs: 10000 }), 'utf8');
  const calls = [];
  const state = { fail };
  const env = {
    ctx: { get: () => undefined }, // runScan 早返回，不碰生产台账
    ...(hosted ? {
      promptText: async (sid, text) => {
        calls.push({ sid, text });
        if (throws) throw new Error('投递失败');
        return state.fail ? { ok: false, error: 'gone' } : { ok: true };
      },
    } : {}),
  };
  const poll = createPoller({ env, ensureConcerto: async () => {}, runGithubSync: async () => ({}) });
  let tick;
  return {
    root,
    calls,
    poll,
    state,
    entry: () => poll.WATCHERS.values().next().value,
    async start() {
      const original = globalThis.setInterval;
      globalThis.setInterval = (fn) => { tick = fn; return { unref() {} }; };
      try { await poll.ensureWatcher(root, PARENT); } finally { globalThis.setInterval = original; }
      assert.equal(typeof tick, 'function', '轮询器应装上 tick');
      return () => tick();
    },
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
}

async function withFixture(opts, fn) {
  const f = fixture(opts);
  try { await fn(f); } finally { f.cleanup(); }
}

const raise = (root, kind, subject, reason, extra = {}) => {
  const res = raiseAttention({ kind, subject, reason, ...extra }, root);
  assert.equal(res.ok, true, `raise 失败：${res.reason ?? ''}`);
  return res;
};

test('① 同一 subject 10 分钟内 raise 两次只喊一次', async () => {
  await withFixture({}, async (f) => {
    raise(f.root, 'issue-failed', '#7', '子会话非正常结束');
    raise(f.root, 'issue-failed', '#7', '子会话非正常结束');   // 窗口内同一状态 → 同 id
    assert.equal(pendingAttention(f.root).length, 1, '窗口内同一状态必须收敛成一条');
    const tick = await f.start();
    await tick();
    assert.equal(f.calls.length, 1, '同一状态在窗口内被喊了两次');
    assert.equal(f.calls[0].sid, PARENT.id);
    assert.equal(f.calls[0].text, ATTENTION_WAKE_TEXT, '唤醒文本是固定短口令');
    assert.ok(!f.calls[0].text.includes('#7') && !f.calls[0].text.includes('issue-failed'), '不带 kind/subject 明细');
    // 喊过之后再 raise 同一个状态：已经被 ack 掉，不许喊第二次。
    raise(f.root, 'issue-failed', '#7', '子会话非正常结束');
    await tick();
    assert.equal(f.calls.length, 1, '喊过且状态没变，不许喊第二次');
    assert.equal(pendingAttention(f.root).length, 0, '喊出去之后从 pending 退出');
  });
});

test('② high 立即喊；low 攒摘要且每 10 分钟最多一次', async () => {
  await withFixture({}, async (f) => {
    const tick = await f.start();
    // 先来一条 low：第一次 tick 就攒成一条摘要喊出去。
    raise(f.root, 'merge-queue-nonempty', 'merge-queue', '待合并区 2 单：#3 #4');
    await tick();
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].text, ATTENTION_WAKE_TEXT, '唤醒文本是固定短口令');
    assert.equal(f.entry().attentionLowAt > 0, true, 'low 摘要记了节流时间');

    // 窗口内又来一条 low：pending 非空，但不许再喊。
    raise(f.root, 'gate-unverified', 'merge-queue', '判据闸判不了');
    await tick();
    assert.equal(f.calls.length, 1, 'low 摘要在 10 分钟内被喊了两次');
    assert.equal(pendingAttention(f.root).length, 1, '没喊出去的留在 pending');

    // 窗口一过：补喊。
    f.entry().attentionLowAt = Date.now() - ATTENTION_WINDOW_MS - 1;
    await tick();
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1].text, ATTENTION_WAKE_TEXT);

    // high 不等窗口：立刻喊。
    raise(f.root, 'review-failed', '#9', '审校未通过');
    await tick();
    assert.equal(f.calls.length, 3);
    assert.equal(f.calls[2].text, ATTENTION_WAKE_TEXT);
  });
});

test('③ 投递抛错 / 没有宿主投递能力 → 事件仍 pending 且能读出', async () => {
  await withFixture({ throws: true }, async (f) => {
    raise(f.root, 'issue-failed', '#11', '子会话非正常结束');
    const tick = await f.start();
    await tick();
    assert.equal(f.calls.length, 1, '尝试过投递');
    const pending = pendingAttention(f.root);
    assert.equal(pending.length, 1, '投递失败不该把事件标成已送达');
    assert.equal(pending[0].subject, '#11');
    assert.equal(f.entry().attentionBackoffUntil > 0, true, '失败后按退避，不做重试风暴');

    // 没有 promptText（无宿主会话控制能力）：一个字也发不出去，事件照样留在 pending。
    f.cleanup();
    await withFixture({ hosted: false }, async (g) => {
      raise(g.root, 'merge-queue-nonempty', 'merge-queue', '待合并区 1 单：#5');
      const tick2 = await g.start();
      await tick2();
      assert.equal(g.calls.length, 0);
      assert.equal(pendingAttention(g.root).length, 1, '无投递能力时事件必须留着给注入层');
    });
  });
});

test('④ 一次 tick 里 10 条 low 合并成 1 条唤醒', async () => {
  await withFixture({}, async (f) => {
    for (let i = 0; i < 10; i += 1) raise(f.root, 'gate-unverified', `#${20 + i}`, `判据闸判不了 ${i}`);
    assert.equal(pendingAttention(f.root).length, 10);
    const tick = await f.start();
    await tick();
    assert.equal(f.calls.length, 1, '10 条 low 应该合成 1 次唤醒');
    assert.equal(f.calls[0].text, ATTENTION_WAKE_TEXT, '唤醒文本是固定短口令，不列 10 条明细');
    assert.ok(!f.calls[0].text.includes('gate-unverified'), '唤醒文本不带 kind 明细');
    assert.equal(pendingAttention(f.root).length, 0);
  });
});

test('⑤ 注入兜底：有 pending 时注入段出现，没 pending 时不出现', async () => {
  const harness = makePresetHarness();
  const root = mkdtempSync(join(tmpdir(), 'cs-attention-inject-'));
  mkdirSync(join(root, '.Concerto'), { recursive: true });
  try {
    assert.equal(attentionSectionText(root), '', '空目录不产段');
    assert.equal(await harness.injectText({ id: 'sid-inject-a', cwd: root }), '', '没 pending 时整段不注入');

    raise(root, 'issue-failed', '#42', '子会话非正常结束');
    const text = await harness.injectText({ id: 'sid-inject-b', cwd: root });
    assert.match(text, /注意力：1 条事件没喊出去/, '注入段必须报条数');
    assert.match(text, /issue-failed #42/, '注入段必须能指出是哪一单');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 三个抛点各一条「真跑那条路径 → events.jsonl 真多一行」的证据。
// 反证：把对应 raiseAttention 注释掉，这几条必红（id 也对不上任何东西）。
// ---------------------------------------------------------------------------

/** 读 events.jsonl 原文（不经 pendingAttention 过滤）：断言「文件里真多了一行」。 */
function eventsOf(root) {
  const file = attentionEventsPath(root);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** 一个真 git 仓库（recordReview 要有副本 HEAD 才能绑结论）。 */
async function gitRepo(tag) {
  const dir = mkdtempSync(join(tmpdir(), `cs-attention-${tag}-`));
  const git = (args) => {
    assert(Array.isArray(args), 'git 只接 argv 数组');
    return runCommand(['git', '-C', dir, ...args], { cwd: dir, timeoutMs: 60000 });
  };
  // gate: safe dir 是本函数 mkdtempSync 现建的临时目录
  const init = await runCommand(['git', 'init', '-q', '-b', 'main', dir], { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  await git(['add', '-A']);
  const commit = await git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']);
  assert.equal(commit.code, 0, `base commit 失败：${commit.stderr}`);
  return dir;
}

test('⑥ settleIssue 落 FAILED → events.jsonl 真多一行 issue-failed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-attention-settle-'));
  try {
    await upsertIssue(dir, { id: '436f', status: 'RUNNING', title: '跑挂' });
    const before = eventsOf(dir).length;
    await settleIssue(dir, '436f', { ok: false, error: '测试没跑过' });
    const rows = eventsOf(dir);
    assert.equal(rows.length, before + 1, '结算成 FAILED 必须追加一行注意力事件');
    assert.equal(rows.at(-1).kind, 'issue-failed');
    assert.equal(rows.at(-1).subject, '#436f');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('⑦ recordReview 判 FAIL → events.jsonl 真多一行 review-failed', async () => {
  const dir = await gitRepo('review');
  try {
    await upsertIssue(dir, { id: '436r', status: 'REVIEW', title: '审校', worktree: dir });
    const stamped = await stampReviewStart(dir, '436r');
    assert.equal(stamped.ok, true, JSON.stringify(stamped));
    const before = eventsOf(dir).length;
    const rec = await recordReview(dir, '436r', { verdict: 'FAIL', by: 'rv-436', byRole: 'reviewer', note: '没过' });
    assert.equal(rec.ok, true, JSON.stringify(rec));
    const rows = eventsOf(dir);
    assert.equal(rows.length, before + 1, '审校判负必须追加一行注意力事件');
    assert.equal(rows.at(-1).kind, 'review-failed');
    assert.equal(rows.at(-1).subject, '#436r');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('⑧ code_merge action=pending 且清单非空 → events.jsonl 真多一行 merge-queue-nonempty', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-attention-merge-'));
  try {
    mkdirSync(join(dir, '.Concerto'), { recursive: true });
    await upsertIssue(dir, { id: '436m', status: 'REVIEW', title: '待合', worktree: join(dir, 'wt') });
    const before = eventsOf(dir).length;
    const tool = buildMergeTool({ workDir: () => dir, runCommand });
    const res = await tool.execute({ action: 'pending' }, { agent: null });
    assert.match(String(res.report), /待合并区/);
    const rows = eventsOf(dir);
    assert.equal(rows.length, before + 1, '待合并区非空必须追加一行注意力事件');
    assert.equal(rows.at(-1).kind, 'merge-queue-nonempty');
    assert.equal(rows.at(-1).subject, 'merge-queue');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('⑨ id 由截断后的 reason 派生：第 200 字之后不同的两条 reason 只喊一次', () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-attention-clip-'));
  try {
    mkdirSync(join(root, '.Concerto'), { recursive: true });
    const head = 'a'.repeat(200); // clip 的分界就在这里
    const a = raise(root, 'issue-failed', '#436c', `${head}TAIL-ONE`);
    const b = raise(root, 'issue-failed', '#436c', `${head}TAIL-TWO`);
    assert.equal(a.reason, b.reason, '截断后落盘文本相同');
    assert.equal(a.id, b.id, 'id 必须同源：否则同一段文本被当成两条事件喊两次');
    assert.equal(b.dup, true);
    assert.equal(eventsOf(root).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
