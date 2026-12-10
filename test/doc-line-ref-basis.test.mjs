// #235 / #237：改动文档里的 `path:line` 必须按「落地后那棵树」取 —— 必须有基准 banner，
// 且 banner 的 sha 必须是本条 head 的祖先（不是「等于 merge-base」：#235 合入主干后
// merge-base 会变成副本自己的合并提交，合法 banner 每合一次被咬一次，#229 已白跑一轮）。
// ① 引用块 banner（反引号 + 加粗、短 sha）→ 不命中（#229 的真实写法）
// ② banner 写在文中（首处引用之前没有 banner）→ 不命中（旧实现只看文首 12 行）
// ③ 无 banner → 命中，点名首处引用行；changelog.d 碎片不是豁免区
// ④ 引用块外的叙述「按 main <sha> 取」不算声明 → 命中
// ⑤ 存档文档不比对 sha：中文存档措辞、banner 指向未并入的提交都放行；都没有才命中
// ⑥ banner 不是 head 的祖先 → 命中，证据给 banner sha 与当前基线
// ⑦ banner 指向非本仓对象（0000000）→ 命中，不当成「判不了」放过
// ⑧ 仓里三类真实 banner 写法 → 纯函数全部认
// ⑨ 没有 path:line 引用的 md 不判（时间 `12:30` 不是引用）
// ⑩ 取不到 merge-base → 整轮 UNKNOWN 而不是 PASS（判不了 ≠ 通过）
// ⑪ 反证：banner 正则不容忍反引号后，① 的用例必须变红
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { BUILTIN } from '../lib/constraint-defs.js';
import { checkDiff } from '../lib/constraint-engine.js';
import { GIT_STDIO } from '../lib/constraint-util.js';
import { checkDocLineRefBasis } from '../lib/constraint-doc-line-ref.js';

const ID = 'doc-line-ref-basis';
const SRC = fileURLToPath(new URL('../lib/constraint-doc-line-ref.js', import.meta.url));

const sh = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: GIT_STDIO });

/** 真 git 仓（空基线提交）：随后写进去的 md 是未跟踪文件，在 checkDiff 里就是「新增」。 */
function makeRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-doc-basis-'));
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.email', 'docbasis@example.com');
  sh(dir, 'config', 'user.name', 'docbasis');
  sh(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(dir, path, text) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text, 'utf8');
}

/** 真跑一次 checkDiff，只取本判据的命中。 */
function basisHits(dir, opts = {}) {
  return checkDiff(dir, { scope: ['**'], constraints: BUILTIN, ...opts }).hits.filter((h) => h.id === ID);
}

const DOC = '见 `lib/session-roles.js:42`。\n';

test('① 引用块 banner（反引号 + 加粗、短 sha）→ 不命中', (t) => {
  const dir = makeRepo(t);
  const head = sh(dir, 'rev-parse', 'HEAD').trim();
  put(dir, 'docs/ok.md', `> **行号基准**：按 **main \`${head.slice(0, 7)}\`** 取\n\n${DOC}`);
  assert.deepEqual(basisHits(dir), []);
});

test('② banner 在文中（不在文首、在首处引用之后）→ 不命中', (t) => {
  const dir = makeRepo(t);
  const head = sh(dir, 'rev-parse', 'HEAD').trim();
  const filler = Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 段说明。`).join('\n');
  put(dir, 'docs/late.md', `${DOC}\n${filler}\n> 行号按 main \`${head.slice(0, 7)}\` 取\n`);
  assert.deepEqual(basisHits(dir), []);
});

test('③ 无 banner → 命中并点名首处引用行；changelog.d 碎片不是豁免区', (t) => {
  const dir = makeRepo(t);
  put(dir, 'docs/nobanner.md', `# 说明\n\n${DOC}`);
  const hits = basisHits(dir);
  assert.equal(hits.length, 1, `应命中一次：${JSON.stringify(hits)}`);
  assert.match(hits[0].evidence, /第 3 行/, `证据要给出首处引用的行号：${hits[0].evidence}`);
  assert.match(hits[0].evidence, /按 main/);

  put(dir, 'changelog.d/237.md', `- 修好了\n\n${DOC}`);
  assert.equal(basisHits(dir).length, 2, 'changelog.d 里的引用同样要 banner（#237 取消了碎片豁免）');
});

test('④ 引用块外的叙述「按 main <sha> 取」不算声明 → 命中', (t) => {
  const dir = makeRepo(t);
  const head = sh(dir, 'rev-parse', 'HEAD').trim();
  put(dir, 'docs/narrative.md', `${DOC}\n说明：这里按 main \`${head.slice(0, 7)}\` 取过旧值。\n`);
  const hits = basisHits(dir);
  assert.equal(hits.length, 1, `叙述不是基准声明：${JSON.stringify(hits)}`);
});

test('⑤ 存档文档不比对 sha：中文存档措辞 / banner 指向未并入提交都放行；都没有才命中', (t) => {
  const dir = makeRepo(t);
  put(dir, 'docs/review-229-tails.md', `> **存档：以下 \`path:line\` 是当时那棵树取的值**\n\n${DOC}`);
  assert.deepEqual(basisHits(dir), [], '写明「存档 / 当时那棵树」即通过，不需要 sha');

  put(dir, 'docs/review-229-tails.md', `> 按 main 0000000 取\n\n${DOC}`);
  assert.deepEqual(basisHits(dir), [], '存档记的是当时的事实：banner 指向未并入的提交也不拦');

  put(dir, 'docs/review-229-tails.md', DOC);
  assert.equal(basisHits(dir).length, 1, '存档不是免死金牌：既没 banner 也没存档说明一样命中');
});

test('⑥ banner 不是 head 的祖先 → 命中，证据给 banner sha 与当前基线', (t) => {
  const dir = makeRepo(t);
  put(dir, 'docs/later.md', '后来才有的文件\n');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'later');
  const later = sh(dir, 'rev-parse', 'HEAD').trim();
  // 回到第一条提交：`later` 变成「不在本条历史里」的提交，正是 #235 合入主干后冒出来的形状。
  sh(dir, 'checkout', '-q', '-b', 'feature', 'HEAD~1');
  const base = sh(dir, 'rev-parse', 'HEAD').trim();
  put(dir, 'docs/future.md', `> 按 main \`${later.slice(0, 7)}\` 取\n\n${DOC}`);
  const hits = basisHits(dir);
  assert.equal(hits.length, 1, `应命中一次：${JSON.stringify(hits)}`);
  assert.match(hits[0].evidence, new RegExp(later.slice(0, 7)), '证据要点名 banner 写的 sha');
  assert.ok(hits[0].evidence.includes(base), `证据要给当前基线：${hits[0].evidence}`);
  assert.match(hits[0].evidence, /祖先/);
});

test('⑦ banner 指向非本仓对象（0000000）→ 命中，不当成「判不了」放过', (t) => {
  const dir = makeRepo(t);
  put(dir, 'docs/fake.md', `> 按 main 0000000 取\n\n${DOC}`);
  const hits = basisHits(dir);
  assert.equal(hits.length, 1, `伪造 sha 要判红：${JSON.stringify(hits)}`);
  assert.match(hits[0].evidence, /0000000/);
});

test('⑧ 仓里三类真实 banner 写法（#229 原文）→ 纯函数全部认', () => {
  const sha = '4aba7a9';
  const files = [
    { path: 'docs/atomic-write-inventory.md', text: `一句话：范围是写盘机制的盘点。**行号基准**：按 main \`${sha}\` 取（merge #234）\n\n${DOC}` },
    { path: 'docs/issue-188-tails-report.md', text: `> 行号按 **main \`${sha}\`（merge #234）** 逐处 \`git show main:<path>\` 重取\n\n${DOC}` },
    { path: 'docs/handoff-triage.md', text: `| 状态交接 | 见上（行号按 main \`${sha}\` 取：\`lib/a.js:1\`）|\n` },
  ];
  for (const v of checkDocLineRefBasis({ files }).verdicts) {
    assert.equal(v.ok, true, `${v.path} 应认出来：${v.reason}`);
    assert.equal(v.bannerSha, sha, `${v.path} 的 banner sha 取错：${v.bannerSha}`);
  }
});

test('⑨ 没有 path:line 引用的 md 不判（时刻 12:30 不算引用）', (t) => {
  const dir = makeRepo(t);
  put(dir, 'docs/plain.md', '会议 12:30 开始，改动见 src 目录。\n');
  assert.deepEqual(basisHits(dir), []);
});

test('⑩ 取不到 merge-base → 整轮 UNKNOWN，而不是 PASS', (t) => {
  const dir = makeRepo(t);
  sh(dir, 'checkout', '-q', '--orphan', 'orphan');
  sh(dir, 'commit', '-q', '--allow-empty', '-m', 'orphan');
  sh(dir, 'checkout', '-q', 'main');
  put(dir, 'docs/x.md', DOC);
  const res = checkDiff(dir, { base: 'orphan', scope: ['**'], constraints: BUILTIN });
  assert.equal(res.verdict, 'UNKNOWN', `判不了不许静默放行：${JSON.stringify(res.hits)}`);
  assert.match(String(res.reason), new RegExp(ID), `理由要点名判据：${res.reason}`);
});

test('⑪ 反证：banner 正则不容忍反引号后，① 的用例必须变红', async (t) => {
  const original = readFileSync(SRC, 'utf8');
  const patched = original.replace(
    /const BANNER = [^\n]+;/,
    'const BANNER = /(?:^[ \\t]*>[^\\n]*?|行号[^\\n]{0,12}?)按\\s*(?:main\\s*)?([0-9a-f]{7,40})\\s*取/m;',
  );
  assert.notEqual(patched, original, '反证前提：源码里必须存在 BANNER 常量');
  const dir = mkdtempSync(join(tmpdir(), 'cs-doc-basis-proof-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const copy = join(dir, 'patched.mjs');
  writeFileSync(copy, patched, 'utf8');
  const mod = await import(pathToFileURL(copy).href);

  const files = [{ path: 'docs/ok.md', text: `> 行号按 main \`9dd8cdc\` 取\n\n${DOC}` }];
  const real = checkDocLineRefBasis({ files }).verdicts;
  const broken = mod.checkDocLineRefBasis({ files }).verdicts;
  assert.equal(real[0].ok, true, '原实现：反引号包裹的 sha 必须认出来');
  assert.equal(broken[0].ok, false, '去掉反引号容忍后必须变红 —— 否则①根本不是在测这段逻辑');
});
