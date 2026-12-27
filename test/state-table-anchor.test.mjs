// #370：`STATE_ROWS` 的尾注锚从 `path:line` 改成 `path#符号`。
//
// 为什么会漂：行号锚是按某个 commit 的行号取下来的，主干一往前走就全错位 —— PR #59 第三轮 CI
// 就红在「锚都按旧行号重取完了，主干又动了」。符号锚只认「这个函数还在不在」，所以本测试钉的是：
//   1. 表里不再有行号锚（回退到行号锚即失败）；
//   2. 换树时符号区间随树走：被锚文件整体下移 n 行，解析出的定义行同量偏移、判定逐条不变；
//   3. 反证：把锚改成不存在的符号必须报「锚失效」，否则前两条等于自证；
//   4. 锚树里没有被锚文件时，必须报「文件不存在」并计 FAIL —— 不许抛，也不许静默假绿。
//
// 第 2 条的断言必须是**行号偏移**，不能只比「判定不变」：区间若仍按本仓解析（#370 审校发现的那个洞），
// 小下移（3 行）落在区间宽度内，判定照样全绿 —— 那条用例就永远不可能失败。下移 200 行同理只能
// 在「区间跟着树走」时才全绿，所以两档一起验。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { REPO, STATE_FILE, audit, checkAnchors, parseAnchors } from '../scripts/audit-state-table.mjs';

const stateText = () => readFileSync(join(REPO, STATE_FILE), 'utf8');
/** 模拟「主干在这些文件前面又长了 n 行」。 */
const pad = (text, n) => `${'\n'.repeat(n)}${text}`;
const verdicts = (checked) => checked.map((r) => r.verdict).sort();
/** `file#符号 → {line, end}`：符号锚的解析结果（用来比「偏移了多少行」）。 */
const symbolRanges = (rows) => new Map(rows.flatMap((r) => r.anchors)
  .filter((a) => a.kind === 'symbol' && !a.missing)
  .map((a) => [`${a.file}#${a.symbol}`, { line: a.line, end: a.end }]));

/** 在临时 root 里复刻「被锚文件全部下移 n 行」的现场，返回 { root, text }。 */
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

for (const shiftBy of [3, 200]) {
  test(`符号区间按传入的 root 解析：被锚文件整体下移 ${shiftBy} 行，定义行同量偏移且判定不变`, () => {
    const ref = symbolRanges(parseAnchors(stateText()));
    // 26 条**去重后**的 `file#符号`（42 条锚里有同符号被多行引用）：少一条就说明解析被削了。
    assert.ok(ref.size >= 26, `基线至少要解析出 26 条符号锚，实得 ${ref.size}`);
    const { root, text } = shiftedFixture({ shiftBy });
    try {
      const moved = symbolRanges(parseAnchors(text, { root }));
      const wrong = [...ref].filter(([key, r]) => {
        const m = moved.get(key);
        return !m || m.line !== r.line + shiftBy || m.end !== r.end + shiftBy;
      }).map(([key, r]) => `${key}（真仓 ${r.line}-${r.end} → 应 ${r.line + shiftBy}-${r.end + shiftBy}，实得 ${
        moved.has(key) ? `${moved.get(key).line}-${moved.get(key).end}` : '未解析' }）`);
      assert.deepEqual(wrong, [], '符号区间没跟着 root 树走：解析仍按本仓 → 换树后行号对不上另棵树');

      // 判定层面也要一致：区间跟着树走时，换哪棵树结果都一样（下移 200 行已超出除 #mergeWorkspace 外所有区间）。
      assert.deepEqual(verdicts(checkAnchors({ sourceText: text, root })), verdicts(checkAnchors({ sourceText: stateText() })),
        `下移 ${shiftBy} 行后判定变了：区间没跟着树走，或区间本身对内容敏感`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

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

test('锚树里没有被锚文件：报「文件不存在」计 FAIL，不抛', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'state-anchors-empty-'));
  mkdirSync(join(empty, 'lib'));
  try {
    const rows = checkAnchors({ sourceText: stateText(), root: empty });
    // 41 行表全在：一行都不许因为读不到文件而消失，也不许抛（此前 `fileLines` 回 null 后 `.slice` 崩）。
    assert.equal(rows.length, parseAnchors(stateText()).length);
    const bad = rows.filter((r) => r.verdict === '锚失效');
    assert.ok(bad.length >= 30, `空树里所有符号锚都该报锚失效，实得 ${bad.length}`);
    assert.ok(bad.every((r) => /不存在/.test(r.detail)), `detail 应点明文件不存在，实得 ${bad[0]?.detail}`);

    // 注入行形态（解析期没跑过）同样不许崩：`rows` 直给时这条分支才真的被走到。
    const injected = checkAnchors({
      root: empty,
      rows: [{ code: 'REVIEW_REQUIRED', rowLine: 1, anchors: [{ file: 'lib/concerto-gates-merge.js', symbol: 'mergeWorkspace', kind: 'symbol', line: 1, end: 2, raw: '#mergeWorkspace' }] }],
    });
    assert.equal(injected[0].verdict, '锚失效');
    assert.match(injected[0].detail, /concerto-gates-merge\.js 不存在/);

    // 体检入口也要真的用这棵树（此前 `root` 在 `audit()` 那层被丢掉 → 空树照样 ok:true 的假绿）。
    const result = await audit({ root: empty, cases: [], anchorRoot: empty, sourceText: stateText() });
    assert.equal(result.ok, false, '空锚树不可能体检通过');
    assert.equal(result.anchors.root, empty);
    assert.ok(result.anchors.failures.length >= 30, `空树的 FAIL 行应进 failures，实得 ${result.anchors.failures.length}`);

    // 连表都读不到时：大声抛带树的错，绝不退化成假绿。
    await assert.rejects(audit({ root: empty, cases: [], anchorRoot: empty }), /锚体检读不到表.*concerto-state\.js/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});
