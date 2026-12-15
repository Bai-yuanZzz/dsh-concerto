/**
 * #175 整改回归：
 *  A. `markChild` 落盘失败（`registration:'incomplete'`）时，认领 / 绑定 / set 三处回执必须把这件事
 *     **独立字段**透出（`registration:'incomplete'`），不许只拼一句自由文本，也不许把本身成功的会话报成失败。
 *  B. 墓碑（已结算会话）走写闸必须 fail-closed 拒写，并回结构化码 `MARK_SETTLED`。
 *  D. 孤儿判据的文案只指真实存在的出口（手工改气泡文件 + 重启），不许再指 `unmark` / 对账脚本。
 *
 * 失败注入一律是**真的**：把 marks.json 的原子临时文件写打掉，`markChild` 自己走到「进程内有、整表没写」
 * 的分支 —— 不打桩 `markChild` 的返回值，否则测的是测试自己编的回执。
 */
import './helpers/coordinate-home.mjs'; // 必须第一行：#147 把 marks.json 落盘目录挪到本进程独占的临时目录
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const COORDINATE_DIR = process.env.DSH_COORDINATE_DIR;
const MARKS_FILE = join(COORDINATE_DIR, 'marks.json');

const { adoptConcertoChild } = await import('../lib/concerto-child-adopt.js');
const { bindExisting } = await import('../lib/concerto-dispatch-bind.js');
const { clearMarks, markChild, appendSettledTombstone, markOf } = await import('../lib/session-roles.js');
const { upsertIssue } = await import('../lib/concerto-store.js');
const { createTools } = await import('../lib/tools.js');
const { createToolGate } = await import('../lib/concerto-tool-gate.js');

/** 只打掉 marks.json 的原子临时文件（fs-lock 的 `.tmp` + rename），其它写盘照常。 */
function failMarksWrites() {
  const real = fs.writeFileSync;
  let attempts = 0;
  fs.writeFileSync = (p, ...rest) => {
    if (String(p).startsWith(`${MARKS_FILE}.`) && String(p).endsWith('.tmp')) {
      attempts += 1;
      const error = new Error('ENOSPC: no space left on device, write');
      error.code = 'ENOSPC';
      throw error;
    }
    return real(p, ...rest);
  };
  return { restore: () => { fs.writeFileSync = real; }, attempts: () => attempts };
}

/** 只打掉 rename 之后**那一次**读回（提交点已过）：模拟 Win32 EPERM 下的「已写但没校验」。 */
function failMarksReadbackOnce() {
  const realRead = fs.readFileSync;
  const realRename = fs.renameSync;
  let armed = false;
  fs.renameSync = (from, to, ...rest) => {
    const done = realRename(from, to, ...rest);
    if (String(to) === MARKS_FILE) armed = true;
    return done;
  };
  fs.readFileSync = (p, ...rest) => {
    if (armed && String(p) === MARKS_FILE) {
      armed = false;
      const error = new Error('EPERM: operation not permitted, open');
      error.code = 'EPERM';
      throw error;
    }
    return realRead(p, ...rest);
  };
  return { restore: () => { fs.readFileSync = realRead; fs.renameSync = realRename; } };
}

function makeGitRepo(label) {
  const dir = mkdtempSync(join(tmpdir(), `cs-175-${label}-`));
  const git = (...argv) => execFileSync('git', argv, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  return dir;
}

function makeHarness(dir, extra = {}) {
  return createTools({
    ctx: { get: () => null },
    config: {},
    workDir: () => dir,
    ensureConcerto: async () => {},
    resolveIssueDir: () => dir,
    makeSemanticRoute: async () => null,
    executorFor: () => undefined,
    buildIssuePrompt: () => '干活',
    rulesForRole: () => '',
    makeMemoryFor: () => undefined,
    trackConcertoChild: () => {},
    loadSessionGithub: async () => ({ repo: '', autoMerge: false }),
    ...extra,
  });
}

test('A1 adoptConcertoChild：登记没落盘 → ok 仍 true，但回执带 registration=incomplete（会话是在飞的，不能说成失败）', () => {
  clearMarks();
  const dir = mkdtempSync(join(tmpdir(), 'cs-175-adopt-'));
  const inject = failMarksWrites();
  try {
    const r = adoptConcertoChild({ childId: 'w175-adopt', dir, issueId: '17501', parentId: 'root', track: () => {} });
    assert.ok(inject.attempts() >= 2, `写盘必须真的被调用过（含重试），实际 ${inject.attempts()} 次`);
    assert.equal(r.ok, true, `会话本身建出来了，不许报 ADOPT_FAILED：${JSON.stringify(r)}`);
    assert.equal(r.registration, 'incomplete');
    assert.equal(r.registrationError, 'MARKS_PERSIST_FAILED');
    assert.match(r.registrationNote, /登记未落盘/);
    assert.match(r.registrationNote, /重跑可纠正/);
    assert.ok(markOf('w175-adopt'), '进程内快表里仍要有它（结算照旧认）');
  } finally {
    inject.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A2 bindExisting：同一处失败 → 返回值带 registration=incomplete，ok 不变', async () => {
  clearMarks();
  const dir = makeGitRepo('bind');
  const wt = join(dir, 'wt-bind');
  mkdirSync(wt, { recursive: true });
  try {
    // #191：台账 childId 只收解析得出登记的值 —— 夹具先登记（幂等绑定的前提也真是「早就登记过」）。
    markChild('w175-bind', { role: 'worker', issue: '17502', repo: dir, worktree: wt });
    await upsertIssue(dir, { id: '17502', title: 't', childId: 'w175-bind', worktree: wt, folders: ['lib'] });
    const inject = failMarksWrites();
    let r;
    try {
      r = await bindExisting({ repoDir: dir, repoIdentity: dir, issueId: '17502', sessionId: 'w175-bind', label: 'issue:17502' });
    } finally {
      inject.restore();
    }
    assert.equal(r.ok, true, `幂等绑定不该失败：${JSON.stringify(r)}`);
    assert.equal(r.reused, true, '走的是「账本已记着这个会话」那条幂等分支');
    assert.equal(r.registration, 'incomplete');
    assert.equal(r.registrationError, 'MARKS_PERSIST_FAILED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A3 set childId：回执带 registration=incomplete，文案含「登记未落盘」，且不谎称「已登记」', async () => {
  clearMarks();
  const dir = makeGitRepo('set');
  try {
    await upsertIssue(dir, { id: '17503', title: 't', folders: ['lib'] });
    // #191：set 不再替外部会话造登记 —— 先按宿主起过会话登记（本用例测的是「登记没落盘」的回执）。
    markChild('w175-set', { role: 'worker', label: 'issue:17503', issue: '17503', repo: dir });
    const { concertoTool } = makeHarness(dir);
    const inject = failMarksWrites();
    let res;
    try {
      res = await concertoTool.execute(
        { action: 'set', id: '17503', childId: 'w175-set' },
        { agent: { id: 'root-175', session: { header: { id: 'root-175' } } } },
      );
    } finally {
      inject.restore();
    }
    assert.equal(res.registration, 'incomplete', `回执要用独立字段透出：${JSON.stringify(res)}`);
    assert.equal(res.registrationError, 'MARKS_PERSIST_FAILED');
    assert.match(res.report, /登记未落盘/);
    assert.doesNotMatch(res.report, /子会话 w175-set 已登记（/, '半套登记不许报成「已登记」');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A4 set childId：已写入但读回未校验（#193）→ 回执带 registration=unverified，不说成「登记没落盘」', async () => {
  clearMarks();
  const dir = makeGitRepo('set-verify');
  try {
    await upsertIssue(dir, { id: '19301', title: 't', folders: ['lib'] });
    // 同 A3：先按宿主起过会话登记（本用例测的是「写了但没校验」的回执，不是登记本身）。
    markChild('w193-set', { role: 'worker', label: 'issue:19301', issue: '19301', repo: dir });
    const { concertoTool } = makeHarness(dir);
    const inject = failMarksReadbackOnce();
    let res;
    try {
      res = await concertoTool.execute(
        { action: 'set', id: '19301', childId: 'w193-set' },
        { agent: { id: 'root-193', session: { header: { id: 'root-193' } } } },
      );
    } finally {
      inject.restore();
    }
    assert.equal(res.registration, 'unverified', `要独立字段透出 verified:false：${JSON.stringify(res)}`);
    assert.match(res.report, /读回未校验/, `回执要点名未校验：${res.report}`);
    assert.match(res.report, /重跑这次写口/, '要说清处置：重跑写口可复核');
    assert.doesNotMatch(res.report, /登记没落盘/, '盘上已经是本次字节，不许说成没落盘');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B 墓碑（已结算会话）写盘 → deny + code=MARK_SETTLED（不许退化成「未登记会话」放行文档写入）', async () => {
  clearMarks();
  const dir = mkdtempSync(join(tmpdir(), 'cs-175-gate-'));
  try {
    mkdirSync(join(dir, '.Concerto'), { recursive: true });
    const sid = '9f1c2b3a-1750-4c00-9aaa-0123456789ab';
    appendSettledTombstone(sid, { issue: '17503', executor: 'fake' });
    let handler;
    createToolGate({
      ctx: {
        on: (name, fn) => { handler = fn; return () => {}; },
        get: () => undefined, // 没有 namesOf：只剩 uuid 一条键，命中墓碑
      },
      listRepos: () => [{ dir }],
      loadIssues: async () => ({ issues: [] }),
      repoRoots: () => [tmpdir()],
    });
    const agent = { session: { header: { id: sid } } };
    // 文档路径：未登记会话会被放行直写主树 —— 墓碑必须在这里拦住。
    const res = await handler({ name: 'write', arguments: { file_path: '../../docs/sneaky.md', content: '' }, agent }, () => ({ kind: 'allow' }));
    assert.equal(res.kind, 'deny', `已结算会话不许再写：${JSON.stringify(res)}`);
    assert.equal(res.info?.code, 'MARK_SETTLED', `要回结构化码，别让人猜文案：${JSON.stringify(res.info)}`);
    assert.match(res.reason, /MARK_SETTLED/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D 孤儿文案只指真实出口：不再声称 unmark / 对账脚本能解封，明确写「没有程序化解封通道」+ 气泡文件', () => {
  clearMarks();
  const inject = failMarksWrites();
  try {
    markChild('w175-orphan', { role: 'worker', label: 'issue:17504' });
  } finally {
    inject.restore();
  }
  clearMarks(); // 模拟新进程：内存没了，气泡还在
  let error;
  try {
    markChild('w175-orphan', { role: 'worker', label: 'issue:17505' });
  } catch (e) { error = e; }
  assert.equal(error?.code, 'MARK_NAME_TAKEN');
  const msg = String(error.message);
  assert.match(msg, /没有程序化解封通道/);
  assert.match(msg, /incomplete-.*\.jsonl/, `要指向真实气泡文件：${msg}`);
  assert.doesNotMatch(msg, /用 code_op op=unmark 或对账脚本/, `旧文案指的路走不通（探针实测 removed=true 后仍被拒）：${msg}`);
});
