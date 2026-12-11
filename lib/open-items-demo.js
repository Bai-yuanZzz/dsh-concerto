/**
 * dsh-agent-team-autonomy / open-items-demo —— studio-open-items 的自检（自
 * lib/studio-open-items.js 拆出，纯搬家，零行为变化）。
 *
 * 自检：node lib/studio-open-items.js （demo 模块按 argv[1] 自触发，照旧可跑）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  openPath, openConfigPath, DEFAULT_INTERVAL_HOURS,
  readOpen, readOpenConfig, readArchive,
  writeOpen, checkOpenItems, readOpenCheckSync,
  verifyOpenItem, clearOpenItem, verifyAndClearOpenItem, openHeartbeatLines,
} from './studio-open-items.js';
import { runProbe, evaluateProbes, decorateRows, summarizeOpen } from './open-items-probe.js';

async function demo() {
  const assert = (cond, msg) => { if (!cond) throw new Error(`studio-open-items demo FAIL: ${msg}`); };
  const { mkdtemp, rm, mkdir, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');

  const root = await mkdtemp(join(tmpdir(), 'cs-open-'));
  try {
    await mkdir(join(root, '.coordinate'), { recursive: true });
    const now = Date.parse('2026-12-03T10:00:00Z');
    const marker = join(root, 'marker.txt');
    const file = join(root, 'hash.txt');
    await writeFile(file, 'hello', 'utf8');

    // 真 git 仓：A → B；分支上的 C 不是 HEAD 的祖先。
    const repo = join(root, 'dsh-agent-team-autonomy');
    await mkdir(repo, { recursive: true });
    const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
    // 输出落文件再读：stdio:'pipe' 在受限沙箱里会 EPERM，写 fd 不会。
    const { openSync } = await import('node:fs');
    const revParse = (rev) => {
      const out = join(root, 'rev.txt');
      execFileSync('git', ['-C', repo, 'rev-parse', rev], { stdio: ['ignore', openSync(out, 'w'), 'ignore'] });
      return readFileSync(out, 'utf8').trim();
    };
    git(['init', '-q']);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'A']);
    const shaA = revParse('HEAD');
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'B']);
    git(['checkout', '-q', '-b', 'side']);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'C']);
    const shaC = revParse('HEAD');
    git(['checkout', '-q', '-']);

    const hashNow = runProbe({ kind: 'hash', path: 'hash.txt' }, root).value;
    const weekAgo = new Date(now - 8 * 24 * 3600_000).toISOString();
    const items = [
      { seq: 1, key: 'path-flip', title: '标记文件出现', probe: { kind: 'path', path: 'marker.txt' }, snapshot: { value: 'absent' } },
      { seq: 2, key: 'hash-stable', title: '文件没动', probe: { kind: 'hash', path: 'hash.txt' }, snapshot: { value: hashNow } },
      { seq: 3, key: 'git-yes', title: 'A 已在 HEAD', probe: { kind: 'git-contains', repo: 'dsh-agent-team-autonomy', sha: shaA }, snapshot: { value: 'no' } },
      { seq: 4, key: 'git-no', title: 'C 不在 HEAD', probe: { kind: 'git-contains', repo: 'dsh-agent-team-autonomy', sha: shaC }, snapshot: { value: 'yes' } },
      { seq: 5, key: 'git-absent', title: '仓没了', probe: { kind: 'git-contains', repo: 'no-such-repo', sha: shaA }, snapshot: { value: 'yes' } },
      { seq: 6, key: 'pure-sign', title: '纯签字', detail: '无 probe', probe: null, snapshot: null, verifiedAt: weekAgo },
      { seq: 7, key: 'old', title: '复核过期', probe: { kind: 'path', path: 'marker.txt' }, snapshot: { value: 'absent' }, verifiedAt: weekAgo },
    ];
    await writeOpen(root, { items });
    await writeFile(marker, 'here', 'utf8');
    // probe 调用计数只覆盖真正带 probe + 基线的条目。
    const probed = items.filter((it) => it.probe && it.snapshot).length;

    // ① probe 三种取值（changed / unchanged / unverifiable）
    const byKey = Object.fromEntries(evaluateProbes(items, { root }).map((row) => [row.key, row]));
    assert(byKey['path-flip'].state === 'changed', 'path absent→present 判 changed');
    assert(byKey['hash-stable'].state === 'unchanged', 'hash 未变判 unchanged');
    assert(byKey['git-yes'].value === 'yes' && byKey['git-yes'].state === 'changed', 'git-contains yes');
    assert(byKey['git-no'].value === 'no' && byKey['git-no'].state === 'changed', 'git-contains no');
    assert(byKey['git-absent'].state === 'unverifiable', 'repo 找不到 → unverifiable');
    assert(byKey['pure-sign'].state === 'unverifiable', '无 probe → unverifiable');

    // ①b 三档：从没核过 ≠ 挂太久（否则新加一条待办就恒报，违反「白天别老被拉起」）。
    const fresh = decorateRows(items, null, now);
    assert(fresh.find((row) => row.key === 'path-flip').neverVerified, '从没核过 → neverVerified');
    assert(!fresh.find((row) => row.key === 'path-flip').stale, '从没核过不算 stale');
    assert(fresh.find((row) => row.key === 'old').stale && !fresh.find((row) => row.key === 'old').neverVerified, '核过但过期才算 stale');
    assert(fresh.find((row) => row.key === 'pure-sign').stale, '签过字但过期也算 stale');
    assert(summarizeOpen(fresh).stale === items.filter((it) => it.verifiedAt).length
      && summarizeOpen(fresh).neverVerified === items.filter((it) => !it.verifiedAt).length, '摘要分开计数');

    // ② 间隔：未到 → probe 零调用；到了 → 真跑（仓里有 RUNNING 单也照跑，不再按忙跳过）。
    let calls = 0;
    const stub = (probe) => { calls += 1; return runProbe(probe, root); };
    const running = [{ id: '9', status: 'RUNNING', openRef: { seq: 1, key: 'path-flip', part: '后端' } }];
    const first = await checkOpenItems(root, { now, probe: stub, issues: running });
    assert(first.ran && calls === probed, `首次该跑全部 probe（实际 ${calls}）`);
    assert(first.rows.find((row) => row.key === 'path-flip').state === 'changed', '首跑即 changed');
    assert(first.rows.find((row) => row.key === 'old').stale, 'verifiedAt 超 7 天 → stale');
    assert(readOpen(root).checkedAt === new Date(now).toISOString(), 'checkedAt 落盘');
    assert(first.rows.length === items.length, 'unverifiable 不划掉');

    calls = 0;
    const cached = await checkOpenItems(root, { now: now + 2 * 3600_000, probe: stub, issues: running });
    assert(!cached.ran && calls === 0, `间隔未到要跳过（实际跑了 ${calls}）`);
    assert(cached.rows.find((row) => row.key === 'path-flip').state === 'changed', '缓存结果照用');

    calls = 0;
    const expired = await checkOpenItems(root, { now: now + 7 * 3600_000, probe: stub, issues: running });
    assert(expired.ran && calls === probed, '超 6 小时要真跑（有 RUNNING 单也跑）');
    assert(readOpen(root).checkedAt === new Date(now + 7 * 3600_000).toISOString(), 'checkedAt 刷新');

    // ③ 变了之后看台账：单全 DONE → readyToClear；有单在飞 → inProgress；没单 → noIssue。
    const linkOfRows = async (issues) => {
      const r = await checkOpenItems(root, { now: now + 13 * 3600_000, probe: stub, issues, force: true });
      return Object.fromEntries(r.rows.map((row) => [row.key, row.link]));
    };
    const links = await linkOfRows([{ id: '9', status: 'DONE', openRef: { seq: 1, key: 'path-flip', part: '后端' } }]);
    assert(links['path-flip'] === 'readyToClear', '单全 DONE → readyToClear（不自动清）');
    assert(readOpen(root).items.some((it) => it.key === 'path-flip'), 'readyToClear 也不自动从 open.json 清掉');
    const flying = await linkOfRows([
      { id: '9', status: 'DONE', openRef: { key: 'git-yes' } },
      { id: '10', status: 'RUNNING', openRef: { key: 'git-yes' } },
    ]);
    assert(flying['git-yes'] === 'inProgress', '还有单在飞 → inProgress');
    assert(!flying['hash-stable'], 'unchanged 不带 link（没变就不看台账）');
    const noIssueLinks = await linkOfRows([]);
    assert(noIssueLinks['git-no'] === 'noIssue', '一条单都没有 → noIssue');

    // ④ 配置：intervalHours 可改，坏值回落常量，enabled=false 整趟跳过。
    const { writeFile: wf } = await import('node:fs/promises');
    await wf(openConfigPath(root), JSON.stringify({ intervalHours: 12 }), 'utf8');
    assert(readOpenConfig(root).intervalMs === 12 * 3600_000, 'config 生效');
    calls = 0;
    const throttled = await checkOpenItems(root, { now: now + 18 * 3600_000, probe: stub });
    assert(!throttled.ran && calls === 0, '12h 间隔未到仍跳过');
    await wf(openConfigPath(root), '{bad json', 'utf8');
    assert(readOpenConfig(root).intervalHours === DEFAULT_INTERVAL_HOURS, '坏配置回落 6 小时');
    await wf(openConfigPath(root), JSON.stringify({ enabled: false }), 'utf8');
    calls = 0;
    const off = await checkOpenItems(root, { now: now + 48 * 3600_000, probe: stub, force: true });
    assert(!off.ran && calls === 0 && off.enabled === false, 'enabled:false 一个 probe 都不跑');
    await rm(openConfigPath(root), { force: true });

    // ⑤ 清除：Agent 未验过直接清 → 拒；用户验过 → 进 archive、open.json 里消失。
    const refuse = await clearOpenItem(root, 'path-flip', { by: 'agent' });
    assert(!refuse.ok && refuse.code === 'NOT_VERIFIED', '没验过就清要拒（机器/Agent 无权清）');
    assert(readOpen(root).items.some((it) => it.key === 'path-flip'), '被拒时条目还在');
    const verified = await verifyOpenItem(root, 'path-flip', { by: 'user', now });
    assert(verified.ok && verified.item.verifiedAt === new Date(now).toISOString(), '用户验过要记 verifiedAt');
    const cleared = await verifyAndClearOpenItem(root, 'path-flip', { by: 'user', now });
    assert(cleared.ok, '验过后可清');
    assert(!readOpen(root).items.some((it) => it.key === 'path-flip'), '清除后 open.json 里消失');
    const archived = readArchive(root);
    assert(archived.length === 1 && archived[0].key === 'path-flip' && archived[0].clearedBy === 'user', '清除留痕进 open-archive.json');
    assert((await clearOpenItem(root, 'nope')).code === 'NOT_FOUND', '清不存在的条目要报 NOT_FOUND');

    // ⑥ 心跳行：先去重再截断（重叠的 key 不该把后面的挤掉）。
    const mk = (key, extra) => ({ seq: 0, key, title: key, state: 'changed', link: '', verifiedAt: '', stale: false, ...extra });
    const overlapRows = [
      mk('a'), mk('b'), mk('c', { stale: true }), mk('d', { state: 'unchanged', stale: true }),
    ];
    const overlapLines = openHeartbeatLines(overlapRows);
    assert(overlapLines[1].includes('d'), '先去重再截断：d 不该被 c 的重复挤掉: ' + overlapLines[1]);
    assert(overlapLines[1].split('：')[1].trim().split(/\s+/).length === 4, '去重后正好 4 个 key');
    const readyRows = [mk('ship-it', { seq: 3, link: 'readyToClear' })];
    const readyLines = openHeartbeatLines(readyRows);
    assert(readyLines.some((line) => line.includes('#3') && line.includes('ship-it') && line.includes('面板点一下清理')), 'readyToClear 提醒用户去面板点: ' + readyLines.join(' | '));
    assert(openHeartbeatLines([]).length === 0, '空表无行');
    assert(openHeartbeatLines([mk('ok', { state: 'unchanged' })]).length === 0, '全安静无行');

    // ⑦ 视图 / 只读缓存
    const view = readOpenCheckSync(root, now);
    assert(view.total === readOpen(root).items.length, 'total 是 open.json 现有条目数');
    assert(view.readyToClear >= 0, 'readyToClear 计数在');
    const bare = await mkdtemp(join(tmpdir(), 'cs-open-bare-'));
    assert(readOpenCheckSync(bare).total === 0, '无 open.json → 空视图');
    assert(readOpenConfig(bare).intervalHours === DEFAULT_INTERVAL_HOURS, '无配置 → 默认 6 小时');
    await rm(bare, { recursive: true, force: true });

    // ⑧ 重复 key：只留第一条，后者不覆盖前者的比对结果（results 以 key 为唯一键）。
    const dupRoot = await mkdtemp(join(tmpdir(), 'cs-open-dup-'));
    try {
      await mkdir(join(dupRoot, '.coordinate'), { recursive: true });
      await writeOpen(dupRoot, {
        items: [
          { seq: 1, key: 'dup', title: '第一条', probe: { kind: 'path', path: 'x.txt' }, snapshot: { value: 'absent' } },
          { seq: 2, key: 'dup', title: '第二条', probe: { kind: 'path', path: 'x.txt' }, snapshot: { value: 'present' } },
        ],
      });
      await writeFile(join(dupRoot, 'x.txt'), 'y', 'utf8');
      const kept = readOpen(dupRoot).items;
      assert(kept.length === 1 && kept[0].seq === 1 && kept[0].title === '第一条', '重复 key 保留第一条: ' + JSON.stringify(kept));
      const dup = await checkOpenItems(dupRoot, { now });
      assert(dup.rows.length === 1 && dup.rows[0].state === 'changed', '重复 key 时前者结果不被 cover（present vs absent = changed）');
    } finally {
      await rm(dupRoot, { recursive: true, force: true });
    }

    // ⑩ 未约定字段原样保留（#43）：手写 doneAt/doneBy/extraNote → 跑一次机器比对后仍在盘上。
    await wf(openPath(root), JSON.stringify({
      items: [{
        seq: '2', key: ' keep-me ', title: '手写扩展字段',
        doneAt: '2026-12-01T00:00:00Z', doneBy: 'user', extraNote: { why: '手写' },
        probe: { kind: 'path', path: 'marker.txt' }, snapshot: { value: 'absent', note: '基线' },
      }],
    }), 'utf8');
    const extrasRun = await checkOpenItems(root, { now, force: true });
    assert(extrasRun.rows.length === 1 && extrasRun.rows[0].key === 'keep-me', '手写条目要读得出来');
    const onDisk = JSON.parse(readFileSync(openPath(root), 'utf8')).items[0];
    assert(onDisk.doneAt === '2026-12-01T00:00:00Z' && onDisk.doneBy === 'user', '心跳回写后 doneAt/doneBy 不该丢: ' + JSON.stringify(onDisk));
    assert(onDisk.extraNote?.why === '手写', '任意扩展字段原样保留');
    assert(onDisk.snapshot.note === '基线', 'snapshot 里的扩展字段也保留');
    assert(onDisk.seq === 2 && onDisk.key === 'keep-me', '已知字段仍归一（seq 转数字、key 去空格）');

    // ⑨ 坏文件不炸
    await wf(openPath(root), '{bad json', 'utf8');
    assert(readOpen(root).items.length === 0 && (await checkOpenItems(root, { now })).rows.length === 0, '坏文件当空表');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  console.log('studio-open-items: demo OK');
}

if (process.argv[1]
  && /open-items(-demo)?\.js$/.test(process.argv[1].replace(/\\/g, '/'))) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
