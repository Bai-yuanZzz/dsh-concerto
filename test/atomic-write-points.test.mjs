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

import { upsertIssue, appendProgress, getIssue } from '../lib/studio-store.js';
import { saveIndex, indexPath } from '../lib/studio-workspace.js';
import { fill, kbDir } from '../lib/kb.js';
import { saveBindings, loadBindings } from '../lib/remote-store.js';
import { saveGithub, loadGithub } from '../lib/studio-github-config.js';
import { saveWatch, loadWatch } from '../lib/studio-watch.js';
import { writeLive, livePath } from '../lib/studio-live.js';

const HOLD_MS = 150;
const makeRoot = () => mkdtempSync(join(tmpdir(), 'cs-atomic-'));
const cleanup = (dir) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* Windows 偶发占用 */ } };

/** 拿一个真读句柄并保持 HOLD_MS；返回的 promise 在句柄关掉后落定。 */
function holdOpen(file) {
  const fd = fs.openSync(file, 'r');
  return new Promise((resolve) => {
    setTimeout(() => { try { fs.closeSync(fd); } catch { /* 已被清掉也无所谓 */ } resolve(); }, HOLD_MS);
  });
}

test('① 台账：实体文件被读句柄持有 → 进度仍写入（不落成 recovery）', async () => {
  const root = makeRoot();
  try {
    await upsertIssue(root, { id: '7', title: 'held', status: 'READY' });
    const dir = join(root, '.coordinate', 'issues');
    const entity = fs.readdirSync(dir).filter((n) => n.endsWith('.json') && n !== '_meta.json')[0];
    assert.ok(entity, '台账实体文件应已落盘');
    const held = holdOpen(join(dir, entity));
    await appendProgress(root, '7', '目标被持有也写得进去');
    await held;
    const issue = await getIssue(root, '7');
    assert.match(JSON.stringify(issue.progress), /目标被持有也写得进去/);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.recovery-')), [], '预算内不该走 recovery 兜底');
  } finally { cleanup(root); }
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
    const file = join(root, '.coordinate', 'bindings.json');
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
    const file = join(root, '.coordinate', 'github.json');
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
    const file = join(root, '.coordinate', 'watch.json');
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
