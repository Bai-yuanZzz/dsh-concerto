/**
 * 出厂规则身份快照（#101）：把 10 条出厂规则的 `{id → 规范化正文}` 冻在这里。
 *
 * 为什么冻结：id 是身份契约——写入用户 rules.json 后，`factoryId` 就绑着这一条。改 id 等于
 * 让已装用户看到「旧条目残留 + 新条目被补入」；改正文而不迁移，用户手里的旧措辞永远不更新。
 * 所以任何一侧的改动都必须是一次显式决定，而不是顺手改绿测试。
 *
 * 快照红了怎么办（按顺序想）：
 *   1. 先判断改动类型：改的是 id 还是正文，还是增/删了条目？
 *   2. 改 id：等同「新造一条规则」，已装用户会重复。除非确认旧 id 从未发布，否则不要改。
 *   3. 改正文：已装用户仍留着旧措辞（ensure 按 id 认已有，不会覆盖）。要迁移就在报告里写明
 *      迁移方案；不迁移就把旧措辞残留当作已知上限写进 CHANGELOG。
 *   4. 增/删条目：新增 id 即可；删除等于对已装用户「消失」（不会复活，也不需要禁用名单）。
 *   5. 最后一才改下面的 EXPECTED——它是这次显式决定的记录，不是让它变绿的手段。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ensureFactoryRules, loadFactoryRules } from '../lib/concerto-factory-rules.js';
import { addRule, loadRules, removeRule, rulesPath, writeJsonAtomic } from '../lib/concerto-rules.js';

// 逐条硬编码：id → 出厂文件里的规范化正文（loadFactoryRules 会压平空白，这里写的就是压平后的样子）。
const EXPECTED = [
  {
    id: 'fix-root-mechanism',
    text: '修 bug 必须堵在机制上：先定位让洞存在的机制再改，禁止在症状处叠加特判或后置校验；只做表面处理要在报告里写明根源方案。',
  },
  {
    id: 'resolve-before-prefix',
    text: '路径判定先 resolve + normalize 再比较，锚点显式（前缀补分隔符）；否则 `a/../b`、大小写与尾斜杠差异会把合法写入误判成越界。',
  },
  {
    id: 'flatten-evidence-args',
    text: '证据日志的入参必须压平（单个 JSON 字符串），字段不可由调用方覆盖；日志里证明不了的事不要写进结论。',
  },
  {
    id: 'diff-shared-fields',
    text: '改共享函数或导出前逐字段对照旧实现与全部调用点，丢字段 = 静默降级；新增字段要同步所有写盘点。',
  },
  {
    id: 'anchor-shell-template',
    text: '拼进命令、正则或 shell 的参数必须先锚定或转义（单号用 ^…$，路径加引号），否则 #6 会撞 #60–#69。',
  },
  {
    id: 'real-exec-boundary',
    text: '改动闸/校验的实现，必须走真实执行边界（新进程/新 shell）验证再断言；同进程序内自测只证明旧模块还活着。',
  },
  {
    id: 'sweep-dead-selfrefs',
    text: '删文件的单要同单扫一遍「谁还在自称可跑」：CHANGELOG、README 自测说明会变成指向不存在文件的死命令。',
  },
  {
    id: 'report-on-disk',
    text: '审查/排查报告必须当场落盘（docs/ 或台账），只发会话会被压缩丢失。',
  },
  {
    id: 'lesson-declare-home',
    text: '经验条目必须声明归宿：@gate:<判据 id> 或 @nongate:<为什么机器判不了>；没有归宿的经验等于没落闸。',
  },
  {
    id: 'grep-ledger-writers',
    text: '引入「读台账字段做查表」的归因前，先 grep 该字段的全部写入方，确认写进去的是码而不是自由文本。',
  },
];

test('出厂规则 id → 正文快照：改 id、改正文、增删条目都必须显式更新本表', () => {
  const actual = loadFactoryRules().map((r) => ({ id: r.id, text: r.text }));
  assert.equal(actual.length, EXPECTED.length, '出厂条目数变了；确认是显式增删后再更新 EXPECTED');
  const actualById = new Map(actual.map((r) => [r.id, r.text]));
  for (const want of EXPECTED) {
    assert.ok(actualById.has(want.id), `出厂规则 id 变了或丢了：${want.id}`);
    assert.equal(actualById.get(want.id), want.text, `出厂规则正文变了（id=${want.id}）：已装用户的旧措辞不会自动迁移`);
  }
});

test('删除侧看身份不看 source：同文补盖 factoryId 的 chat 规则删掉后不复活', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'cs-factory-snapshot-'));
  try {
    const factory = loadFactoryRules();
    const target = factory[0];
    // 用户先手写一条同文规则（source=chat）；迁移层会给它补盖 factoryId，但不改 source。
    assert.equal((await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: target.text, source: 'chat' })).ok, true);
    assert.equal((await ensureFactoryRules(ws)).stamped, 1);
    const mine = loadRules(ws).rules.find((r) => r.factoryId === target.id);
    assert.equal(mine.source, 'chat', '补盖身份不改 source');

    assert.equal((await removeRule(ws, mine.id)).ok, true);
    assert.deepEqual(loadRules(ws).disabledFactoryRules, [target.id], '按身份记账，不看 source');
    assert.equal((await ensureFactoryRules(ws)).added, 0, '删掉的同文规则不许复活');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('已知上限：source=factory 但无 factoryId 的条目删除不记账，出厂正文会被补回（不是特性）', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'cs-factory-noid-'));
  try {
    const target = loadFactoryRules()[0];
    // #95 时代的老数据形态：来源是出厂，但身份没盖过（正文被用户改写过，信息已丢）。
    assert.equal((await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: target.text, source: 'factory' })).ok, true);
    const old = loadRules(ws).rules.find((r) => r.text === target.text);
    assert.equal(old.factoryId, undefined, '构造的就是没有 factoryId 的老条目');

    assert.equal((await removeRule(ws, old.id)).ok, true);
    assert.deepEqual(loadRules(ws).disabledFactoryRules ?? [], [], '无法归因就不记账——这是上限');
    (await ensureFactoryRules(ws));
    assert.ok(loadRules(ws).rules.some((r) => r.factoryId === target.id), '没有禁用键，出厂正文下次启动会被补回');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('坏数据：factoryId 不是字符串时删除不抛错，收敛成字符串键记账', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'cs-factory-badid-'));
  try {
    const target = loadFactoryRules()[0];
    // 外部工具手写进来的坏数据：source 是 factory，factoryId 却是数字。loadRules 不校验类型。
    (await writeJsonAtomic(rulesPath(ws), {
      version: 1,
      rules: [{ id: 'r1', text: target.text, source: 'factory', factoryId: 123 }],
      disabledFactoryRules: [],
    }));
    const res = (await removeRule(ws, 'r1'));
    assert.equal(res.ok, true, '坏 factoryId 不能让整条删除抛 TypeError');
    assert.deepEqual(loadRules(ws).disabledFactoryRules, ['123'], 'String() 收敛成键，不是静默跳过');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});
