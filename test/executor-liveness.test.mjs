// #169：判活不许复用「可复用」集合。
// DSH 宿主读 continuable 目录时**不激活会话**，已结束的 continuable 子会话仍留在目录里，
// 运行中的也在里面 —— 所以「在 durable 里」既证不了活也证不了死。
// 钉住三态只认两种证据：运行集里有 → alive；在**被判会话自己的**父目录里而运行集里没有 → dead；
// 其余（目录读不到、没有 parentId、id 不在该目录）一律 unknown，绝不兜成 dead 或 alive。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDshExecutor, makeCliExecutor, childLiveness, sweepStaleLiveness } from '../lib/executor.js';

const PARENT = { id: 'p-169' };

/** 宿主替身：agents.get 只会对给定 id 返回句柄；listDescendants 只认给定父会话。 */
function host({ live = [], kids = {}, throwOn = null } = {}) {
  const liveSet = new Set(live);
  return {
    agents: { get: (id) => (liveSet.has(String(id)) ? { agent: { id: String(id) } } : undefined) },
    subagents: {
      startActivation: async () => ({}),
      listDescendants: async (parentId) => {
        if (throwOn && String(parentId) === String(throwOn)) throw new Error('目录读不动');
        return kids[String(parentId)] ?? [];
      },
    },
  };
}

function dsh(opts) {
  const h = host(opts);
  return makeDshExecutor({ subagents: h.subagents, agents: h.agents, parent: PARENT });
}

test('durable 里有、运行集里没有 → dead（不是 alive，那是 #169 的病根）', async () => {
  const ex = dsh({ kids: { 'p-169': [{ id: 'c-169-dead', mode: 'continuable', depth: 1 }] } });
  // 先让 durable 缓存填满（旧实现就是拿它当 alive）。
  await ex.list();
  assert.equal(ex.isLive('c-169-dead'), true, 'isLive 仍按可复用处理（reuse/send 路径自己的判据）');
  assert.equal(await ex.liveness('c-169-dead', { parentId: 'p-169' }), 'dead');
});

test('运行集里有 → alive（主证，不看目录）', async () => {
  const ex = dsh({ live: ['c-169-alive'], kids: {} });
  assert.equal(await ex.liveness('c-169-alive', { parentId: 'p-169' }), 'alive');
  assert.equal(await ex.liveness('c-169-alive'), 'alive', 'alive 不需要 parentId');
});

test('没有 parentId → unknown（判不了，不许拿调用方父会话去凑）', async () => {
  const ex = dsh({ kids: { 'p-169': [{ id: 'c-169-dead', mode: 'continuable', depth: 1 }] } });
  assert.equal(await ex.liveness('c-169-dead'), 'unknown');
});

test('id 不在被判父会话目录里 → unknown（不是它家的，就没有死证）', async () => {
  const ex = dsh({ kids: { 'p-169': [], 'p-other': [{ id: 'c-169-elsewhere', mode: 'continuable', depth: 1 }] } });
  assert.equal(await ex.liveness('c-169-elsewhere', { parentId: 'p-169' }), 'unknown');
});

test('目录读失败 → unknown（探测故障不是死证）', async () => {
  const ex = dsh({ throwOn: 'p-169' });
  assert.equal(await ex.liveness('c-169-x', { parentId: 'p-169' }), 'unknown');
});

test('非 continuable 的同名条目不算死证', async () => {
  const ex = dsh({ kids: { 'p-169': [{ id: 'c-169-run', mode: 'live', depth: 1 }] } });
  assert.equal(await ex.liveness('c-169-run', { parentId: 'p-169' }), 'unknown');
});

test('CLI 执行器：没见过结束事件的 id → unknown（不是 dead）', async () => {
  // 这里也钉住「对象字面量里重复 key」——#169 改的过程中 makeCliExecutor 里留过两份
  // liveness，后一份（almost dead）静默盖掉前一份，重复 key 不报错，只有断言能发现。
  const ex = makeCliExecutor({ command: 'node' });
  assert.equal(await ex.liveness('c-169-never-started'), 'unknown');
  assert.equal(await ex.liveness(''), 'dead', '空 id 仍是 dead');
  assert.equal(await ex.liveness('c-169-never-started', { parentId: 'p' }), 'unknown', 'CLI 版没有目录可查，opts 不影响');
});

test('childLiveness 把 opts 透传给执行器；执行器没有 liveness → unknown（不是死）', async () => {
  const seen = [];
  const ex = { liveness: async (key, opts) => { seen.push([key, opts]); return 'unknown'; } };
  assert.equal(await childLiveness(ex, 'c-169', { parentId: 'p-own' }), 'unknown');
  assert.deepEqual(seen, [['c-169', { parentId: 'p-own' }]]);
  assert.equal(await childLiveness({}, 'c-169'), 'unknown');
  assert.equal(await childLiveness(ex, ''), 'dead', '空 id 仍是 dead');
});

// #252：demo() 以前不给 heartbeatRoot，startBeat(cwd) 里 cwd 为空的两次 start 就把心跳
// 落到 process.cwd() —— 在仓库根跑 `node lib/executor.js` 一次就在真仓
// `.Concerto/runtime/` 留下一个 live-cli-*.json（内容 sid:'same'，仓里已积 77 个）。
// 这里走真实执行边界（新进程 + 临时 cwd）钉住落点：真跑过 demo，且 cwd 下一份都不许有。
test('#252：自检式跑法不写 cwd 的 .Concerto/runtime —— 新进程跑 node lib/executor.js', async () => {
  const { execFile } = await import('node:child_process');
  const { mkdtemp, mkdir, readdir, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const cwd = await mkdtemp(join(tmpdir(), 'cs-252-demo-'));
  // 子进程也会登记会话 → 台账必须指到临时目录；NODE_TEST_CONTEXT 会被子进程继承，
  // 生产落点会被守卫拒（PRODUCTION_WRITE_REFUSED），与本单无关。
  const coord = await mkdtemp(join(tmpdir(), 'cs-252-coord-'));
  // 预建 runtime 只是给下面的 readdir 一个可读目录；写盘不依赖它 ——
  // `writeFileAtomic` 自建父目录（lib/fs-lock.js:327，按 #274 合并后的树取），真正的缺陷是不传 cwd。
  await mkdir(join(cwd, '.Concerto', 'runtime'), { recursive: true });
  try {
    const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'executor.js');
    const stdout = await new Promise((resolve, reject) => {
      const env = { ...process.env, DSH_COORDINATE_DIR: coord };
      execFile(process.execPath, [script], { cwd, env, timeout: 180000, encoding: 'utf8' }, (error, out, err) => {
        if (error) reject(new Error(`executor demo 失败：${err || out || error.message}`));
        else resolve(String(out));
      });
    });
    assert.ok(stdout.includes('executor: demo OK'), '子进程真的跑完了 demo（否则「没文件」不算证据）');
    assert.deepEqual(await readdir(join(cwd, '.Concerto', 'runtime')), [], '自检不得在 cwd 里留下心跳文件');
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(coord, { recursive: true, force: true });
  }
});

test('#252：显式 heartbeatRoot 决定心跳落点，cwd 只当子进程目录', async () => {
  const { mkdtemp, mkdir, readFile, readdir, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { EventEmitter } = await import('node:events');
  const { LIVE_DIR, liveFile } = await import('../lib/session-classify.js');
  const beat = await mkdtemp(join(tmpdir(), 'cs-252-beat-'));
  const cwd = await mkdtemp(join(tmpdir(), 'cs-252-cwd-'));
  await mkdir(join(cwd, LIVE_DIR), { recursive: true });
  try {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { write() { return true; }, end() {} };
    child.kill = () => {};
    const ex = makeCliExecutor({ command: 'x', spawnFn: () => child, heartbeatRoot: beat });
    await ex.start({ childId: 'beat-1', prompt: 'x', cwd });
    ex.stop('beat-1'); // 顺手收掉心跳定时器，免得它跟测试进程一起活着
    const body = JSON.parse(await readFile(join(beat, LIVE_DIR, liveFile('cli')), 'utf8'));
    assert.deepEqual(body.live.map((it) => it.sid), ['beat-1'], '心跳落在 heartbeatRoot');
    assert.deepEqual(await readdir(join(cwd, LIVE_DIR)), [], 'cwd 那份不写');
  } finally {
    await rm(beat, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test('#252：启动清理只删 >7 天的 live-*.json（按 mtime，不解析内容，墓碑不碰）', async () => {
  const { mkdtemp, mkdir, writeFile, utimes, readdir, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'cs-252-sweep-'));
  const dir = join(root, '.Concerto', 'runtime');
  await mkdir(dir, { recursive: true });
  const stale = join(dir, 'live-cli-1-111.json');
  const fresh = join(dir, 'live-cli-2-222.json');
  const tombstone = join(dir, 'settled-notes.jsonl');
  await writeFile(stale, '{"live":[],"gone":[{"sid":"same","parentId":"","at":1}]}');
  await writeFile(fresh, '{"live":[],"gone":[]}');
  await writeFile(tombstone, '');
  const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  await utimes(stale, eightDaysAgo, eightDaysAgo);
  await utimes(tombstone, eightDaysAgo, eightDaysAgo);
  try {
    const swept = sweepStaleLiveness({ dirs: [root, root, join(root, 'no-such-dir')] });
    assert.deepEqual(swept.removed, [stale], '只删过期心跳（重复 root 去重，缺目录不算错）');
    assert.equal(swept.kept, 1, '新鲜的那个留下');
    assert.deepEqual((await readdir(dir)).sort(), ['live-cli-2-222.json', 'settled-notes.jsonl'],
      '墓碑与非心跳文件一个都不许碰');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
