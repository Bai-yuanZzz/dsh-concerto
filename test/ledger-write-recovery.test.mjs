/**
 * #149 台账写回撞瞬时 EPERM 无补偿。
 *
 * 根源：`renameSync` 返回不代表文件已就位（EPERM 可以发生在 rename 之后、内容没写全的时候），
 * 而旧实现既不复核也不重试，更不留档 —— git 已合、台账停在 REVIEW 的分叉只能手工补。
 *
 * 用例直接打写口 `upsertIssue`（saveIssues 的唯一调用者），mock `fs.renameSync`
 * （studio-store 走 `import fs from 'node:fs'`，是同一份模块对象，改属性即可生效），不需要真磁盘权限。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { upsertIssue, getIssue } from '../lib/studio-store.js';

const origRename = fs.renameSync;

function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'ledger-write-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** 按顺序悬上 renameSync 的替身；调用次数超出队列时回落真实现。 */
function stubRename(t, behaviours) {
  let i = 0;
  fs.renameSync = (from, to) => {
    const behave = behaviours[i];
    i += 1;
    if (typeof behave === 'function') return behave(from, to);
    return origRename(from, to);
  };
  t.after(() => { fs.renameSync = origRename; });
}

const eperm = () => { const e = new Error('EPERM: operation not permitted, rename'); e.code = 'EPERM'; throw e; };
const recoveryFiles = (root) => readdirSync(join(root, '.coordinate')).filter((f) => f.includes('.recovery-'));

test('① 抛一次 EPERM → 退避后重试成功，无 recovery 文件', async (t) => {
  const root = makeRoot(t);
  fs.mkdirSync(join(root, '.coordinate'), { recursive: true });
  stubRename(t, [eperm]);
  await upsertIssue(root, { id: '7', title: '撞一次 EPERM' });
  const row = await getIssue(root, '7');
  assert.equal(row?.title, '撞一次 EPERM', '重试之后台账真的落地了');
  assert.deepEqual(recoveryFiles(root), [], '成功路径不留 recovery 文件');
});

test('② 共享冲突整段预算不散 → 抛 LEDGER_WRITE_FAILED，recovery 文件可解析且含待写 id', async (t) => {
  const root = makeRoot(t);
  fs.mkdirSync(join(root, '.coordinate'), { recursive: true });
  // #203：撞两次 EPERM 不再等于放弃 —— 原语会让出事件循环、在预算内一直重试（那正是 #199/#203 的修复）。
  // 「写不进去」只剩一种形状：整段预算都解不开。所以这里让 rename 从头到尾抛 EPERM。
  fs.renameSync = eperm;
  t.after(() => { fs.renameSync = origRename; });
  const error = await upsertIssue(root, { id: '8', title: '共享冲突一直不散' }).then(
    () => { throw new Error('应当失败，却当成成功返回了'); },
    (e) => e,
  );
  assert.equal(error.code, 'LEDGER_WRITE_FAILED', '必须给出结构化失败，不能当成功');
  assert.ok(error.recoveryPath, '错误里要带 recoveryPath');
  const text = readFileSync(error.recoveryPath, 'utf8');
  const parsed = JSON.parse(text);
  // #163：recovery 现在存的是**没落地的那一个实体文件**（一实体一文件），不再是整表 wrapper。
  assert.equal(String(parsed.id), '8', 'recovery 里存的是待写的实体内容');
});

test('③ 正常路径 → ok，且不留 recovery 文件', async (t) => {
  const root = makeRoot(t);
  const saved = await upsertIssue(root, { id: '9', title: '正常写' });
  assert.equal(saved?.id, '9');
  assert.deepEqual(recoveryFiles(root), [], '正常路径不留 recovery 文件');
});

test('④ rename 返回了但文件是空的（复核失败）→ 同样抛错并落 recovery', async (t) => {
  const root = makeRoot(t);
  fs.mkdirSync(join(root, '.coordinate'), { recursive: true });
  // rename 真做完了，却把目标写成空文件：模拟「rename 返回 ≠ 内容已就位」。
  const renameThenTruncate = (from, to) => { origRename(from, to); writeFileSync(to, ''); };
  stubRename(t, [renameThenTruncate, renameThenTruncate]);
  const error = await upsertIssue(root, { id: '10', title: '复核必须抓得到空文件' }).then(
    () => { throw new Error('复核没抓住空文件，等于没复核'); },
    (e) => e,
  );
  assert.equal(error.code, 'LEDGER_WRITE_FAILED');
  assert.match(String(error.reason), /读回校验失败|为空/, `失败原因要说清是复核没过：${error.reason}`);
  const parsed = JSON.parse(readFileSync(error.recoveryPath, 'utf8'));
  assert.equal(String(parsed.id), '10');
});
