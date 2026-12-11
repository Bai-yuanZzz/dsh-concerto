// #242：banner 只证明「文档声明了哪棵树」，不证明「数字在那棵树里对得上」。
// #239 现场：banner 诚实（按自己分支的提交取），却把 `:164-172` 写到一个 171 行的文件上 ——
// 旧判据（doc-line-ref-basis）全绿。本判据把每个引用拿到 banner 那棵树里核对：文件在不在、行号越不越界。
// ① 目标在 banner 树里能解析 → 不命中
// ② 行号越界 → 命中，证据给「那棵树里只有 N 行」
// ③ 区间越界 / 反序 → 命中
// ④ 引用的文件在那棵树里不存在 → 命中
// ⑤ 放宽后的诚实 banner「按本单提交 <sha> 取」：引用改过的文件在 head 里能解析、在 base 里不能 ——
//    判据按 banner 声明的树判，不按 main 判（#239/#241 被旧口径误判的就是这一步）
// ⑥ 反证：banner sha 不是祖先 → 旧判据照样判红（本单只放宽措辞，没放宽祖先检查）
// ⑦ `path#LNNN` 形态同样核对
// ⑧ URL 里的 #L 不算本仓引用
// ⑨ 存档文档没有 banner → 不判（不知道当时按哪棵树取）
// ⑩ 读不到树（git 跑不动）→ 纯函数报 unknown，而不是当成通过
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { BUILTIN } from '../lib/constraint-defs.js';
import { checkDocLineRefTargets } from '../lib/constraint-doc-line-ref.js';
import { checkDiff } from '../lib/constraint-engine.js';
import { GIT_STDIO } from '../lib/constraint-util.js';

const TARGET_ID = 'doc-line-ref-targets';
const BASIS_ID = 'doc-line-ref-basis';
const TARGET_PATH = 'lib/session-roles.js';

const sh = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: GIT_STDIO });

function put(dir, path, text) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text, 'utf8');
}

const lines = (n, prefix) => Array.from({ length: n }, (_, i) => `${prefix} 第 ${i + 1} 行`).join('\n') + '\n';

/**
 * base 提交里就带着目标文件（50 行）：banner 树 = base 时读得到，
 * 这样「越界」与「解析得到」两条路才能被同一条判据区分开。
 */
function makeRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-doc-target-'));
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.email', 'doctarget@example.com');
  sh(dir, 'config', 'user.name', 'doctarget');
  put(dir, TARGET_PATH, lines(50, '//'));
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'base');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, base: sh(dir, 'rev-parse', 'HEAD').trim() };
}

const hitsOf = (dir, id = TARGET_ID) => checkDiff(dir, { scope: ['**'], constraints: BUILTIN })
  .hits.filter((h) => h.id === id);

test('① 目标在 banner 树里能解析 → 不命中', (t) => {
  const { dir, base } = makeRepo(t);
  put(dir, 'docs/ok.md', `> 行号按 main \`${base.slice(0, 7)}\` 取\n\n见 \`${TARGET_PATH}:12\`。\n`);
  assert.deepEqual(hitsOf(dir), []);
});

test('② 行号越界 → 命中，证据给「只有 50 行」', (t) => {
  const { dir, base } = makeRepo(t);
  put(dir, 'docs/far.md', `> 行号按 main \`${base.slice(0, 7)}\` 取\n\n见 \`${TARGET_PATH}:164-172\`。\n`);
  const hits = hitsOf(dir);
  assert.equal(hits.length, 1, `越界要判红：${JSON.stringify(hits)}`);
  assert.match(hits[0].evidence, /out-of-range/);
  assert.match(hits[0].evidence, /只有 50 行/, `证据要点名那棵树里的行数：${hits[0].evidence}`);
});

test('③ 区间反序 / 只写单点越界 → 都命中', (t) => {
  const { dir, base } = makeRepo(t);
  const banner = `> 行号按 main \`${base.slice(0, 7)}\` 取\n\n`;
  put(dir, 'docs/rev.md', `${banner}见 \`${TARGET_PATH}:30-5\`。\n`);
  assert.equal(hitsOf(dir).length, 1, '30-5 是反序，必须判红');
  put(dir, 'docs/rev.md', `${banner}见 \`${TARGET_PATH}:51\`。\n`);
  assert.equal(hitsOf(dir).length, 1, '第 51 行在 50 行文件里不存在');
});

test('④ 引用的文件在那棵树里不存在 → 命中 unresolvable', (t) => {
  const { dir, base } = makeRepo(t);
  put(dir, 'docs/ghost.md', `> 行号按 main \`${base.slice(0, 7)}\` 取\n\n见 \`lib/nodir/nope.js:3\`。\n`);
  const hits = hitsOf(dir);
  assert.equal(hits.length, 1, `读不到的目标要判红：${JSON.stringify(hits)}`);
  assert.match(hits[0].evidence, /unresolvable/);
  assert.match(hits[0].evidence, /lib\/nodir\/nope\.js/);
});

test('⑤ 诚实 banner「按本单提交 <sha> 取」：按 banner 声明的树判，不按 main 判（#239 现场）', (t) => {
  const { dir, base } = makeRepo(t);
  // 本单把被引用的文件加长到 200 行：行 164 只在 head 上成立。
  put(dir, TARGET_PATH, lines(200, '//'));
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'grow');
  const head = sh(dir, 'rev-parse', 'HEAD').trim();
  const body = `\n见 \`${TARGET_PATH}:164-172\`。\n`;

  put(dir, 'docs/honest.md', `> 行号按本单提交 \`${head.slice(0, 7)}\` 取\n${body}`);
  assert.deepEqual(hitsOf(dir), [], '按 head 那棵树取：164-172 落在 200 行里，不该判红');
  assert.deepEqual(hitsOf(dir, BASIS_ID), [], '「按本单提交 <sha> 取」是诚实 banner，祖先检查也该放行');

  put(dir, 'docs/honest.md', `> 行号按本单改动后的树 \`${head.slice(0, 7)}\` 取\n${body}`);
  assert.deepEqual(hitsOf(dir), [], '「按本单改动后的树」同样认');

  put(dir, 'docs/honest.md', `> 行号按 main \`${base.slice(0, 7)}\` 取\n${body}`);
  const wrong = hitsOf(dir);
  assert.equal(wrong.length, 1, '写成 main 的树就该现形：164-172 在 base 的 50 行文件里不存在');
  assert.match(wrong[0].evidence, /只有 50 行/);
});

test('⑥ 反证：本单只放宽措辞，banner 仍必须是祖先', (t) => {
  const { dir, base } = makeRepo(t);
  sh(dir, 'checkout', '-q', '-b', 'later');
  sh(dir, 'commit', '-q', '--allow-empty', '-m', 'sibling');
  const sibling = sh(dir, 'rev-parse', 'HEAD').trim();
  sh(dir, 'checkout', '-q', 'main');
  sh(dir, 'reset', '-q', '--hard', base);
  put(dir, 'docs/sib.md', `> 行号按本单提交 \`${sibling.slice(0, 7)}\` 取\n\n见 \`${TARGET_PATH}:3\`。\n`);
  const hits = hitsOf(dir, BASIS_ID);
  assert.equal(hits.length, 1, `换措辞不能绕过祖先检查：${JSON.stringify(hits)}`);
  assert.match(hits[0].evidence, /祖先/);
});

test('⑦ path#LNNN 形态同样核对行号', (t) => {
  const { dir, base } = makeRepo(t);
  const banner = `> 行号按 main \`${base.slice(0, 7)}\` 取\n\n`;
  put(dir, 'docs/gh.md', `${banner}见 \`${TARGET_PATH}#L7\`。\n`);
  assert.deepEqual(hitsOf(dir), [], '第 7 行在 50 行文件里');
  put(dir, 'docs/gh.md', `${banner}见 \`${TARGET_PATH}#L99\`。\n`);
  assert.equal(hitsOf(dir).length, 1, '#L99 越界');
});

test('⑧ URL 里的 #L 不算本仓引用', (t) => {
  const { dir, base } = makeRepo(t);
  put(dir, 'docs/url.md', `> 行号按 main \`${base.slice(0, 7)}\` 取\n\n见 https://github.com/o/r/blob/main/${TARGET_PATH}#L999。\n`);
  assert.deepEqual(hitsOf(dir), [], '外链行号不是本仓引用，判它只会假红');
});

test('⑨ 存档文档没有 banner → 不判（不知道当时按哪棵树取）', (t) => {
  const { dir } = makeRepo(t);
  put(dir, 'docs/review-229-tails.md', `> **存档：以下是当时那棵树取的值**\n\n见 \`${TARGET_PATH}:999\`。\n`);
  assert.deepEqual(hitsOf(dir), [], '存档记的是当时的事实，按 head 侧判只会冤枉历史快照');
});

test('⑩ 读不到树时纯函数报 unknown（判不了 ≠ 通过）', () => {
  const files = [{ path: 'docs/x.md', text: `> 行号按本单提交 \`7028abe\` 取\n\n见 \`${TARGET_PATH}:5\`。\n` }];
  const read = () => ({ unknown: 'git show 跑不动：EPERM' });
  const [v] = checkDocLineRefTargets({ files, read }).verdicts;
  assert.equal(v.ok, false);
  assert.equal(v.unknown, true, `读不到树要标 unknown：${JSON.stringify(v)}`);
  assert.match(v.reason, /EPERM/);
});
