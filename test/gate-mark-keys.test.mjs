// #148：登记键与查找键不是同一套坐标系。
//
// 主 Agent 用 `subagent` 起的子会话只拿得到**名字**（`w144`），`code_op set childId=w144`
// 登记的就是名字键；写闸过去只按会话 uuid 查，查不到就把副本会话误判成主 Agent。
// 这里钉住：uuid 是权威键，名字是后备键，命中哪个键要进证据日志第 7 列（`via`）。
//
// ## 为什么用隔离 helper，而不是把 homedir 指到临时目录
//
// 本文件会**真的登记子会话**（`markChild` → 落盘 `marks.json`）。`node --test test/*.test.mjs`
// 是**多个测试文件、多个进程并发**跑的：它们共享同一份生产 marks.json，一个进程的
// `forgetMark` 会被另一个进程回写的旧快照撤销 —— 键被「复活」。合并闸实测过后果：
// 「一个 mark 都没有」的用例拿到了别人 `w148` 的 mark（写成 issue:148 的副本会话越界），
// `resolveMark([UUID, NAME])` 也因 UUID 被复活直接命中第 0 键（actual 'id'）。
// 所以每个进程都要拿到**自己独占**的 marks 目录。
//
// 过去这里靠把 `USERPROFILE`/`HOME` 指到临时目录来间接挪 `homedir()`；那与
// `test/helpers/coordinate-home.mjs` 的手段重复，而且裸跑（没有 `--import`）时
// `homedir()` 推出的目录在闸眼里**就是生产路径**，`beforeEach(clearMarks)` 整文件全红。
// 现在统一用 helper：它直接注入 `DSH_COORDINATE_DIR`（优先于 `homedir()` 派生值）——
// 一条路、一个开关。helper 必须是第一个 import（ESM 按出现顺序求值）。
import './helpers/coordinate-home.mjs'; // 必须第一行：#147 让 marks 落盘目录指向本进程独占的临时目录
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createToolGate } from '../lib/studio-tool-gate.js';
import { clearMarks, markChild, resolveMark, unmarkChild } from '../lib/session-roles.js';

// 用例之间不留 mark：不依赖执行顺序，也不靠上一个用例恰好自己 unmark 干净。
beforeEach(() => { clearMarks(); });

const UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const NAME = 'w148';

/**
 * 一个副本会话：marks 里只按某个键登记，宿主 `subagents.namesOf(agent)` 报出 NAME。
 * @param marksKey 登记用的键（会话 id / 名字）
 * @param issues 台账
 * @param sessionId 本次调用的会话 id（默认标准 uuid；可传生产的 `cs-...` 形制）
 */
function makeGate(marksKey, issues = [], sessionId = UUID) {
  const dir = mkdtempSync(join(tmpdir(), 'gate-keys-'));
  mkdirSync(join(dir, '.coordinate'));
  let handler;
  createToolGate({
    ctx: {
      on: (name, fn) => { handler = fn; return () => {}; },
      // 宿主的真实接口：namesOf(agent) → { self, creator }；名字键只从这里来。
      get: (name) => (name === 'subagents' ? { namesOf: () => ({ self: NAME, creator: 'lead' }) } : undefined),
    },
    listRepos: () => [{ dir }],
    loadIssues: async () => ({ issues }),
    repoRoots: () => [tmpdir()],
  });
  const agent = { session: { header: { id: sessionId } } };
  markChild(marksKey, { role: 'worker', label: 'issue:148', worktree: dir });
  return {
    dir,
    run: (rel) => handler({ name: 'write', arguments: { file_path: rel, content: '' }, agent }, () => ({ kind: 'allow' })),
    log: () => {
      const file = join(dir, '.coordinate', 'tool-gate.log');
      return existsSync(file)
        ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => line.split('\t'))
        : [];
    },
  };
}

test('marks 只有会话名键 → 命中，via=name，副本白名单生效（否则写闸形同虚设）', async () => {
  const { dir, run, log } = makeGate(NAME);
  try {
    // 副本内的相对路径：过去查不到 mark 就按会话 cwd 判，落进「主干不直接改」那条 → deny。
    const inside = await run('report.md');
    assert.notEqual(inside.kind, 'deny', '名字键命中 → 副本会话被当成副本会话');
    // 白名单真的生效：副本外照样拒（不是「名字命中就全放开」）。
    const outside = await run('../../evil.js');
    assert.equal(outside.kind, 'deny');
    assert.match(outside.reason, /副本/);

    const lines = log();
    assert.equal(lines.length, 2);
    assert.equal(lines[0][6], 'name', '证据日志第 7 列记下这次是拿名字命中的');
    assert.equal(lines[1][6], 'name');
  } finally {
    unmarkChild(NAME, { issue: '148' });
  }
});

test('marks 只有会话 id 键 → 命中，via=id', async () => {
  const { run, log } = makeGate(UUID);
  try {
    const out = await run('report.md');
    assert.notEqual(out.kind, 'deny');
    assert.equal(log()[0][6], 'id');
  } finally {
    unmarkChild(UUID, { issue: '148' });
  }
});

// 生产真实形制：code-studio 子会话 id 形如 `cs-148-mxd6vc0j-t`，不是标准 uuid。
// 按「键长得像不像 uuid」判 via 的旧实现会把它记成 'name'，这一列就没区分力了（#148 返工）。
test('会话 id 是非 uuid 形制（cs-148-…）→ 仍记 via=id，不按形状猜', async () => {
  const PROD_ID = 'cs-148-mxd6vc0j-t';
  const { run, log } = makeGate(PROD_ID, [], PROD_ID);
  try {
    const out = await run('report.md');
    assert.notEqual(out.kind, 'deny');
    assert.equal(log()[0][6], 'id', '第 0 键命中就是 id，跟它像不像 uuid 无关');
  } finally {
    unmarkChild(PROD_ID, { issue: '148' });
  }
});

test('两个键都没有 → 照旧拒，via 为空（没登记就说没登记，不假装命中）', async () => {
  const { dir, run, log } = makeGate('someone-else');
  try {
    // 没登记 → 按主 Agent 判：仓库里没在飞单认领的代码一律拒。
    const out = await run(join(dir, 'lib/a.js'));
    assert.equal(out.kind, 'deny');
    assert.match(out.reason, /没有在飞单认领/);
    assert.equal(log()[0][6], '');
  } finally {
    unmarkChild('someone-else', { issue: '148' });
  }
});

test('resolveMark：via 按命中位置取（第 0 键 id / 第 1 键 name），空串/null 跳过', () => {
  markChild(NAME, { role: 'worker', label: 'issue:148' });
  try {
    const hit = resolveMark([UUID, NAME]);
    assert.ok(hit, 'id 键未命中时退到名字键');
    assert.equal(hit.via, 'name', '第 1 键命中 → name');
    assert.equal(hit.key, NAME);

    // 第一个键命中就不再看后备键。
    markChild(UUID, { role: 'worker', label: 'issue:148' });
    try {
      assert.equal(resolveMark([UUID, NAME])?.via, 'id');
      assert.equal(resolveMark([UUID, NAME])?.key, UUID);
    } finally {
      unmarkChild(UUID, { issue: '148' });
    }

    // 位置决定 via：非 uuid 的 id 放在第 0 位也记 id（旧实现会错记 name）。
    const PROD_ID = 'cs-148-mxd6vc0j-t';
    markChild(PROD_ID, { role: 'worker', label: 'issue:148' });
    try {
      assert.equal(resolveMark([PROD_ID, NAME])?.via, 'id');
      assert.equal(resolveMark(['', NAME])?.via, 'name', '空键跳过，名字键仍占第 1 位 → name');
    } finally {
      unmarkChild(PROD_ID, { issue: '148' });
    }

    assert.equal(resolveMark(['', null, undefined]), undefined, '空键跳过，全空 → undefined');
    assert.equal(resolveMark([]), undefined);
  } finally {
    unmarkChild(NAME, { issue: '148' });
  }
});
