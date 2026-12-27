// #370：`STATE_ROWS` 的尾注锚从 `path:line` 改成 `path#符号`。
//
// 为什么会漂：行号锚是按某个 commit 的行号取下来的，主干一往前走就全错位 —— PR #59 第三轮 CI
// 就红在「锚都按旧行号重取完了，主干又动了」。符号锚只认「这个函数还在不在」，所以本测试钉两件事：
//   1. 表里不再有行号锚（回退到行号锚即失败）；
//   2. 把被锚文件整体下移 3 行（模拟主干往前长），判定结果一个字不变。
// 第 3 条是反证：把锚改成不存在的符号必须报「锚失效」，否则前两条等于自证。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { REPO, STATE_FILE, checkAnchors, parseAnchors } from '../scripts/audit-state-table.mjs';

const stateText = () => readFileSync(join(REPO, STATE_FILE), 'utf8');
/** 模拟「主干在这些文件前面又长了 n 行」。 */
const pad = (text, n) => `${'\n'.repeat(n)}${text}`;
const verdicts = (checked) => checked.map((r) => r.verdict).sort();

/** 在临时 root 里复刻「被锚文件全部下移 n 行」的现场，返回 { root, sourceText }。 */
function shiftedFixture({ shiftBy = 3, breakSymbol = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'state-anchors-'));
  mkdirSync(join(root, 'lib'));
  let text = pad(stateText(), shiftBy);
  const files = [...new Set(parseAnchors(text).flatMap((r) => r.anchors.map((a) => a.file)))];
  for (const file of files) writeFileSync(join(root, file), pad(readFileSync(join(REPO, file), 'utf8'), shiftBy));
  if (breakSymbol) {
    assert.ok(text.includes(`#${breakSymbol}`), `夹具前提：表里确实有这个锚 ${breakSymbol}`);
    text = text.replace(`#${breakSymbol}`, '#noSuchSymbolInRepo');
  }
  return { root, text, files };
}

test('STATE_ROWS 里不再有行号锚：全是 path#符号', () => {
  const rows = parseAnchors(stateText());
  const lineAnchors = rows.flatMap((r) => r.anchors).filter((a) => a.kind !== 'symbol');
  assert.deepEqual(lineAnchors.map((a) => `${a.file}:${a.line}`), []);
  // 带码的行必须都有锚（无码行本来就可以没有）
  const noAnchor = rows.filter((r) => r.code !== null && !r.anchors.length).map((r) => `${r.rowLine}:${r.code}`);
  assert.deepEqual(noAnchor, []);
});

test('锚漂移免疫：被锚文件整体下移 3 行，判定与原现场逐条相同', () => {
  const { root, text } = shiftedFixture();
  try {
    assert.ok(!checkAnchors({ sourceText: text, root }).some((r) => r.verdict === '锚失效'));
    assert.deepEqual(verdicts(checkAnchors({ sourceText: text, root })), verdicts(checkAnchors()));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('不是自证：锚改成不存在的符号必须报锚失效', () => {
  const sample = parseAnchors(stateText())
    .flatMap((r) => r.anchors)
    .find((a) => a.kind === 'symbol' && !a.missing);
  assert.ok(sample, '表里至少有一个能解析的符号锚');
  const { root, text } = shiftedFixture({ shiftBy: 0, breakSymbol: sample.symbol });
  try {
    const broken = checkAnchors({ sourceText: text, root }).filter((r) => r.verdict === '锚失效');
    assert.equal(broken.length, 1);
    assert.match(broken[0].detail, /noSuchSymbolInRepo/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
