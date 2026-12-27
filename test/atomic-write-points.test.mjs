/**
 * #203：每个磁盘写点的「目标文件正被别的句柄开着」用例。
 *
 * Win32 上 `rename(tmp, file)` 在目标被任何别的句柄打开时报 EPERM/EACCES/EBUSY（同进程里
 * 还没关掉的读句柄也算）。全仓原子替换原语 `lib/fs-lock.js: writeFileAtomicAsync` 在预算内
 * 让出事件循环重试，本文件守的就是「预算内这点冲突必被吸收，写成成功」。
 *
 * 句柄用法：`openSync(file, 'r')` 拿真 fd 并保持到 150ms 后 —— **不打桩 rename**
 * （打桩就测不到共享冲突这条路，只会测到桩）。非 Windows 上 rename 越过打开的句柄本来就成功，
 * 这些用例退化成「写仍然成功」，断言不变。
 */
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { upsertIssue, appendProgress, getIssue } from '../lib/concerto-store.js';
import { saveIndex, indexPath } from '../lib/concerto-workspace.js';
import { fill, kbDir } from '../lib/kb.js';
import { saveBindings, loadBindings } from '../lib/remote-store.js';
import { saveGithub, loadGithub } from '../lib/concerto-github-config.js';
import { saveWatch, loadWatch } from '../lib/concerto-watch.js';
import { writeLive, livePath } from '../lib/concerto-live.js';
import { saveTheme, THEME_FILE } from '../lib/concerto-theme.js';
import { upsertProject } from '../lib/concerto-projects.js';
import { appendMemory } from '../lib/concerto-memory.js';
import { rollEvents, workspaceEventsFile } from '../lib/concerto-memory-events.js';
import { writeHeartbeatState, heartbeatPath } from '../lib/concerto-heartbeat.js';
import { writeRoleState, roleDir } from '../lib/concerto-roles.js';
import { writeOpen, openPath } from '../lib/open-items-store.js';
import { writeRulesDoc, rulesPath } from '../lib/concerto-rules.js';
import { resolveGithubAuthRoot } from '../lib/web-server-targeting.js';
import { saveGithubTo, GITHUB_FILE } from '../lib/concerto-github-config.js';
import { authorizeWorkspace, workspaceKey, workspacesFile } from '../lib/concerto-workspaces.js';
import { materializeKnowledge } from '../lib/concerto-knowledge-base.js';
import { writeFileAtomic, writeFileAtomicAsync } from '../lib/fs-lock.js';

const HOLD_MS = 150;
const makeRoot = () => mkdtempSync(join(tmpdir(), 'cs-atomic-'));
const cleanup = (dir) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* Windows 偶发占用 */ } };

/** 拿一个真读句柄并保持 `ms`（默认 HOLD_MS）；返回的 promise 在句柄关掉后落定。 */
function holdOpen(file, ms = HOLD_MS) {
  const fd = fs.openSync(file, 'r');
  return new Promise((resolve) => {
    setTimeout(() => { try { fs.closeSync(fd); } catch { /* 已被清掉也无所谓 */ } resolve(); }, ms);
  });
}

test('① 台账：实体文件被读句柄持有 1200ms → 进度仍写入（不落成 recovery）', async () => {
  const root = makeRoot();
  try {
    await upsertIssue(root, { id: '7', title: 'held', status: 'READY' });
    const dir = join(root, '.Concerto', 'issues');
    const entity = fs.readdirSync(dir).filter((n) => n.endsWith('.json') && n !== '_meta.json')[0];
    assert.ok(entity, '台账实体文件应已落盘');
    // #352：持有时长取 1200ms —— 旧 500ms 预算的 2.4 倍。CI 上 Defender/索引器把目标持有
    // 600ms+ 是常态（PR #44 单条红即此），预算不够就会把「暂时被占用」判成写失败。
    const held = holdOpen(join(dir, entity), 1200);
    await appendProgress(root, '7', '目标被持有也写得进去');
    await held;
    const issue = await getIssue(root, '7');
    assert.match(JSON.stringify(issue.progress), /目标被持有也写得进去/);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.recovery-')), [], '预算内不该走 recovery 兜底');
  } finally { cleanup(root); }
});

test('㉑ #352：目标被真句柄持有 1200ms → 原子写仍成功，不留 recovery / tmp', async () => {
  const root = makeRoot();
  try {
    const file = join(root, 'a.json');
    writeFileSync(file, '{"v":1}', 'utf8');
    const held = holdOpen(file, 1200);
    const startedAt = Date.now();
    await writeFileAtomicAsync(file, '{"v":2}');
    const waited = Date.now() - startedAt;
    await held;
    assert.equal(readFileSync(file, 'utf8'), '{"v":2}', '句柄关掉后必须真的换成本次字节');
    // win32 上必然等过一段；别的平台上 rename 越过读句柄本来就成功，不强制等待时长。
    if (process.platform === 'win32') {
      assert.ok(waited >= 600, `共享冲突应被预算吸收而不是立刻失败（实际 ${waited}ms）`);
    }
    assert.deepEqual(
      fs.readdirSync(root).filter((n) => n.includes('.recovery-') || n.endsWith('.tmp')),
      [],
      '成功路径不留 recovery / tmp 残留',
    );
  } finally { cleanup(root); }
});

test('㉒ #352：句柄持有超出预算（budget 200ms / 持有 800ms）→ WRITE_BUSY（可重试），不落 recovery', async () => {
  const root = makeRoot();
  try {
    const file = join(root, 'b.json');
    writeFileSync(file, '{"v":1}', 'utf8');
    const held = holdOpen(file, 800);
    const error = await writeFileAtomicAsync(file, '{"v":2}', { budgetMs: 200 }).then(() => null, (e) => e);
    await held;
    if (process.platform === 'win32') {
      assert.equal(error?.code, 'WRITE_BUSY', `占用未解除要给可重试的 WRITE_BUSY，实际：${error?.code ?? error}`);
      assert.equal(error.retryable, true);
      assert.equal(error.budgetMs, 200);
      assert.equal(readFileSync(file, 'utf8'), '{"v":1}', '放弃重试后目标文件必须还是旧内容');
      assert.deepEqual(
        fs.readdirSync(root).filter((n) => n.includes('.recovery-')),
        [],
        '可重试的占用不落 recovery —— 那是「写不进去」的留档',
      );
      // 句柄关掉后同一个调用就成：证明 WRITE_BUSY 说的是「稍后重试」，不是「写坏了」。
      await writeFileAtomicAsync(file, '{"v":2}');
      assert.equal(readFileSync(file, 'utf8'), '{"v":2}');
    } else {
      assert.equal(error, null, '非 Windows 上 rename 越过读句柄就成功，不该失败');
    }
  } finally { cleanup(root); }
});

test('㉓ #352：同步路径 120ms 预算内至少 3 次退避，间隔指数递增且封顶（注入 sleep，不按墙钟）', () => {
  const dir = makeRoot();
  const file = join(dir, 'c.json');
  const realRename = fs.renameSync;
  const sleeps = [];
  try {
    writeFileSync(file, '{"v":1}', 'utf8');
    fs.renameSync = () => { const e = new Error('EPERM: operation not permitted, rename'); e.code = 'EPERM'; throw e; };
    assert.throws(
      () => writeFileAtomic(file, '{"v":2}', { sleep: (ms) => sleeps.push(ms) }),
      (e) => e.code === 'FS_WRITE_FAILED',
      '同步路径撞满预算仍抛 FS_WRITE_FAILED（调用方持着锁，没有「稍后重试」的余地）',
    );
    assert.ok(sleeps.length >= 3, `至少退避 3 次（旧实现 120ms/5ms 约 24 次，但下限必须写死）：${sleeps.length}`);
    assert.ok(sleeps[0] < sleeps[1] && sleeps[1] < sleeps[2], `间隔要指数增长：${sleeps.slice(0, 4)}`);
    assert.ok(Math.max(...sleeps) <= 200, `退避封顶 200ms：${Math.max(...sleeps)}`);
    assert.equal(readFileSync(file, 'utf8'), '{"v":1}', '没写成就不能动目标文件');
  } finally {
    fs.renameSync = realRename;
    cleanup(dir);
  }
});

test('② workspace index.json 被读句柄持有 → 仍写入', async () => {
  const root = makeRoot();
  try {
    await saveIndex(root, { repos: { 'acme/app': { dir: 'a', kind: 'local' } } });
    const file = indexPath(root);
    const held = holdOpen(file);
    await saveIndex(root, { repos: { 'acme/other': { dir: 'b', kind: 'local' } } });
    await held;
    const written = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(written.repos['acme/other'], '新键必须落盘');
  } finally { cleanup(root); }
});

test('③ 知识库 index.json 被读句柄持有 → 仍写入', async () => {
  const root = makeRoot();
  try {
    const dir = kbDir(root);
    fs.mkdirSync(dir, { recursive: true });
    const file = join(dir, 'index.json');
    // 预置一条已向量化的范例：fill 不需要打 embed（不碰网络），但仍会走 saveIndex 落盘。
    writeFileSync(file, JSON.stringify({ version: 1, entries: [{ id: 'a', text: 'x', vec: [0.1] }], junk: 1 }), 'utf8');
    const held = holdOpen(file);
    await fill(root);
    await held;
    const written = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(written.junk, undefined, 'saveIndex 重写了整份索引（旧脏键不在了）');
    assert.equal(written.entries[0].id, 'a');
  } finally { cleanup(root); }
});

test('④ bindings.json 被读句柄持有 → 仍写入', async () => {
  const root = makeRoot();
  try {
    await saveBindings(root, { bindings: [{ repoId: 1, fullName: 'acme/app' }] });
    const file = join(root, '.Concerto', 'bindings.json');
    const held = holdOpen(file);
    await saveBindings(root, { bindings: [{ repoId: 1, fullName: 'acme/app' }, { repoId: 2, fullName: 'acme/lib' }] });
    await held;
    const loaded = await loadBindings(root);
    assert.deepEqual(loaded.bindings.map((b) => b.fullName).sort(), ['acme/app', 'acme/lib']);
  } finally { cleanup(root); }
});

test('⑤ github.json 被读句柄持有 → 仍写入', async () => {
  const root = makeRoot();
  try {
    await saveGithub(root, { repo: 'acme/app' });
    const file = join(root, '.Concerto', 'github.json');
    const held = holdOpen(file);
    await saveGithub(root, { labels: 'dsh' });
    await held;
    assert.equal((await loadGithub(root)).labels, 'dsh');
  } finally { cleanup(root); }
});

test('⑥ watch.json 被读句柄持有 → 仍写入', async () => {
  const root = makeRoot();
  try {
    await saveWatch(root, { enabled: true });
    const file = join(root, '.Concerto', 'watch.json');
    const held = holdOpen(file);
    await saveWatch(root, { intervalMs: 45000 });
    await held;
    assert.equal((await loadWatch(root)).intervalMs, 45000);
  } finally { cleanup(root); }
});

test('⑦ live.json 被读句柄持有 → 仍写入（不再降级成非原子写）', async () => {
  const root = makeRoot();
  try {
    await writeLive(root, { issues: [{ id: '1', status: 'RUNNING' }] });
    const file = livePath(root);
    const held = holdOpen(file);
    await writeLive(root, { issues: [{ id: '2', status: 'RUNNING' }] });
    await held;
    const view = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(view.inFlight[0].id, '2', '现场视图必须换成新内容');
  } finally { cleanup(root); }
});

// ---------------------------------------------------------------------------
// #204：下面 10 个写点（⑧–⑯ + ⑱）从「tmp + 裸 rename + unlink」换成同一个原语。
// 用例形状与 ①–⑦ 一致：拿真句柄，不打桩 rename。
// #206：补上 ⑲ `authorizeWorkspace` —— 它写全局 `~/.dsh/coordinate/workspaces.json`，
// 但 `workspacesFile()` 每次调用都走 `homedir()`，覆写 USERPROFILE/HOME 就能把落点挪进
// 临时目录（`lib/concerto-workspaces.js` 的 demo 本来就靠这条），不必碰用户真实文件。
// ---------------------------------------------------------------------------

/** 在 root 下按文件名递归找落点（theme 的路径常量没导出，别为测试加导出面）。 */
function findFile(root, name) {
  for (const rel of fs.readdirSync(root, { recursive: true })) {
    if (rel.endsWith(name)) return join(root, rel);
  }
  return '';
}

test('⑧ theme.json 被读句柄持有 → 仍写入', async () => {
  const root = makeRoot();
  try {
    await saveTheme(root, { accent: '#123456' });
    const file = findFile(root, THEME_FILE);
    assert.ok(file, 'theme.json 应已落盘');
    const held = holdOpen(file);
    await saveTheme(root, { radius: 12 });
    await held;
    const written = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(written.radius, 12, '新值必须落盘');
    assert.equal(written.accent, '#123456', '旧字段不许丢');
  } finally { cleanup(root); }
});

test('⑨ projects.json 被读句柄持有 → 仍写入', async () => {
  const root = makeRoot();
  try {
    const file = join(root, 'projects.json');
    await upsertProject({ path: join(root, 'a'), name: 'A' }, file);
    const held = holdOpen(file);
    await upsertProject({ path: join(root, 'b'), name: 'B' }, file);
    await held;
    const written = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(written.projects.map((p) => p.name).sort(), ['A', 'B']);
  } finally { cleanup(root); }
});

test('⑩ memory.md 被读句柄持有 → 仍追加', async () => {
  const root = makeRoot();
  try {
    const file = join(root, 'memory.md');
    await appendMemory(file, '第一段');
    const held = holdOpen(file);
    await appendMemory(file, '第二段');
    await held;
    const text = readFileSync(file, 'utf8');
    assert.match(text, /第一段/);
    assert.match(text, /第二段/, '追加内容必须落盘');
  } finally { cleanup(root); }
});

test('⑪ 事件热层被读句柄持有 → rollEvents 仍能下沉归档', async () => {
  const root = makeRoot();
  try {
    const hot = workspaceEventsFile(root);
    fs.mkdirSync(join(hot, '..'), { recursive: true });
    // 一条上个月的事件 → 触发「归档 + 重写热层」这条路。
    writeFileSync(hot, `${JSON.stringify({ ts: '2020-01-01T00:00:00.000Z', kind: 'x' })}\n`, 'utf8');
    const held = holdOpen(hot);
    const out = await rollEvents(root, new Date('2026-12-10T00:00:00.000Z'));
    await held;
    assert.equal(out.archived, 1, '旧事件应进归档计数');
    assert.equal(readFileSync(hot, 'utf8').trim(), '', '热层重写成空');
  } finally { cleanup(root); }
});

test('⑫ heartbeat.json 被读句柄持有 → 仍写入', async () => {
  const root = makeRoot();
  try {
    const file = heartbeatPath(root);
    await writeHeartbeatState(root, { heartbeats: [{ at: 'T1' }] });
    const held = holdOpen(file);
    await writeHeartbeatState(root, { heartbeats: [{ at: 'T1' }, { at: 'T2' }] });
    await held;
    const written = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(written.heartbeats.length, 2, '第二条心跳必须落盘');
  } finally { cleanup(root); }
});

test('⑬ 角色 state.md 被读句柄持有 → 仍写入', async () => {
  const root = makeRoot();
  try {
    await writeRoleState(root, 'director', '# 锚点 v1');
    const file = join(roleDir(root, 'director'), 'state.md');
    const held = holdOpen(file);
    await writeRoleState(root, 'director', '# 锚点 v2');
    await held;
    assert.equal(readFileSync(file, 'utf8').trim(), '# 锚点 v2');
  } finally { cleanup(root); }
});

test('⑭ open.json 被读句柄持有 → 仍写入', async () => {
  const root = makeRoot();
  try {
    await writeOpen(root, { items: [{ key: 'a' }] });
    const file = openPath(root);
    const held = holdOpen(file);
    await writeOpen(root, { items: [{ key: 'a' }, { key: 'b' }] });
    await held;
    const written = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(written.items.map((it) => it.key), ['a', 'b']);
  } finally { cleanup(root); }
});

test('⑮ rules.json 被读句柄持有 → 仍写入（含首次建目录）', async () => {
  const root = makeRoot();
  try {
    await writeRulesDoc(root, { version: 1, rules: [] });
    const file = rulesPath(root);
    const held = holdOpen(file);
    await writeRulesDoc(root, { version: 1, rules: [{ id: 'r1', text: 'x' }] });
    await held;
    const written = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(written.rules[0].id, 'r1');
    assert.equal(written._writer, 'concerto-rules', '戳不许丢');
  } finally { cleanup(root); }
});

test('⑯ session-cwds.json 被读句柄持有 → 仍写入（web 会话 cwd 归属）', async () => {
  const root = makeRoot();
  try {
    const storeFile = join(root, 'session-cwds.json');
    const cwd = join(root, 'ws');
    fs.mkdirSync(cwd, { recursive: true });
    const first = await resolveGithubAuthRoot({ sid: 'sid-1', agent: {}, sessionCwd: () => cwd, storeFile });
    assert.equal(first, cwd);
    const held = holdOpen(storeFile);
    const second = await resolveGithubAuthRoot({ sid: 'sid-2', agent: {}, sessionCwd: () => cwd, storeFile });
    await held;
    assert.equal(second, cwd);
    const written = JSON.parse(readFileSync(storeFile, 'utf8'));
    assert.deepEqual(Object.keys(written).sort(), ['sid-1', 'sid-2'], '两个 sid 都要落盘');
  } finally { cleanup(root); }
});

/**
 * saveGithubTo 是同一个写盘函数的另一条入口（绑定目录而不是 `.Concerto/`），
 * 单独压一次：换了落点不等于换了机制，得证明它确实走了原语。
 */
test('⑱ github.json（saveGithubTo）被读句柄持有 → 仍写入', async () => {
  const root = makeRoot();
  try {
    const dir = join(root, 'bound');
    await saveGithubTo(dir, { repo: 'a/b' });
    const file = join(dir, GITHUB_FILE);
    const held = holdOpen(file);
    await saveGithubTo(dir, { autoMerge: true });
    await held;
    const written = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(written.repo, 'a/b', '旧字段不许丢');
    assert.equal(written.autoMerge, true, '新字段必须落盘');
  } finally { cleanup(root); }
});

/**
 * ⑲ 授权清单落在 `homedir()` 下：覆写 HOME/USERPROFILE 把落点挪进临时目录后，
 * 同样拿真句柄压一次。（不覆写就会写用户真实的 `~/.dsh/coordinate/workspaces.json`。）
 */
test('⑲ 授权清单 workspaces.json 被读句柄持有 → 仍写入（HOME 覆写隔离）', async (t) => {
  const root = makeRoot();
  const home = join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const real = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    DSH_COORDINATE_DIR: process.env.DSH_COORDINATE_DIR,
    DSH_HOME: process.env.DSH_HOME,
  };
  t.after(() => {
    for (const key of ['HOME', 'USERPROFILE', 'DSH_COORDINATE_DIR', 'DSH_HOME']) {
      if (real[key] === undefined) delete process.env[key];
      else process.env[key] = real[key];
    }
    cleanup(root);
  });
  // #233：解析优先级是 DSH_COORDINATE_DIR > DSH_HOME > HOME。本用例测的是 HOME 覆写，
  // 前两个必须让开，否则断言量到的还是宿主的真实落点。
  delete process.env.DSH_COORDINATE_DIR;
  delete process.env.DSH_HOME;
  process.env.HOME = home;
  process.env.USERPROFILE = home; // win32 上 homedir() 读 USERPROFILE，POSIX 读 HOME
  // 隔离断言放在**第一次写盘之前**：homedir() 哪天不再读 env，这条先红，
  // 而不是等 authorizeWorkspace 写完开发者真实的 ~/.dsh/coordinate/workspaces.json 才红（#207）。
  const file = join(home, '.dsh', 'coordinate', 'workspaces.json');
  assert.equal(workspacesFile(), file, '落点必须在覆写后的 home 下（没碰真实用户目录）');
  // #236：测试进程写「解析出来等于生产根」的落点前必须显式声明落点。这里声明的是刚由 HOME
  // 解析出的同一个临时目录 —— 上面的解析断言仍然先跑，`homedir()` 不读 env 时它照样先红。
  process.env.DSH_COORDINATE_DIR = join(home, '.dsh', 'coordinate');
  assert.equal(workspacesFile(), file, '显式落点与 HOME 解析结果同址');
  const wsA = join(root, 'ws-a');
  const wsB = join(root, 'ws-b');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  assert.equal((await authorizeWorkspace(wsA)).ok, true);
  assert.ok(fs.existsSync(file), '授权清单应落在覆写后的 home 下');
  const held = holdOpen(file);
  assert.equal((await authorizeWorkspace(wsB)).ok, true);
  await held;
  const written = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(written.map(workspaceKey), [workspaceKey(wsA), workspaceKey(wsB)]);
});

/**
 * ⑳ 知识包（#207）：`materializeKnowledge` 把记忆 + 规则写进副本的两处覆盖写同样走原语。
 * 这里压 memory.md —— 同一个函数的下一行就是 rules.md，同一路径。
 */
test('⑳ 知识包 memory.md 被读句柄持有 → 仍写入（走原语）', async () => {
  const root = makeRoot();
  try {
    const wt = join(root, 'wt');
    fs.mkdirSync(join(root, '.Concerto', 'memory'), { recursive: true });
    writeFileSync(join(root, '.Concerto', 'memory', 'workspace.md'), '构建：pnpm build\n', 'utf8');
    assert.equal((await materializeKnowledge({ worktree: wt, repoRoot: root })).ok, true);
    const file = join(wt, '.Concerto', 'knowledge', 'memory.md');
    const held = holdOpen(file);
    const second = await materializeKnowledge({ worktree: wt, repoRoot: root });
    await held;
    assert.equal(second.ok, true);
    assert.match(readFileSync(file, 'utf8'), /pnpm build/, '覆盖写后内容必须是新的');
  } finally { cleanup(root); }
});

/**
 * 负向对照：预算给 0 时同一冲突必须**照旧抛**。
 * 非 Windows 上 rename 越过打开句柄本来就成功，这条没有牙 —— 跳过。
 */
test('⑰ 对照：预算 0 时共享冲突照旧上抛（只有 Windows 有牙）', { skip: process.platform !== 'win32' }, async () => {
  const root = makeRoot();
  try {
    const file = join(root, 'held.json');
    writeFileSync(file, '{}', 'utf8');
    const fd = fs.openSync(file, 'r');
    try {
      await assert.rejects(writeFileAtomicAsync(file, '{"a":1}', { budgetMs: 0 }), /EPERM|EACCES|EBUSY|FS_WRITE_FAILED/);
    } finally { fs.closeSync(fd); }
  } finally { cleanup(root); }
});

/**
 * ㉔ 提交点分类（#352 审校①）：**异步**路径也一样 —— `rename` 已成功、只有读回被句柄挡住时，
 * 盘上已经是本次字节，那是「已落盘未确认」，不是「被占用、稍后重试」。归进 `WRITE_BUSY` 会把
 * `committed`/`verifyFailed` 丢掉，让调用方重放一件已经做完的写。
 * 同步侧由 `test/fs-lock.test.mjs` ⑧ 守；这条是异步侧的唯一断言。
 */
test('㉔ 异步路径：rename 成功后读回抛 EBUSY → FS_WRITE_FAILED 带 committed（不许并进 WRITE_BUSY）', async () => {
  const root = makeRoot();
  const file = join(root, 'a.json');
  const realRename = fs.renameSync;
  const realRead = fs.readFileSync;
  try {
    let renamed = false;
    fs.renameSync = (from, to, ...rest) => {
      realRename(from, to, ...rest);
      if (String(to) === file) renamed = true;
    };
    fs.readFileSync = (p, ...rest) => {
      if (renamed && String(p) === file) {
        const error = new Error('EBUSY: resource busy or locked, open');
        error.code = 'EBUSY';
        throw error;
      }
      return realRead(p, ...rest);
    };
    await assert.rejects(
      writeFileAtomicAsync(file, '{"a":1}', { budgetMs: 60 }),
      (error) => {
        assert.equal(error.code, 'FS_WRITE_FAILED', '已提交的失败不许说成可重试（WRITE_BUSY 会让人重放）');
        assert.equal(error.committed, true, 'rename 过了提交点 = 盘上已是本次字节，标记必须传出去');
        assert.equal(error.verifyFailed, true, '已提交但没确认');
        return true;
      },
    );
    fs.readFileSync = realRead;
    assert.equal(readFileSync(file, 'utf8'), '{"a":1}', '声称已提交，盘上就得真是本次写的字节');
  } finally {
    fs.renameSync = realRename;
    fs.readFileSync = realRead;
    cleanup(root);
  }
});
