// #196：TTL 是「记多久」的策略，不许决定「现在能不能操作」。
//
// 现场（本文件就是复现）：`updateMarksFile` 每次写盘都按 `at` 删过期键 —— 注册一个新会话会
// 顺手删掉 25h 前登记的活写者；`unmarkChild` / `unmarkChildren` 又把「过期」当成「没有归属」，
// 于是别单能抹掉别人过期的登记。#191 的闸上线后，前一条从「少一条记录」变成**功能失败**。
//
// A/B/C 三条都能反证：把修复改回去（写盘路径上按 at 删 / 归属校验按 at 放过）就红。
// D/E/F 钉清理通道与节流：只删「既过期、又有结算墓碑」的键，判不出死活的一律留。
import './helpers/coordinate-home.mjs'; // 必须第一行：#147 落盘目录指向本进程独占的临时目录
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, rmSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { COORDINATE_DIR } from './helpers/coordinate-home.mjs';

const {
  clearMarks, markChild, unmarkOne, sweepSettledMarks, sweepSettledMarksIfDue, appendSettledTombstone, markOf,
} = await import('../lib/session-roles.js');

const MARKS = join(COORDINATE_DIR, 'marks.json');

beforeEach(() => { clearMarks(); });

const onDisk = () => JSON.parse(readFileSync(MARKS, 'utf8'));

/** 把某条登记的 `at` 改到 25h 前：模拟「连续存活一天多、期间没有任何重写」。 */
function backdate(key) {
  const all = onDisk();
  all[key] = { ...all[key], at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() };
  writeFileSync(MARKS, JSON.stringify(all), 'utf8');
}

test('A 25h 前的活写者登记：一次无关写盘之后仍在（改回「写盘时按 at 删」→ 红）', () => {
  markChild('live-writer', { role: 'worker', issue: '101', label: 'issue:101' });
  backdate('live-writer');
  // 无关写盘：注册另一个会话，与 live-writer 毫无关系。
  markChild('fresh-writer', { role: 'worker', issue: '202', label: 'issue:202' });

  assert.ok(onDisk()['fresh-writer'], '前提：无关写盘本身要成功');
  assert.ok(onDisk()['live-writer'], '活写者的登记被无关写盘清掉了：TTL 不该在写盘路径上判死');
  // #191 的闸读的是 markOf（不是盘上有没有那个键）：过期登记必须仍能被解析出来 ——
  // 否则「键在盘上、闸却当没有登记」，写闸会按「无登记」放行或误拦。
  const resolved = markOf('live-writer');
  assert.ok(resolved, '#191 的闸解析不出这条 25h 前的登记：过期不该影响可解析性');
  assert.equal(resolved.issue, '101', '解析出来的必须是原归属，别把过期登记解析成一条空壳');
});

test('B 25h 前的登记：别单 unmarkOne 仍拒 MARK_OWNERSHIP_MISMATCH（改回「过期即放过」→ 红）', () => {
  markChild('victim', { role: 'worker', issue: '301', label: 'issue:301' });
  backdate('victim');

  let error;
  try { unmarkOne('999', 'victim'); } catch (e) { error = e; }

  assert.equal(error?.code, 'MARK_OWNERSHIP_MISMATCH', '「过期」不等于「无归属」：别单不许抹');
  assert.ok(onDisk().victim, '拒删时登记必须还在');
});

test('C 对照组：新鲜登记被别单抹除同样拒（防「把归属校验整个删掉」）', () => {
  markChild('victim-fresh', { role: 'worker', issue: '302', label: 'issue:302' });

  let error;
  try { unmarkOne('999', 'victim-fresh'); } catch (e) { error = e; }

  assert.equal(error?.code, 'MARK_OWNERSHIP_MISMATCH');
  assert.ok(onDisk()['victim-fresh'], '拒删时登记必须还在');
});

test('D 清理只删「既过期、又有结算墓碑」的键，判不出死活的一律留', () => {
  markChild('settled-old', { role: 'worker', issue: '401', label: 'issue:401' });
  markChild('unknown-old', { role: 'worker', issue: '402', label: 'issue:402' });
  backdate('settled-old');
  backdate('unknown-old');
  appendSettledTombstone('settled-old', { issue: '401' });   // 唯一能证明「死」的证据

  const res = sweepSettledMarks();

  assert.deepEqual(res.removed, ['settled-old'], '有墓碑的过期登记该清掉');
  assert.deepEqual(res.kept, ['unknown-old'], '没墓碑 = 判不出死活 = 留（宁可留脏，不许删活人）');
  assert.equal(onDisk()['settled-old'], undefined);
  assert.ok(onDisk()['unknown-old'], '判不出死活的登记必须还在盘上');
  assert.match(res.basis, /tombstone/, '回执要写清依据哪条判据清的');
});

test('E 有墓碑但没过宽限期的不清：墓碑只解决「死没死」，TTL 仍是宽限期', () => {
  markChild('settled-fresh', { role: 'worker', issue: '403', label: 'issue:403' });
  appendSettledTombstone('settled-fresh', { issue: '403' });

  const res = sweepSettledMarks();

  assert.deepEqual(res.removed, []);
  assert.ok(onDisk()['settled-fresh'], '刚结算的登记留满宽限期再清（登记要能被回滚/换绑读到）');
});

test('F 清理失败不占节流窗口：一次异常不许换一小时静默', () => {
  // 坏 JSON 不算失败（会留档后当空表继续写），所以用「路径被目录占住」造真读失败：EISDIR → 抛。
  //
  // #246：目录夹具只在自己的临时落盘根里造。在共享 `COORDINATE_DIR` 上把 marks.json 建成目录，
  // `--test-isolation=none` 下后面每个读它的用例都会 EISDIR（主干 812/812 全红）。
  const sharedDir = process.env.DSH_COORDINATE_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'cs-w196-marks-dir-'));
  try {
    rmSync(join(dir, 'marks.json'), { force: true });
    mkdirSync(join(dir, 'marks.json'));
    process.env.DSH_COORDINATE_DIR = dir;
    // #246：节流窗口 `lastAutoSweep` 是进程级的，`--test-isolation=none` 下别的文件可能刚扫过。
    // 把 now 推到 2 小时后（> 1h 窗口）保证这条用例自己「到期」，否则前提断言会先红在节流上。
    const now = Date.now() + 2 * 60 * 60 * 1000;
    const fail = () => {
      try { sweepSettledMarksIfDue({ now }); return null; } catch (e) { return e; }
    };
    const first = fail();
    const second = fail();
    assert.ok(first, '前提：读不动台账要让清理抛，而不是悄悄当空表');
    // 关键字面判据：若失败也把节流窗口推走，第二次会返回 null（「刚清过」）而不是再抛一次。
    assert.ok(second, '清理失败后下一单结算必须再试一次（lastAutoSweep 回滚），不能等满一小时');
  } finally {
    process.env.DSH_COORDINATE_DIR = sharedDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
