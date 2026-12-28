/**
 * #149 台账写回撞瞬时 EPERM 无补偿。
 *
 * 根源：`renameSync` 返回不代表文件已就位（EPERM 可以发生在 rename 之后、内容没写全的时候），
 * 而旧实现既不复核也不重试，更不留档 —— git 已合、台账停在 REVIEW 的分叉只能手工补。
 *
 * 用例直接打写口 `upsertIssue`（saveIssues 的唯一调用者），mock `fs.renameSync`
 * （concerto-store 走 `import fs from 'node:fs'`，是同一份模块对象，改属性即可生效），不需要真磁盘权限。
 */
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { upsertIssue, getIssue } from '../lib/concerto-store.js';
import { describeLedgerFailure } from '../lib/concerto-dispatch.js';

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
// 实体文件在 `.Concerto/issues/` 下（#163 一实体一文件），recovery 落在同目录；老布局退回 `.Concerto/`。
const recoveryFiles = (root) => {
  const dir = join(root, '.Concerto', 'issues');
  const base = fs.existsSync(dir) ? dir : join(root, '.Concerto');
  return readdirSync(base).filter((f) => f.includes('.recovery-')).map((f) => join(base, f));
};

test('① 抛一次 EPERM → 退避后重试成功，无 recovery 文件', async (t) => {
  const root = makeRoot(t);
  fs.mkdirSync(join(root, '.Concerto'), { recursive: true });
  stubRename(t, [eperm]);
  await upsertIssue(root, { id: '7', title: '撞一次 EPERM' });
  const row = await getIssue(root, '7');
  assert.equal(row?.title, '撞一次 EPERM', '重试之后台账真的落地了');
  assert.deepEqual(recoveryFiles(root), [], '成功路径不留 recovery 文件');
});

test('② 共享冲突整段预算不散 → 抛 WRITE_BUSY（可重试），不留 recovery 文件（#352）', async (t) => {
  const root = makeRoot(t);
  fs.mkdirSync(join(root, '.Concerto'), { recursive: true });
  // #203：撞两次 EPERM 不再等于放弃 —— 原语会让出事件循环、在预算内一直重试（那正是 #199/#203 的修复）。
  // #352：整段预算都解不开时，含义是「目标被别人占着」，不是「写不进去」—— 出口必须是可重试的
  // `WRITE_BUSY`，不落 recovery、不翻 `LEDGER_WRITE_FAILED`（否则合并侧会去人肉捡一个重试就成的文件）。
  // 这里让 rename 从头到尾抛 EPERM（默认预算 2000ms，指数退避到 200ms 封顶）。
  fs.renameSync = eperm;
  t.after(() => { fs.renameSync = origRename; });
  const error = await upsertIssue(root, { id: '8', title: '共享冲突一直不散' }).then(
    () => { throw new Error('应当失败，却当成成功返回了'); },
    (e) => e,
  );
  assert.equal(error.code, 'WRITE_BUSY', '占用未解除 = 可重试，不能冒充写坏');
  assert.equal(error.retryable, true);
  assert.equal(error.recoveryPath, undefined, '可重试的占用不落 recovery（那是「写不进去」的留档）');
  assert.deepEqual(recoveryFiles(root), [], '磁盘上也不许出现 recovery 文件');
  assert.equal(fs.existsSync(join(root, '.Concerto', 'issues', '8.json')), false, '没落地就是没落地');
});

test('⑤ 非共享冲突（ENOSPC）→ 照旧 LEDGER_WRITE_FAILED + recovery 留档（#352 的另一半出口）', async (t) => {
  const root = makeRoot(t);
  const realWrite = fs.writeFileSync;
  // 只打原子写自己的 tmp 落盘（`<file>.<pid>.<ts>.tmp`），别误伤台账布局/恢复文件那几笔写。
  fs.writeFileSync = (file, ...rest) => {
    if (!String(file).endsWith('.tmp')) return realWrite(file, ...rest);
    const e = new Error('ENOSPC: no space left on device, write');
    e.code = 'ENOSPC';
    throw e;
  };
  t.after(() => { fs.writeFileSync = realWrite; });
  const error = await upsertIssue(root, { id: '11', title: '盘满' }).then(
    () => { throw new Error('应当失败，却当成成功返回了'); },
    (e) => e,
  );
  assert.equal(error.code, 'LEDGER_WRITE_FAILED', '真写不进去要给硬失败，不能伪装成可重试');
  assert.match(String(error.reason), /ENOSPC/, `失败原因要带原始 errno：${error.reason}`);
  const recovery = recoveryFiles(root);
  assert.equal(recovery.length >= 1, true, '写不进去要留档，别让待写内容凭空消失');
  const parsed = JSON.parse(readFileSync(recovery[0], 'utf8'));
  assert.equal(String(parsed.id), '11', 'recovery 里存的是待写的实体内容');
});

test('⑤b 写阶段 EACCES（同一个 errno、不同阶段）→ 硬失败 + recovery，不许当「占用」无限重试（#352 审校①）', async (t) => {
  const root = makeRoot(t);
  const realWrite = fs.writeFileSync;
  let renameCalls = 0;
  fs.writeFileSync = (file, ...rest) => {
    if (!String(file).endsWith('.tmp')) return realWrite(file, ...rest);
    const e = new Error('EACCES: permission denied, open');
    e.code = 'EACCES';
    throw e;
  };
  t.after(() => { fs.writeFileSync = realWrite; });
  stubRename(t, [() => { renameCalls += 1; }]);
  const started = Date.now();
  const error = await upsertIssue(root, { id: '12', title: '写阶段被拒' }).then(
    () => { throw new Error('应当失败，却当成成功返回了'); },
    (e) => e,
  );
  // 分类绑阶段：写 tmp 阶段的 EACCES 是**权限持久拒绝**（目标文件根本没被碰），
  // 与 rename 阶段的 EACCES（目标被别的句柄占着）含义相反 —— 不许进 WRITE_BUSY。
  assert.equal(error.code, 'LEDGER_WRITE_FAILED', `写阶段权限拒绝要给硬失败：${error.code}`);
  assert.match(String(error.reason), /EACCES/, `原因要带原始 errno：${error.reason}`);
  assert.notEqual(error.retryable, true, '硬失败不许带可重试信号');
  assert.equal(renameCalls, 0, '写到 tmp 就失败了，根本没走到 rename');
  assert.ok(Date.now() - started < 1000, `不许陪跑 2000ms 的占用预算（实际 ${Date.now() - started}ms）`);
  const recovery = recoveryFiles(root);
  assert.equal(recovery.length >= 1, true, '写不进去要留档，别让待写内容凭空消失');
  assert.equal(String(JSON.parse(readFileSync(recovery[0], 'utf8')).id), '12', 'recovery 里存的是待写内容');
});

test('③ 正常路径 → ok，且不留 recovery 文件', async (t) => {
  const root = makeRoot(t);
  const saved = await upsertIssue(root, { id: '9', title: '正常写' });
  assert.equal(saved?.id, '9');
  assert.deepEqual(recoveryFiles(root), [], '正常路径不留 recovery 文件');
});

test('④ rename 返回了但文件是空的（复核失败）→ 同样抛错并落 recovery', async (t) => {
  const root = makeRoot(t);
  fs.mkdirSync(join(root, '.Concerto'), { recursive: true });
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

/**
 * ⑥ 回执层的 code 分流（#352 审校②）：`landed.ledgerFailed` 的处置指令只有一个来源，
 * 两种失败必须给出**互斥**指令 —— WRITE_BUSY 不产生 recovery 文件，让人去「并回」就是错的；
 * 反过来硬失败留了档，说「稍后重跑即可」会让人白跑一遍。
 */
test('⑥ 台账失败回执按 code 分流：WRITE_BUSY 可重试且不提 recovery，硬失败才指 recovery', () => {
  const busy = describeLedgerFailure({ code: 'WRITE_BUSY', recoveryPath: '' });
  assert.equal(busy.code, 'WRITE_BUSY', '可重试的 code 必须原样传到回执，不许被抹平成硬失败');
  assert.equal(busy.retryable, true, '机器可读的重试信号要在最外层');
  assert.equal(busy.recoveryPath, undefined, '占用没留档，就别给出一个 recoveryPath');
  assert.doesNotMatch(busy.text, /recovery/i, `WRITE_BUSY 的回执不许提 recovery（那会让人去找一个不存在的文件）：${busy.text}`);

  const hard = describeLedgerFailure({ code: 'LEDGER_WRITE_FAILED', recoveryPath: '/tmp/9.json.recovery-1' });
  assert.equal(hard.code, 'LEDGER_WRITE_FAILED');
  assert.equal(hard.retryable, undefined, '硬失败不许带可重试信号');
  assert.equal(hard.recoveryPath, '/tmp/9.json.recovery-1');
  assert.match(hard.text, /recovery/, '硬失败确实留了档，回执要指出来');
  assert.doesNotMatch(hard.text, /稍后重跑/, '硬失败让人「稍后重跑」是白跑一遍');

  // 其它台账失败码（锁超时/并发冲突）同样走硬失败档，别漏成「可重试」。
  for (const code of ['LEDGER_LOCK_TIMEOUT', 'LEDGER_WRITE_CONFLICT']) {
    assert.equal(describeLedgerFailure({ code }).code, 'LEDGER_WRITE_FAILED', `${code} 仍按硬失败处理`);
  }
});

/**
 * ⑦ 出口不许在回执层重新硬编码（#352 审校②的经验条目）：新增错误码的单最容易漏掉的就是
 * 「最外层把 code 写死回旧码」。这里直接读源码守 —— 两处消费方都必须走 describeLedgerFailure。
 */
test('⑦ 回执层不再硬编码 LEDGER_WRITE_FAILED（自动合并与 code_merge 两处都得按 code 分流）', () => {
  for (const file of ['../lib/tools-merge.js', '../lib/index.js']) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /code:\s*'LEDGER_WRITE_FAILED'/, `${file} 又把 code 硬编码回去了，新码会被抹平`);
  }
});
