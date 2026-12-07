// #148：登记键与查找键不是同一套坐标系。
//
// 主 Agent 用 `subagent` 起的子会话只拿得到**名字**（`w144`），`code_op set childId=w144`
// 登记的就是名字键；写闸过去只按会话 uuid 查，查不到就把副本会话误判成主 Agent。
// 这里钉住：uuid 是权威键，名字是后备键，命中哪个键要进证据日志第 7 列（`via`）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createToolGate } from '../lib/studio-tool-gate.js';
import { markChild, resolveMark, unmarkChild } from '../lib/session-roles.js';

const UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const NAME = 'w148';

/**
 * 一个副本会话：marks 里只按某个键登记，宿主 `subagents.namesOf(agent)` 报出 NAME。
 * @param marksKey 登记用的键（uuid / 名字）
 * @param issues 台账
 */
function makeGate(marksKey, issues = []) {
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
  const agent = { session: { header: { id: UUID } } };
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
    unmarkChild(NAME);
  }
});

test('marks 只有 uuid 键 → 命中，via=uuid', async () => {
  const { run, log } = makeGate(UUID);
  try {
    const out = await run('report.md');
    assert.notEqual(out.kind, 'deny');
    assert.equal(log()[0][6], 'uuid');
  } finally {
    unmarkChild(UUID);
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
    unmarkChild('someone-else');
  }
});

test('resolveMark：按顺序取第一个命中，空串/null 跳过；名字键带 nameKey 标记', () => {
  markChild(NAME, { role: 'worker' });
  try {
    const hit = resolveMark([UUID, NAME]);
    assert.ok(hit, 'uuid 未命中时退到名字键');
    assert.equal(hit.via, 'name');
    assert.equal(hit.key, NAME);
    assert.equal(hit.mark.nameKey, true, '登记侧记住了「这条是名字键」');

    // 第一个键命中就不再看后备键。
    markChild(UUID, { role: 'worker' });
    try {
      assert.equal(resolveMark([UUID, NAME])?.via, 'uuid');
      assert.equal(resolveMark([UUID, NAME])?.mark.nameKey, false);
    } finally {
      unmarkChild(UUID);
    }

    assert.equal(resolveMark(['', null, undefined]), undefined, '空键跳过，全空 → undefined');
    assert.equal(resolveMark([]), undefined);
  } finally {
    unmarkChild(NAME);
  }
});
