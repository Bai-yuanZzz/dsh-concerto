// #235：改动文档里的 `path:line` 必须按「落地后那棵树」取 —— banner 存在，且 sha = merge-base。
// 来历：#229 的文档按 aa3f28b 取全部正确，#233 合进 main 后 lib/session-roles.js 整段 +3，
// 同一批数字一落地就错。规则层写了「按哪棵树取」，但全靠人记得住；记不住就由闸问一句。
// ① banner = merge-base（短 sha 前缀派）→ 不命中
// ② banner sha 落后 → 命中，且证据同时给出 banner sha 与期望 sha（只报一个没法定位是哪个错了）
// ③ 无 banner → 命中，点名首处引用行
// ④ 存档文档（docs/review-*.md）只要求 banner 存在、不比对 sha；没有 banner 照样命中
// ⑤ 没有 path:line 引用的 md 不判（时间 `12:30` 不是引用，不误伤）
// ⑥ 反证：把源码里的 sha 比对短路掉，②的用例必须变绿 —— 证明这条用例真的靠那段逻辑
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

/** 真跑一次 checkDiff，只取本判据的命中；期望 sha 由引擎自己从 merge-base 现算。 */
function basisHits(dir) {
  return checkDiff(dir, { scope: ['**'], constraints: BUILTIN }).hits.filter((h) => h.id === ID);
}

const DOC = '见 `lib/session-roles.js:42`。\n';

test('① banner = merge-base（短 sha 前缀）→ 不命中', (t) => {
  const dir = makeRepo(t);
  const head = sh(dir, 'rev-parse', 'HEAD').trim();
  put(dir, 'docs/ok.md', `> 按 main ${head.slice(0, 7)} 取\n\n${DOC}`);
  assert.deepEqual(basisHits(dir), []);
});

test('② banner sha 落后于 merge-base → 命中，证据里两个 sha 都在', (t) => {
  const dir = makeRepo(t);
  const head = sh(dir, 'rev-parse', 'HEAD').trim();
  put(dir, 'docs/stale.md', `> 按 main 0000000 取\n\n${DOC}`);
  const hits = basisHits(dir);
  assert.equal(hits.length, 1, `应命中一次：${JSON.stringify(hits)}`);
  assert.equal(hits[0].path, 'docs/stale.md');
  assert.match(hits[0].evidence, /0000000/, '证据要点名 banner 写的 sha');
  assert.ok(hits[0].evidence.includes(head), `证据要点名期望 sha（merge-base）：${hits[0].evidence}`);
});

test('③ 没有基准 banner → 命中，点名首处引用行', (t) => {
  const dir = makeRepo(t);
  put(dir, 'docs/nobanner.md', `# 说明\n\n${DOC}`);
  const hits = basisHits(dir);
  assert.equal(hits.length, 1, `应命中一次：${JSON.stringify(hits)}`);
  assert.match(hits[0].evidence, /第 3 行/, `证据要给出首处引用的行号：${hits[0].evidence}`);
  assert.match(hits[0].evidence, /按 main/);
});

test('④ 存档文档只要求 banner 存在：sha 落后也放行，没 banner 仍命中', (t) => {
  const dir = makeRepo(t);
  put(dir, 'docs/review-229-tails.md', `> 按 aa3f28b 取\n\n${DOC}`);
  assert.deepEqual(basisHits(dir), [], '存档文档记的是当时的事实，sha 落后才对');
  put(dir, 'docs/review-229-tails.md', DOC);
  assert.equal(basisHits(dir).length, 1, '存档不是免死金牌：没有 banner 一样命中');
});

test('⑤ 没有 path:line 引用的 md 不判（时刻 12:30 不算引用）', (t) => {
  const dir = makeRepo(t);
  put(dir, 'docs/plain.md', '会议 12:30 开始，改动见 src 目录。\n');
  assert.deepEqual(basisHits(dir), []);
});

test('⑥ 反证：短路 sha 比对后，落后的 banner 必须变绿', async (t) => {
  const original = readFileSync(SRC, 'utf8');
  const patched = original.replace('if (!sameSha(bannerSha, base)) {', 'if (false) {');
  assert.notEqual(patched, original, '反证前提：源码里必须存在 sha 比对分支（改了它就失效）');
  const dir = mkdtempSync(join(tmpdir(), 'cs-doc-basis-proof-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const copy = join(dir, 'patched.mjs');
  writeFileSync(copy, patched, 'utf8');
  const mod = await import(pathToFileURL(copy).href);

  const files = [{ path: 'docs/stale.md', text: `> 按 main 0000000 取\n\n${DOC}` }];
  const baseSha = '9dd8cdc8741731f910f9f5bff461f3d705bed9ec';
  const real = checkDocLineRefBasis({ files, baseSha }).verdicts.filter((v) => !v.ok);
  const broken = mod.checkDocLineRefBasis({ files, baseSha }).verdicts.filter((v) => !v.ok);
  assert.equal(real.length, 1, '原实现：落后的 banner 必须判红');
  assert.equal(broken.length, 0, '把 sha 比对短路掉以后必须变绿 —— 否则②根本不是在测这段逻辑');
});
