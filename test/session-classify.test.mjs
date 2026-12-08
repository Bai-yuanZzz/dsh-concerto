// test/session-classify.test.mjs — #172 状态机 A 的运行时断言（§14.1 三行顺序 + E4 污染 + 入口收敛）
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BOOT_ID, DEFAULT_FRESH_MS, LIVE_DIR, MARK_READ_ALLOWED, classify, liveFile,
} from '../lib/session-classify.js';

const blind = { kind: 'cli', async liveness() { return 'unknown'; } };
const now = 1_700_000_000_000;

async function scene(live = {}, { boot } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'classify-'));
  await mkdir(join(root, LIVE_DIR), { recursive: true });
  await mkdir(join(root, '.coordinate'), { recursive: true });
  const file = liveFile('cli', boot ?? BOOT_ID);
  await writeFile(join(root, LIVE_DIR, file), JSON.stringify({ at: now, ...live }));
  return root;
}

test('§14.1 三行顺序：live 新鲜 → LIVE；gone 新鲜 → DEAD；两者都没有（崩溃）→ UNKNOWN', async () => {
  const root = await scene({
    live: [{ sid: 'cli-alive', parentId: '', at: now }],
    gone: [{ sid: 'cli-settled', parentId: 'p-1', at: now }],
  });
  assert.equal((await classify(blind, 'cli-alive', { root, now })).verdict, 'alive');
  assert.equal((await classify(blind, 'cli-settled', { root, now })).verdict, 'dead');
  // 反例：进程崩了没来得及写 gone —— 缺失不是死亡证据，自动路径不许回收
  assert.equal((await classify(blind, 'cli-crashed', { root, now })).verdict, 'unknown');
});

test('gone 与 E1 同口径：过期的 gone 记录降 UNKNOWN，不判死', async () => {
  const root = await scene({ gone: [{ sid: 'cli-settled', parentId: 'p-1', at: now }] });
  assert.equal((await classify(blind, 'cli-settled', { root, now: now + DEFAULT_FRESH_MS + 1 })).verdict, 'unknown');
});

test('bootId 运行时断言：别的进程（含伪造）的 live 文件不作证据，记 E4 且仍是 UNKNOWN', async () => {
  const root = await scene({ live: [{ sid: 'cli-forged', parentId: '', at: now }] }, { boot: 'boot-from-another-process' });
  const hit = await classify(blind, 'cli-forged', { root, now });
  assert.equal(hit.verdict, 'unknown', '伪造文件里的 sid 不许把 UNKNOWN 抬成 alive');
  assert.equal(hit.evidence.code, 'E4');
});

test('入口收敛：判活只有一个读口（classify），读 marks 只许白名单模块', async () => {
  const libDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib');
  const offenders = [];
  for (const name of await readdir(libDir)) {
    if (!name.endsWith('.js')) continue;
    const text = await readFile(join(libDir, name), 'utf8');
    if (name !== 'session-classify.js' && name !== 'executor.js' && /childLiveness\s*\(/.test(text)) {
      offenders.push(`${name}:childLiveness`);
    }
    if (/readMarksFile\s*\(/.test(text) && !MARK_READ_ALLOWED[name]) offenders.push(`${name}:readMarksFile`);
  }
  assert.deepEqual(offenders, [], `绕过 classify() 直接判活：${offenders.join('、')}`);
});
