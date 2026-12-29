// #218：`code_op op=unmark adopt=true` —— 「登记自身判不出归属」的键的唯一删除出口。
//
// 过去三个入口（unmarkChild / unmarkChildren / unmarkOne）被同一道闸拒在 MARK_OWNERSHIP_UNKNOWN，
// 无主登记只能等永远不会到来的 TTL（#196：判不出死活一律留）。adopt 只放开**那一条分支**：
// 有 issue 字段 / `issue:<N>` label / `issue-<N>` 副本路径的键照旧逐条比对 —— 所以它不是抢键后门。
//
// 反证：把 `assertMarkOwnership` 的 adopt 门改成「任何情况都放行」，第二条用例必红
// （#301 的键会被 adopt 抹掉）。
import './helpers/coordinate-home.mjs'; // 必须第一行：#147 落盘目录指向本进程独占的临时目录
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { COORDINATE_DIR } from './helpers/coordinate-home.mjs';

const { clearMarks, markChild, markOf, unmarkAdoptionPath } = await import('../lib/session-roles.js');
const { getIssue, upsertIssue } = await import('../lib/concerto-store.js');
const { buildOpRegistry } = await import('../lib/tools-op.js');

beforeEach(() => { clearMarks(); });

/** #214：unmark 这条链不该发任何 shell 命令 —— 收到命令就算用例失败。 */
function opRegistry() {
  const runCommand = async (command) => {
    assert.fail(`unmark op 不该发命令：${Array.isArray(command) ? command.join(' ') : command}`);
  };
  return buildOpRegistry({ concertoTool: {}, mergeTool: {}, cancelIssue: async () => ({}), runCommand });
}

function tempRepo(t, name) {
  const dir = mkdtempSync(join(tmpdir(), `${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const onDisk = (key) => JSON.parse(readFileSync(join(COORDINATE_DIR, 'marks.json'), 'utf8'))[key];
const adoptionLog = () => {
  try {
    return readFileSync(unmarkAdoptionPath(), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch { return []; }
};
const AGENT = { session: { header: { id: 'cs-218-adopter' } } };

test('无主登记 + adopt=true → 删掉；回执写「已接管无主登记 <key>（原 issue 字段为空）」，台账与审计流水都留痕', async (t) => {
  const dir = tempRepo(t, 'unmark-adopt-ok');
  await upsertIssue(dir, { id: '218', title: 't' });
  markChild('cs-legacy-orphan', { role: 'worker' }); // 没有 issue 字段 / label / issue-N 副本路径

  const res = await opRegistry().run(
    'unmark', { id: '218', sessionId: 'cs-legacy-orphan', adopt: true }, { dir, exec: { agent: AGENT } },
  );
  assert.equal(res.ok, true, res.text);
  assert.match(res.text, /已接管无主登记 cs-legacy-orphan（原 issue 字段为空/);
  assert.match(res.text, /unmarkAdopted/);
  assert.equal(markOf('cs-legacy-orphan'), undefined, '快表里删掉');
  assert.equal(onDisk('cs-legacy-orphan'), undefined, '盘上也删掉（这才是过去做不到的那步）');

  const row = await getIssue(dir, '218');
  const trail = row.unmarkAdopted ?? [];
  assert.equal(trail.length, 1, JSON.stringify(row.unmarkAdopted));
  assert.equal(trail[0].key, 'cs-legacy-orphan');
  assert.equal(trail[0].by, 'cs-218-adopter', '调用方会话要进台账');
  assert.ok(Date.parse(trail[0].at) > 0, '时间要可解析');

  const log = adoptionLog();
  assert.equal(log.length, 1, JSON.stringify(log));
  assert.deepEqual(
    { key: log[0].key, by: log[0].by, issue: log[0].issue },
    { key: 'cs-legacy-orphan', by: 'cs-218-adopter', issue: '218' },
  );
});

test('红线：有归属的键传 adopt 也删不掉（MISMATCH），登记原样在盘上', async (t) => {
  const dir = tempRepo(t, 'unmark-adopt-redline');
  await upsertIssue(dir, { id: '999', title: 't' });
  markChild('cs-301-worker', { role: 'worker', label: 'issue:301' }); // 属于 #301，调用方是 #999

  const res = await opRegistry().run(
    'unmark', { id: '999', sessionId: 'cs-301-worker', adopt: true }, { dir, exec: { agent: AGENT } },
  );
  assert.equal(res.ok, false, res.text);
  assert.equal(res.data?.code, 'MARK_OWNERSHIP_MISMATCH', res.text);
  assert.ok(markOf('cs-301-worker'), '内存里还在');
  assert.ok(onDisk('cs-301-worker'), '盘上也还在 —— adopt 不是抢键后门');
  assert.deepEqual((await getIssue(dir, '999')).unmarkAdopted ?? [], [], '被拒的一笔不算接管，不许落台账');
});

test('红线：不传 adopt 行为不变（UNKNOWN 拒删，登记留着）', async (t) => {
  markChild('cs-legacy-untouched', { role: 'worker' });
  const res = await opRegistry().run('unmark', { id: '218', sessionId: 'cs-legacy-untouched' }, { dir: '', agent: AGENT });
  assert.equal(res.ok, false, res.text);
  assert.equal(res.data?.code, 'MARK_OWNERSHIP_UNKNOWN', res.text);
  assert.match(res.text, /adopt=true/, '拒删文案要指出既有出口');
  assert.ok(onDisk('cs-legacy-untouched'));
});

test('adopt 只接管真存在且真删掉的键：不存在的键照旧「没有可抹的」，不报错也不留痕', async (t) => {
  const dir = tempRepo(t, 'unmark-adopt-gone');
  await upsertIssue(dir, { id: '218', title: 't' });
  const before = adoptionLog().length;
  const res = await opRegistry().run(
    'unmark', { id: '218', sessionId: 'cs-never-existed', adopt: true }, { dir, exec: { agent: AGENT } },
  );
  assert.equal(res.ok, false, res.text);
  assert.match(res.text, /没有可抹的会话登记/);
  assert.deepEqual((await getIssue(dir, '218')).unmarkAdopted ?? [], []);
  assert.equal(adoptionLog().length, before, '没删掉任何键就不许留「已接管」的流水');
});

test('无宿主路径（context 里没有 agent）：by 回落 name 再回落 unknown，记空串就红（改回 sessionIdOf 直出 → 红）', async (t) => {
  const dir = tempRepo(t, 'unmark-adopt-no-agent');
  await upsertIssue(dir, { id: '218', title: 't' });
  markChild('cs-legacy-headless', { role: 'worker' });
  markChild('cs-legacy-named', { role: 'worker' });

  // MCP / CLI 的 opRegistry.run 只给 exec:{}，exec.agent 是 undefined（lib/mcp.js createHeadlessRun）
  const headless = await opRegistry().run(
    'unmark', { id: '218', sessionId: 'cs-legacy-headless', adopt: true }, { dir, exec: {} },
  );
  assert.equal(headless.ok, true, headless.text);
  // 只有 name 的 agent（没有 session/header.id）：回落 name。身份只落 exec.agent（#423：顶层那份删了）
  const named = await opRegistry().run(
    'unmark', { id: '218', sessionId: 'cs-legacy-named', adopt: true }, { dir, exec: { agent: { name: 'cli-operator' } } },
  );
  assert.equal(named.ok, true, named.text);

  const trail = (await getIssue(dir, '218')).unmarkAdopted ?? [];
  const byKey = Object.fromEntries(trail.map((one) => [one.key, one.by]));
  assert.equal(byKey['cs-legacy-headless'], 'unknown', JSON.stringify(trail));
  assert.equal(byKey['cs-legacy-named'], 'cli-operator', JSON.stringify(trail));
  const log = adoptionLog();
  assert.equal(log.find((one) => one.key === 'cs-legacy-headless')?.by, 'unknown', '审计流水同样不许空串');
});
