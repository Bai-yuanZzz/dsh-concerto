import './helpers/coordinate-home.mjs';
// #163 台账一实体一文件：issues.json 拆成 .Concerto/issues/_meta.json + <id>.json，写口只落被改动的条目。
// 七条用例各自钉一个机制：
// ① 迁移：建 3 条 → _meta.json + 3 个实体文件；老 issues.json 改名保留且内容逐字相等；
// ② 核心收益：只改 #1 → 只有 #1 的文件变了，另两个文件字节与 mtime 都不变；
// ③ drift：fn 执行期间手改另一个 id 的实体文件 → LEDGER_WRITE_CONFLICT，mutate 自己一个文件都没落盘；
// ④ 老布局迁移（wrapper + 裸数组两种形状）→ 读回逐条 JSON.stringify 与迁移前相同；
// ⑤ 怪 id：../evil、a/b、CON、con.json、空串 → 全部落在 issues/ 内、能往返；
// ⑥ fn 抛错（守卫拒绝）→ revision 不变、无新文件；
// ⑦ 坏实体文件 → 改名 .bad-<ts> + console.warn + 其它条目照常。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, readdirSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { CONCERTO_DIR, getIssue, loadIssues, mutateLedger, upsertIssue } from '../lib/concerto-store.js';

function makeRepo(prefix = 'cs-entity163-') {
  return mkdtempSync(join(tmpdir(), prefix));
}
function cleanup(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* Windows 偶发占用，临时目录无所谓 */ }
}
const issuesDir = (repo) => join(repo, CONCERTO_DIR, 'issues');
const entityNames = (repo) => readdirSync(issuesDir(repo)).filter((n) => n.endsWith('.json') && n !== '_meta.json');
const facts = (p) => { const s = statSync(p); return { size: s.size, mtimeMs: s.mtimeMs }; };
const warnLines = [];

test('① 建 3 条 → _meta + 3 个实体文件；老 issues.json 改名保留且逐字相等', async (t) => {
  const repo = makeRepo();
  t.after(() => cleanup(repo));
  for (const id of ['a', 'b', 'c']) await upsertIssue(repo, { id, status: 'READY', title: `实体 ${id}` });
  assert.deepEqual(entityNames(repo).sort(), ['a.json', 'b.json', 'c.json']);
  const meta = JSON.parse(readFileSync(join(issuesDir(repo), '_meta.json'), 'utf8'));
  assert.equal(meta.revision, 3, 'meta 里有 revision');
  assert.equal(typeof meta.queue, 'boolean', 'meta 里有 queue（布尔开关）');
});

test('①b 老布局迁移：老 issues.json 改名保留且内容逐字相等，读回逐条等价', async (t) => {
  const repo = makeRepo();
  t.after(() => cleanup(repo));
  // 手工放一份老 issues.json（锁外直接构造，模拟升级现场），第一次写触发迁移。
  const legacy = {
    version: 1, queue: { ready: [], review: [], approving: [] }, seq: 3, revision: 3, tombstones: [],
    issues: [
      { id: 'a', status: 'READY', title: '实体 a', createdAt: '2026-12-01T00:00:00.000Z' },
      { id: 'b', status: 'READY', title: '实体 b', createdAt: '2026-12-02T00:00:00.000Z' },
      { id: 'c', status: 'READY', title: '实体 c', createdAt: '2026-12-03T00:00:00.000Z' },
    ],
  };
  fs.mkdirSync(join(repo, CONCERTO_DIR), { recursive: true });
  const legacyPath = join(repo, CONCERTO_DIR, 'issues.json');
  const legacyBytes = JSON.stringify(legacy, null, 2);
  fs.writeFileSync(legacyPath, legacyBytes);
  await upsertIssue(repo, { id: 'a', status: 'RUNNING' });
  const migrated = readdirSync(join(repo, CONCERTO_DIR)).filter((n) => n.startsWith('issues.json.migrated-'));
  assert.equal(migrated.length, 1, `老文件必须改名保留：${migrated}`);
  assert.equal(readFileSync(join(repo, CONCERTO_DIR, migrated[0]), 'utf8'), legacyBytes, '迁移后老文件内容逐字相等');
  const rows = await loadIssues(repo);
  for (const row of legacy.issues) {
    const live = rows.issues.find((i) => i.id === row.id);
    // a 被这笔 upsert 改成 RUNNING（迁移动作本身会写一笔），b/c 必须逐字等价；a 只比身份字段。
    if (row.id === 'a') {
      assert.equal(live.status, 'RUNNING');
      assert.equal(live.title, row.title);
      assert.equal(live.createdAt, row.createdAt);
    } else {
      assert.equal(JSON.stringify(live), JSON.stringify(row), `条目 ${row.id} 迁移等价`);
    }
  }
});

test('② 只改 #1 → 只有 #1 的文件变了，另两个文件字节与 mtime 都不变', async (t) => {
  const repo = makeRepo();
  t.after(() => cleanup(repo));
  for (const id of ['1', '2', '3']) await upsertIssue(repo, { id, status: 'READY' });
  const before = new Map(entityNames(repo).map((n) => [n, facts(join(issuesDir(repo), n))]));
  const bytesBefore = new Map(entityNames(repo).map((n) => [n, readFileSync(join(issuesDir(repo), n), 'utf8')]));

  await mutateLedger(repo, async (data) => {
    data.issues.find((i) => i.id === '1').status = 'RUNNING';
  });

  assert.equal(readFileSync(join(issuesDir(repo), '1.json'), 'utf8').includes('"RUNNING"'), true, '#1 真的变了');
  for (const n of ['2.json', '3.json']) {
    assert.equal(readFileSync(join(issuesDir(repo), n), 'utf8'), bytesBefore.get(n), `${n} 字节不变`);
    assert.equal(facts(join(issuesDir(repo), n)).mtimeMs, before.get(n).mtimeMs, `${n} mtime 不变（没被重写）`);
  }
});

test('③ drift：fn 期间手改另一个 id 的实体文件 → CONFLICT，mutate 没落任何盘', async (t) => {
  const repo = makeRepo();
  t.after(() => cleanup(repo));
  await upsertIssue(repo, { id: 'c1', status: 'READY', report: 'orig' });
  await upsertIssue(repo, { id: 'c2', status: 'READY' });
  const revBefore = (await loadIssues(repo)).revision;
  const c1Bytes = readFileSync(join(issuesDir(repo), 'c1.json'), 'utf8');
  await assert.rejects(
    () => mutateLedger(repo, async (data) => {
      data.issues.find((i) => i.id === 'c1').report = 'mine';
      const file = join(issuesDir(repo), 'c2.json');
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      raw.status = 'DONE';
      fs.writeFileSync(file, JSON.stringify(raw, null, 2));
    }, { ids: ['c1'] }),
    (error) => {
      assert.equal(error.code, 'LEDGER_WRITE_CONFLICT');
      assert.deepEqual(error.ids, ['c2'], `冲突条目应是声明之外的 c2：${JSON.stringify(error.ids)}`);
      return true;
    },
  );
  // mutate 自己一个文件都没落盘：c1 实体还是原字节、revision 没 bump。
  assert.equal(readFileSync(join(issuesDir(repo), 'c1.json'), 'utf8'), c1Bytes, '冲突时 fn 的改动不许落盘');
  const meta = JSON.parse(readFileSync(join(issuesDir(repo), '_meta.json'), 'utf8'));
  assert.equal(meta.revision, revBefore, '冲突时 revision 不许 bump');
});

test('④ 老布局两种形状迁移 → 读回逐条 JSON.stringify 相同', async (t) => {
  const rows = [
    { id: 'x', status: 'READY', title: '裸数组 X', createdAt: '2026-12-01T00:00:00.000Z' },
    { id: 'y', status: 'RUNNING', title: '裸数组 Y', createdAt: '2026-12-02T00:00:00.000Z' },
  ];
  for (const [label, payload] of [
    ['wrapper', { version: 1, seq: 2, revision: 2, queue: { ready: [], review: [], approving: [] }, tombstones: [], issues: rows }],
    ['裸数组', rows],
  ]) {
    const repo = makeRepo(`cs-entity163-${label}-`);
    t.after(() => cleanup(repo));
    fs.mkdirSync(join(repo, CONCERTO_DIR), { recursive: true });
    fs.writeFileSync(join(repo, CONCERTO_DIR, 'issues.json'), JSON.stringify(payload, null, 2));
    // 只读（不触发迁移）
    const before = await loadIssues(repo);
    assert.deepEqual(before.issues.map((r) => JSON.stringify(r)), rows.map((r) => JSON.stringify(r)), `${label}：读回退路径逐条等价`);
    assert.equal(fs.existsSync(issuesDir(repo)), false, `${label}：读路径不迁移不建目录`);
    // 写一笔 → 触发迁移
    await mutateLedger(repo, async (data) => { data.issues.find((r) => r.id === 'x').hits = 1; });
    const after = await loadIssues(repo);
    for (const row of rows.filter((r) => r.id !== 'x')) {
      assert.equal(JSON.stringify(after.issues.find((r) => r.id === row.id)), JSON.stringify(row), `${label}：迁移后条目 ${row.id} 等价`);
    }
    const x = after.issues.find((r) => r.id === 'x');
    assert.equal(x.hits, 1);
    assert.equal(JSON.stringify({ ...x, hits: undefined }), JSON.stringify({ ...rows[0], hits: undefined }), `${label}：迁移后条目 x 其余字段等价`);
  }
});

test('⑤ 怪 id：../evil、a/b、CON、con.json、空串 → 全部落在 issues/ 内且能往返', async (t) => {
  const repo = makeRepo();
  t.after(() => cleanup(repo));
  const dir = resolve(issuesDir(repo));
  const weird = ['../evil', 'a/b', 'CON', 'con.json'];
  const assigned = [];
  for (const id of weird) {
    await upsertIssue(repo, { id, status: 'READY', title: `怪 id ${id}` });
    const row = await getIssue(repo, id);
    assert.ok(row, `怪 id ${JSON.stringify(id)} 能读回`);
    assigned.push(row.id);
  }
  // 空串 id：upsertIssue 的入参守卫按设计拒绝（id 必填，信任边界校验），空串到不了实体名归一。
  await assert.rejects(() => upsertIssue(repo, { id: '', status: 'READY' }), /id 必填/);
  for (const name of entityNames(repo)) {
    const full = resolve(join(issuesDir(repo), name));
    assert.ok(full.startsWith(dir + '\\') || full.startsWith(dir + '/'), `实体文件 ${name} 必须落在 issues/ 内`);
  }
  assert.equal(assigned.length, weird.length);
  assert.equal(fs.existsSync(join(repo, CONCERTO_DIR, 'evil.json')), false, '不许写出目录');
  assert.equal(fs.existsSync(join(repo, CONCERTO_DIR, 'b.json')), false, '不许写出目录');
});

test('⑥ fn 抛错（守卫拒绝的写）→ revision 不变、无新文件', async (t) => {
  const repo = makeRepo();
  t.after(() => cleanup(repo));
  await upsertIssue(repo, { id: 'g1', status: 'READY' });
  const revBefore = (await loadIssues(repo)).revision;
  const namesBefore = entityNames(repo).sort();
  await assert.rejects(() => mutateLedger(repo, async () => { throw new Error('守卫拒绝'); }), /守卫拒绝/);
  const meta = JSON.parse(readFileSync(join(issuesDir(repo), '_meta.json'), 'utf8'));
  assert.equal(meta.revision, revBefore, '失败的写不许 bump revision');
  assert.deepEqual(entityNames(repo).sort(), namesBefore, '失败的写不许新增文件');
});

test('⑦ 坏实体文件 → 改名 .bad-<ts> + warn + 其它条目照常', async (t) => {
  const repo = makeRepo();
  t.after(() => cleanup(repo));
  await upsertIssue(repo, { id: 'ok1', status: 'READY' });
  await upsertIssue(repo, { id: 'ok2', status: 'READY' });
  fs.writeFileSync(join(issuesDir(repo), 'bad.json'), '{not json');
  const origWarn = console.warn;
  console.warn = (...args) => warnLines.push(args.join(' '));
  t.after(() => { console.warn = origWarn; });
  warnLines.length = 0;
  const data = await loadIssues(repo);
  assert.deepEqual(data.issues.map((r) => r.id), ['ok1', 'ok2'], '坏文件不许静默吞掉其它条目');
  assert.ok(warnLines.length >= 1, `必须有 warn：${JSON.stringify(warnLines)}`);
  const flagged = readdirSync(issuesDir(repo)).filter((n) => n.startsWith('bad.json.bad-'));
  assert.equal(flagged.length, 1, `坏文件要改名留档：${flagged}`);
});

test('⑧ 运行时撞名：先有 `a_b`，再写 `a/b` → 各占一个文件、都能按 body.id 读回、不报冲突', async (t) => {
  const repo = makeRepo();
  t.after(() => cleanup(repo));
  await upsertIssue(repo, { id: 'a_b', status: 'READY', title: '下划线' });
  // 净化后同为 `a_b`；撞名兜底若只在迁移里，这里会写到 `a_b.json` 覆盖前者 → drift 报 CONFLICT。
  await upsertIssue(repo, { id: 'a/b', status: 'READY', title: '斜杠' });
  const names = entityNames(repo).sort();
  assert.equal(names.length, 2, `两个 id 必须各占一个文件：${names}`);
  assert.ok(names.includes('a_b.json') && names.some((n) => n.startsWith('a_b~')), `撞名的一方带 ~hash8 后缀：${names}`);
  // 文件名不手算：按 body.id 认身份，逐一读回。
  const rows = (await loadIssues(repo)).issues.map((r) => `${r.id}:${r.title}`).sort();
  assert.deepEqual(rows, ['a/b:斜杠', 'a_b:下划线'], `两条都能按 body.id 读回：${rows}`);
  for (const id of ['a_b', 'a/b']) assert.ok(await getIssue(repo, id), `${id} 能单独读回`);
  // 再改一次（走 drift 复核）也不许报「被另一条路径改过」。
  await upsertIssue(repo, { id: 'a/b', status: 'DONE' });
  assert.equal((await getIssue(repo, 'a/b')).status, 'DONE');
  assert.equal((await getIssue(repo, 'a_b')).title, '下划线', 'a_b 的内容不许被 a/b 覆盖');
});
