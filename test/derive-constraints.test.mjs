import test from 'node:test';
import assert from 'node:assert/strict';
import { extractFindings, normalizeConstraint, deriveConstraints } from '../scripts/derive-constraints.mjs';

const LEVELS = ['high', 'mid', 'low'];

test('① 三种报告形态各抽得到', () => {
  const report = [
    '四条发现：',
    '1. **中** 判据咬自己的测试夹具：`test/constraints-injection.test.mjs:86` 的样例行',
    '- **高** `lib/concerto-tool-gate.js:50-51` `resolveTarget` 对绝对路径原样返回',
    '| 高 | `lib/tools.js:1777` | messenger 的 dir 是项目查询词 |',
  ].join('\n');
  const got = extractFindings(report);
  assert.equal(got.length, 3);
  assert.deepEqual(got.map((f) => f.level), ['mid', 'high', 'high']);
  assert.match(got[2].text, /messenger/);
});

test('② 同一条发现不同行号 → 同一 key', () => {
  const a = normalizeConstraint('`lib/tools.js:12` 的 dir 参数是查询词');
  const b = normalizeConstraint('`lib/tools.js:99-120` 的 dir 参数是查询词');
  assert.equal(a.key, b.key);
  assert.equal(a.statement, b.statement);
  assert.match(a.statement, /lib\/…/);
});

test('③ count 排序（count 相同按 high）', () => {
  const issue = (id, lines) => ({ id, review: { report: lines.join('\n') } });
  const issues = [
    issue('1', ['- **高** 只在单 #1 出现的问题']),
    issue('2', ['- **中** 两次出现的问题']),
    issue('3', ['- **中** 两次出现的问题']),
    issue('4', ['- **高** 同为一次但高危']),
  ];
  const { candidates } = deriveConstraints(issues);
  assert.equal(candidates[0].count, 2);
  assert.equal(candidates[1].levels.high, 1);
  assert.equal(candidates[2].levels.high, 1);
});

test('④ 抽不到的行跳过不报错', () => {
  assert.deepEqual(extractFindings('## 问题\n普通叙述一行\n| 严重度 | 文件:行 |\n```\n- 无序项没有级别\n'), []);
  assert.deepEqual(extractFindings(undefined), []);
});

test('⑤ 没 review.report 的单不崩', () => {
  const { candidates, findings } = deriveConstraints([
    { id: '1' },
    { id: '2', review: {} },
    { id: '3', review: { report: '- **低** 有级别的一条' } },
  ]);
  assert.equal(findings, 1);
  assert.equal(candidates.length, 1);
  assert.deepEqual(candidates[0].evidence, ['3']);
});

test('归一化：抹 sha / 单号 / 长反引号', () => {
  const { statement } = normalizeConstraint('见 #67 提交 42537eac66 的 `some very long inline expression here`');
  assert.match(statement, /#<单号>/);
  assert.match(statement, /<sha>/);
  assert.match(statement, /X/);
  assert.ok(!LEVELS.includes(statement));
});

test('超过 60 字符截断加 …', () => {
  const { statement } = normalizeConstraint('一'.repeat(80));
  assert.equal(Array.from(statement).length, 61);
  assert.ok(statement.endsWith('…'));
});
