// #357 列表入参的三种真实形状：真数组 / CSV 串 / **JSON 数组文本**。
//
// 为什么这是个洞：工具 schema 用 `oneOf: [array, string]`，而 DSH 侧把实参交到 execute 时
// 可能是 JSON 文本（实测 `["lib/**"]` 到手是字符串 `'["lib/**"]'`）。旧 `toList` 只认真数组
// 和逗号切分，于是整串被当成一个带 `[` `"` 的「路径」，`inScope` 永不命中：
//   · `code_constraints check scope=[...]` —— 写域内的文件被假判 `outside-write-scope` FAIL，
//     直接挡合并（今天 #355 就被假判过一轮）；
//   · `code_op set write_scope=[...]` —— 静默写成 `[]`，写域清零后该判据整条跳过（闸对越权盲掉），
//     回执照旧说「已更新」。
//
// 反证：把 `lib/constraint-util.js` 的 `toList` 改回「只认数组 + CSV」，第 2 条用例必须红；
// 把 `lib/tools-concerto-set.js` 的三个列表字段改回 `Array.isArray(x) ? x : []`，第 3 条必须红。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toList } from '../lib/constraint-util.js';
import { checkDiff } from '../lib/concerto-constraints.js';
import { setAction } from '../lib/tools-concerto-set.js';
import { prepareIssue } from '../lib/concerto-dispatch.js';
import { getIssue } from '../lib/concerto-store.js';
import { runCommand } from '../lib/runner.js';

// #396 起 write_scope / folders 只认主 Agent（根会话）：本文件验的是**入参形状**，
// 代表的是主管那次调用，所以 exec 带宿主的根会话头（无 parentSession、非 subagent 派生）。
const EXEC = { agent: { id: 'lead', session: { header: { id: 'lead', parentSession: null, origin: 'user' } } } };
const deps = { runCommand, resolveIssueDir: (d) => d, trackConcertoChild: () => {}, executorFor: () => null };

/** 临时仓：main 上 lib/x.js=1，分支上改成 2 ⇒ diff 只有 `lib/x.js` 一项。 */
async function makeRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'i357-listarg-'));
  // argv 调用，不拼 shell 字符串 —— 本仓自己的 shell-template-injection 判据认的就是这个形状。
  const git = (...argv) => execFileSync('git', ['-C', dir, ...argv], { encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '-b', 'main', dir], { encoding: 'utf8' });
  git('config', 'user.email', 'a@b.c');
  git('config', 'user.name', 'a');
  await mkdir(join(dir, 'lib'), { recursive: true });
  await writeFile(join(dir, 'lib/x.js'), 'export const a = 1;\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-q', '-b', 'issue-x');
  await writeFile(join(dir, 'lib/x.js'), 'export const a = 2;\n');
  git('add', '-A');
  git('commit', '-qm', 'change');
  return dir;
}

test('toList：真数组 / CSV / JSON 数组文本 三种形状归一，空值给空表', () => {
  assert.deepEqual(toList(['lib/**']), ['lib/**']);
  assert.deepEqual(toList('lib/**'), ['lib/**']);
  // 就是工具边界上交过来的那个形状
  assert.deepEqual(toList('["lib/**"]'), ['lib/**']);
  assert.deepEqual(toList('["lib/**","test/**"]'), ['lib/**', 'test/**']);
  assert.deepEqual(toList('lib/**,docs/**'), ['lib/**', 'docs/**']);
  assert.deepEqual(toList([' lib/** ', '']), ['lib/**']);
  assert.deepEqual(toList(undefined), []);
  // 非法 JSON 不当成数组：退回 CSV，别把一个路径整个吞掉
  assert.deepEqual(toList('[lib/**'), ['[lib/**']);
});

test('checkDiff：JSON 数组文本的 scope 与真数组等价（写域内的改动不判越界）', async () => {
  const dir = await makeRepo();
  try {
    const outsideOf = (scope) => checkDiff(dir, { scope }).hits
      .filter((h) => h.id === 'outside-write-scope').map((h) => h.path);
    // 前提：这一笔 diff 只有 lib/x.js
    assert.deepEqual(outsideOf(['lib/**']), [], '前提：真数组 scope 下 lib/x.js 在域内');
    // 就是这个形状以前会假判 FAIL
    assert.deepEqual(outsideOf('["lib/**"]'), [], 'JSON 数组文本必须与真数组同判');
    assert.deepEqual(outsideOf('["docs/**"]'), ['lib/x.js'], '反向：域外仍要判出来（不是一律放过）');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('set write_scope/declaredDeletes/folders：非数组入参真的落进台账，回执不撒谎', async () => {
  const dir = await makeRepo();
  try {
    await prepareIssue({ dir, issue: { id: '901', title: 't', body: '' }, runCommand });
    // 工具边界交过来的形状：JSON 数组文本
    const out = await setAction({
      deps, dir, exec: EXEC,
      args: { id: '901', write_scope: '["lib/**","test/**"]', declaredDeletes: '["docs/old.md"]', folders: '["lib"]' },
    });
    assert.match(out.report ?? '', /已更新 issue #901/, JSON.stringify(out));
    const row = await getIssue(dir, '901');
    assert.deepEqual(row.write_scope, ['lib/**', 'test/**'], '回执说已更新 ⇒ 台账必须有这值（#357 之前这里是 []）');
    assert.deepEqual(row.declaredDeletes, ['docs/old.md']);
    assert.deepEqual(row.folders, ['lib']);

    // CSV 串同样算数
    await setAction({ deps, dir, exec: EXEC, args: { id: '901', write_scope: 'lib/**' } });
    assert.deepEqual((await getIssue(dir, '901')).write_scope, ['lib/**']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('set write_scope：有内容却归一化后为空 ⇒ 拒写（不许静默清空写域）', async () => {
  const dir = await makeRepo();
  try {
    await prepareIssue({ dir, issue: { id: '902', title: 't', body: '' }, runCommand });
    await setAction({ deps, dir, exec: EXEC, args: { id: '902', write_scope: ['lib/**'] } });
    const out = await setAction({ deps, dir, exec: EXEC, args: { id: '902', write_scope: '[]' } });
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.code, 'WRITE_SCOPE_EMPTY');
    assert.doesNotMatch(out.report ?? '', /已更新/, '被拒就不许说已更新');
    assert.deepEqual((await getIssue(dir, '902')).write_scope, ['lib/**'], '原写域必须原样留着');

    // 显式清空是允许的（那是用户的意思，不是归一化丢的）
    await setAction({ deps, dir, exec: EXEC, args: { id: '902', write_scope: [] } });
    assert.deepEqual((await getIssue(dir, '902')).write_scope, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
