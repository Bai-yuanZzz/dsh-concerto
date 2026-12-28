/**
 * #139 CHANGELOG 碎片化。
 *
 * 判据 `changelog-fragment-only`：真仓真 git（不 mock git），
 * 碎片脚本：真目录真文件（mkdtemp），断言排序 / 移动 / 原内容不丢。
 *
 * 取舍（任务书第 3 条）：判据 def 的 ctx 里只有 dir / base / head，**没有提交 subject**，
 * 所以 subject 由判据自己现问 `git log -1 --format=%s`。问不到时降级 WARN 而不是放行
 * （用例 ④ 直接给一个不存在的 dir，让 git 真的失败，验证降级路径而不是假装通过）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDiff } from '../lib/constraint-engine.js';
import { BUILTIN } from '../lib/constraint-defs.js';
import { CHANGELOG_DEFS } from '../lib/constraint-defs-changelog.js';
import { collectFragments, release } from '../scripts/changelog-release.mjs';

const GIT_STDIO = ['ignore', 'pipe', 'pipe'];
const ID = 'changelog-fragment-only';

function sh(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: GIT_STDIO });
}

function put(dir, path, text) {
  const full = join(dir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
}

function commit(dir, message) {
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', message);
}

/** main 上有基线 + CHANGELOG.md，切出 issue-139 分支在上面干活（base 显式给 main）。
 *  mainRelease=true 时主干 tip 是一条 `chore(release): …`（复现「分支起点就是发版提交」）。 */
function makeRepo(t, { mainRelease = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'changelog-frag-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.name', 't');
  sh(dir, 'config', 'user.email', 't@local');
  sh(dir, 'config', 'commit.gpgsign', 'false');
  put(dir, 'CHANGELOG.md', '# Changelog\n\n## [Unreleased]\n\n### Fixed\n- #1：旧条目\n');
  commit(dir, 'base');
  if (mainRelease) {
    put(dir, 'CHANGELOG.md', '# Changelog\n\n## 2026-12-07\n- #1：发版\n\n## [Unreleased]\n\n### Fixed\n- #1：旧条目\n');
    commit(dir, 'chore(release): 2026-12-07');
  }
  sh(dir, 'checkout', '-q', '-b', 'issue-139');
  return dir;
}

function check(dir, opts = {}) {
  return checkDiff(dir, { base: 'main', scope: ['**'], constraints: BUILTIN, ...opts });
}

const ours = (result) => result.hits.filter((h) => h.id === ID);

test('① 只写 changelog.d/<id>.md → 判据不命中（PASS）', (t) => {
  const dir = makeRepo(t);
  put(dir, 'changelog.d/139.md', '- #139：碎片化\n');
  commit(dir, 'feat(#139): 只加碎片');
  const result = check(dir);
  assert.deepEqual(ours(result), [], `不应命中：${JSON.stringify(result.hits)}`);
});

test('② 同时往 CHANGELOG.md 顶部追加一行（普通提交）→ 判据 FAIL', (t) => {
  const dir = makeRepo(t);
  put(dir, 'changelog.d/139.md', '- #139：碎片化\n');
  const changelog = readFileSync(join(dir, 'CHANGELOG.md'), 'utf8');
  put(dir, 'CHANGELOG.md', changelog.replace('## [Unreleased]', '## [Unreleased]\n- #139：抢同一行\n'));
  commit(dir, 'fix(#139): 顺手改 CHANGELOG');
  const result = check(dir, { head: 'HEAD' });
  const hits = ours(result);
  // 一次插入可能被 git 拆成多条 + 行（换行处），所以断言「至少一条、全在 CHANGELOG.md」。
  assert.ok(hits.length >= 1, `应命中：${JSON.stringify(result.hits)}`);
  assert.ok(hits.every((h) => h.path === 'CHANGELOG.md'));
  assert.ok(hits.every((h) => h.level === 'FAIL'));
  assert.match(hits[0].evidence, /changelog\.d/);
  assert.equal(result.verdict, 'FAIL');
});

test('③ 发版提交（subject 为 chore(release): …、head 明确、工作区干净）→ 放行', (t) => {
  const dir = makeRepo(t);
  const changelog = readFileSync(join(dir, 'CHANGELOG.md'), 'utf8');
  put(dir, 'CHANGELOG.md', changelog.replace('## [Unreleased]', '## 2026-12-07\n- #139：拼装\n\n## [Unreleased]'));
  commit(dir, 'chore(release): 2026-12-07');
  assert.deepEqual(ours(check(dir, { head: 'HEAD' })), []);
});

// 审校抓到的洞：合并闸判据（runConstraintGate）早于 commitWorktreePending，payload 不带 head，
// 此时 HEAD 是分支起点（主干 tip）。主干 tip 恰是 chore(release) 时，拿 HEAD 的 subject 当证据
// 会把「还没提交的单点追加」静默放行——那正是这道闸要挡的。现实现改成按提交归属判：
// 未提交的 `+` 行不在任何提交里、不可能是发版提交 → FAIL。
test('⑧ 主干 tip 是 chore(release) 但改动未提交 → FAIL，不放行', (t) => {
  const dir = makeRepo(t, { mainRelease: true });
  const changelog = readFileSync(join(dir, 'CHANGELOG.md'), 'utf8');
  put(dir, 'CHANGELOG.md', changelog.replace('## [Unreleased]', '## [Unreleased]\n- #139：抢同一行\n'));
  const result = check(dir); // 不传 head = 合并闸的形态（WORKTREE）
  const hits = ours(result);
  assert.ok(hits.length >= 1, `应命中：${JSON.stringify(result.hits)}`);
  assert.ok(hits.every((h) => h.level === 'FAIL'));
  assert.match(hits[0].evidence, /未提交/);
  assert.equal(result.verdict, 'FAIL');
});

// #162：碎片写成纯叙述段时发版脚本按空碎片跳过（退出码 0）→ 条目静默丢失。判据只查本次**新增**碎片。
test('⑩ 新增碎片没有 `- ` bullet → FAIL；补上 bullet → PASS', (t) => {
  const dir = makeRepo(t);
  const BULLET = 'changelog-fragment-bullet';
  const bulletHits = (result) => result.hits.filter((h) => h.id === BULLET);

  put(dir, 'changelog.d/999.md', '这次改了点东西，但忘了写 bullet。\n');
  commit(dir, 'chore(#999): 碎片没写 bullet');
  const bad = bulletHits(check(dir));
  assert.equal(bad.length, 1, `应命中一条：${JSON.stringify(check(dir).hits)}`);
  assert.equal(bad[0].path, 'changelog.d/999.md');
  assert.equal(bad[0].level, 'FAIL');
  assert.match(bad[0].evidence, /bullet/);
  assert.equal(check(dir).verdict, 'FAIL');

  put(dir, 'changelog.d/999.md', '- #999：写对了\n');
  commit(dir, 'fix(#999): 补 bullet');
  assert.deepEqual(bulletHits(check(dir)), [], '有 bullet 的碎片不该命中');
});

// #165：判据的 glob 必须与发版脚本同一语义（只认 `/^\d+\.md$/`）。收窄前两头都错：
//   漏判 —— `changelog.d/162-fix.md` 写了 bullet 也放行，发版脚本 `if (!m) continue` 静默不收；
//   误报 —— `changelog.d/README.md` 不是碎片（脚本明说），却因没有 bullet 被判 FAIL。
test('⑪ 非数字名文件不归本条管：999-fix.md（有 bullet）/ README.md（无 bullet）都不命中', (t) => {
  const dir = makeRepo(t);
  const BULLET = 'changelog-fragment-bullet';
  const bulletHits = (result) => result.hits.filter((h) => h.id === BULLET);
  put(dir, 'changelog.d/999-fix.md', '- #999：非数字名碎片\n');
  put(dir, 'changelog.d/README.md', '# 约定\n\n碎片文件名只用单号数字。\n');
  commit(dir, 'chore(#999): 非数字名文件');
  assert.deepEqual(bulletHits(check(dir)), [], `非数字名不该被本条表态：${JSON.stringify(check(dir).hits)}`);
});

test('④ 拿不到提交 subject → 降级 WARN 且写进 warnings（不静默放行）', () => {
  const warnings = [];
  const hits = CHANGELOG_DEFS[0].run({
    dir: join(tmpdir(), 'changelog-frag-no-such-repo-139'),
    head: 'WORKTREE',
    diff: { addedAt: [{ path: 'CHANGELOG.md', line: 3, text: '- #139：抢同一行' }] },
    warnings,
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].level, 'WARN');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /判不了/);
});

test('⑤ 三个碎片乱序 → 按单号升序拼、碎片进 .released/、原内容一条不丢', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'changelog-rel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = '# Changelog\n\n## [Unreleased]\n\n### Fixed\n- #1：旧条目\n';
  put(dir, 'CHANGELOG.md', original);
  put(dir, 'changelog.d/README.md', '# 约定\n');
  put(dir, 'changelog.d/137.md', '- #137：C\n');
  put(dir, 'changelog.d/9.md', '- #9：A\n');
  put(dir, 'changelog.d/42.md', '- #42：B\n  - #42 的子条目\n');

  // README 不是碎片；收集阶段就按号升序。
  assert.deepEqual(collectFragments(dir).map((f) => f.id), [9, 42, 137]);

  const result = release({ root: dir, date: '2026-12-07' });
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);

  const after = readFileSync(join(dir, 'CHANGELOG.md'), 'utf8');
  // 顺序：9 → 42 → 137
  const at9 = after.indexOf('- #9：A');
  const at42 = after.indexOf('- #42：B');
  const at137 = after.indexOf('- #137：C');
  assert.ok(at9 > 0 && at9 < at42 && at42 < at137, after);
  // 新段在最新版本段之前
  assert.ok(after.indexOf('## 2026-12-07') < after.indexOf('## [Unreleased]'), after);
  // 子条目缩进原样保留
  assert.match(after, /\n {2}- #42 的子条目/);
  // 原内容一条不丢
  for (const line of original.split('\n')) {
    if (line) assert.ok(after.includes(line), `丢了原行：${line}`);
  }

  // 碎片移进 .released/<日期>-<单号>.md（移动、不删）
  const released = readdirSync(join(dir, 'changelog.d', '.released')).sort();
  assert.deepEqual(released, ['2026-12-07-137.md', '2026-12-07-42.md', '2026-12-07-9.md']);
  for (const name of released) {
    assert.ok(existsSync(join(dir, 'changelog.d', '.released', name)));
  }
  assert.equal(existsSync(join(dir, 'changelog.d', '9.md')), false);
  assert.equal(existsSync(join(dir, 'changelog.d', 'README.md')), true);
  // 再跑一次：没有碎片了，明说无碎片
  const again = release({ root: dir, date: '2026-12-08' });
  assert.equal(again.ok, false);
  assert.equal(again.reason, '无碎片，未改动');
});

test('⑥ --dry-run 只打印不落盘', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'changelog-dry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = '# Changelog\n\n## [Unreleased]\n- #1：旧条目\n';
  put(dir, 'CHANGELOG.md', original);
  put(dir, 'changelog.d/139.md', '- #139：碎片化\n');

  const result = release({ root: dir, date: '2026-12-07', dryRun: true });
  assert.equal(result.ok, true);
  assert.equal(result.changed, false);
  assert.match(result.section, /## 2026-12-07/);
  assert.equal(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'), original);
  assert.equal(existsSync(join(dir, 'changelog.d', '139.md')), true);
  assert.equal(existsSync(join(dir, 'changelog.d', '.released')), false);
});

test('⑦ 空碎片（没有 bullet）被跳过且不移动', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'changelog-empty-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'CHANGELOG.md', '# Changelog\n\n## [Unreleased]\n');
  put(dir, 'changelog.d/139.md', '还没想好\n');

  const result = release({ root: dir, date: '2026-12-07' });
  assert.equal(result.ok, false);
  assert.equal(result.skipped.length, 1);
  assert.equal(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'), '# Changelog\n\n## [Unreleased]\n');
  assert.equal(existsSync(join(dir, 'changelog.d', '139.md')), true);
});

test('⑨ 碎片文件名带前导零 → 直接拒（报文件名，不靠重名后缀蒙）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'changelog-zero-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'CHANGELOG.md', '# Changelog\n\n## [Unreleased]\n');
  put(dir, 'changelog.d/7.md', '- #7：先到\n');
  put(dir, 'changelog.d/007.md', '- #7：同一个单\n');
  assert.throws(
    () => collectFragments(dir),
    (error) => error.code === 'FRAGMENT_NAME' && /007\.md/.test(error.message) && /7\.md/.test(error.message),
  );
  assert.throws(() => release({ root: dir, date: '2026-12-07' }), /前导零/);
  // 拒了就一条都没动
  assert.ok(existsSync(join(dir, 'changelog.d', '7.md')));
  assert.ok(!existsSync(join(dir, 'changelog.d', '.released')));
});

// #259：脚本以前对 `162-fix.md` 这种名字静默 continue —— 既不收进 CHANGELOG，也不出声。
// 现在硬错 FRAGMENT_NAME_BAD、一次列出全部坏名，且发生在写 CHANGELOG 之前；README/隐藏文件不算坏名。
test('⑫ 坏名碎片 → FRAGMENT_NAME_BAD 列出全部坏名；README/隐藏文件放过', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'changelog-bad-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  put(dir, 'CHANGELOG.md', '# Changelog\n\n## [Unreleased]\n');
  put(dir, 'changelog.d/259.md', '- #259：正常碎片\n');
  put(dir, 'changelog.d/README.md', '# 约定\n');
  put(dir, 'changelog.d/.draft.md', '- 草稿，不是碎片\n');
  put(dir, 'changelog.d/162-fix.md', '- #162：坏名\n');
  put(dir, 'changelog.d/259-tweak.md', '- #259：坏名\n');

  assert.throws(
    () => collectFragments(dir),
    (error) => error.code === 'FRAGMENT_NAME_BAD'
      && /162-fix\.md/.test(error.message)
      && /259-tweak\.md/.test(error.message),
    '应把两个坏名一起列出',
  );
  assert.throws(() => release({ root: dir, date: '2026-12-07' }), /162-fix\.md/);
  // 拒了就一份都没动（CHANGELOG 没写、碎片没移）
  assert.equal(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'), '# Changelog\n\n## [Unreleased]\n');
  assert.equal(existsSync(join(dir, 'changelog.d', '.released')), false);
  assert.ok(existsSync(join(dir, 'changelog.d', '259.md')));

  // 只有 README 与隐藏文件时不是坏名（它们不是碎片，鉴权交给数字名）
  rmSync(join(dir, 'changelog.d', '162-fix.md'));
  rmSync(join(dir, 'changelog.d', '259-tweak.md'));
  assert.deepEqual(collectFragments(dir).map((f) => f.file), ['259.md']);
});

// 验收里点名要走真实执行边界：CLI 自己退出 1，而不是只在进程内 assert.throws。
test('⑬ CLI --dry-run 遇到坏名 → exit 1、stderr 列出坏名、不落盘', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'changelog-bad-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = '# Changelog\n\n## [Unreleased]\n';
  put(dir, 'CHANGELOG.md', original);
  put(dir, 'changelog.d/259.md', '- #259：正常碎片\n');
  put(dir, 'changelog.d/162-fix.md', '- #162：坏名\n');

  const script = fileURLToPath(new URL('../scripts/changelog-release.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, '--dry-run', '--root', dir], { encoding: 'utf8' });
  assert.equal(run.status, 1, `应为 exit 1：${run.stderr}`);
  assert.match(run.stderr, /162-fix\.md/);
  assert.equal(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'), original);
});

// #259：判据侧提前说清「脚本会拒」，不让作者到发版那天才发现条目被丢。
test('⑭ 新增坏名碎片 → changelog-fragment-name WARN；README/隐藏文件不 WARN', (t) => {
  const dir = makeRepo(t);
  const NAME = 'changelog-fragment-name';
  const nameHits = (result) => result.hits.filter((h) => h.id === NAME);

  put(dir, 'changelog.d/162-fix.md', '- #162：坏名\n');
  commit(dir, 'fix(#162): 坏名碎片');
  const bad = nameHits(check(dir));
  assert.equal(bad.length, 1, `应命中一条：${JSON.stringify(check(dir).hits)}`);
  assert.equal(bad[0].path, 'changelog.d/162-fix.md');
  assert.equal(bad[0].level, 'WARN');
  assert.match(bad[0].evidence, /FRAGMENT_NAME_BAD/);

  // README 与 `.` 开头的草稿不是碎片名，名字判据不表态
  rmSync(join(dir, 'changelog.d', '162-fix.md'));
  put(dir, 'changelog.d/README.md', '# 约定\n');
  put(dir, 'changelog.d/.draft.md', '- 草稿\n');
  commit(dir, 'chore: 文档与草稿');
  assert.deepEqual(nameHits(check(dir)), []);
});

// #404：改了实现却不留碎片 —— 前面三条只管「写了碎片就得写对」，没有一条要求「改了实现就得写」。
// #401 的现场：三个 lib 文件改动 + 一个新测试，没有 changelog.d/401.md，审校只能写 LOW、闸也不拦。
const MISSING = 'changelog-fragment-missing';
const missingHits = (result) => result.hits.filter((h) => h.id === MISSING);

test('⑮ 只改 lib、没有碎片 → changelog-fragment-missing WARN（不 FAIL）', (t) => {
  const dir = makeRepo(t);
  put(dir, 'lib/demo.js', 'export const x = 1;\n');
  commit(dir, 'fix: 改实现忘了留碎片');
  const result = check(dir);
  const hits = missingHits(result);
  assert.equal(hits.length, 1, `应命中一条：${JSON.stringify(result.hits)}`);
  assert.equal(hits[0].path, 'lib/demo.js');
  assert.equal(hits[0].level, 'WARN');
  assert.match(hits[0].evidence, /changelog\.d/);
  assert.equal(result.verdict, 'WARN', 'WARN 不该把整轮判成 FAIL');
});

test('⑯ 改 lib 且新增 changelog.d/9.md → 本条不命中', (t) => {
  const dir = makeRepo(t);
  put(dir, 'lib/demo.js', 'export const x = 2;\n');
  put(dir, 'changelog.d/9.md', '- #9：改了 demo 的默认值\n');
  commit(dir, 'fix(#9): 实现 + 碎片');
  assert.deepEqual(missingHits(check(dir)), [], `有碎片不该命中：${JSON.stringify(check(dir).hits)}`);
});

test('⑰ 只改 docs / test、没有碎片 → 本条不命中（纯文档单不逼着写碎片）', (t) => {
  const dir = makeRepo(t);
  put(dir, 'docs/note.md', '# 说明\n');
  put(dir, 'test/demo.test.mjs', '// 用例\n');
  commit(dir, 'docs: 只有文档与测试');
  assert.deepEqual(missingHits(check(dir)), [], `无实现改动不该命中：${JSON.stringify(check(dir).hits)}`);
});

// #410：碎片口径要跟发版脚本一致（只收 `^\d+\.md$`）。以前判据用 `.+.md`，`changelog.d/README.md`
// 也算「写了碎片」——改一次 README 就能把这条 WARN 静音，而 CHANGELOG 不会因此出现条目。
test('⑱ 只改 changelog.d/README.md 不算写了碎片 → WARN', (t) => {
  const dir = makeRepo(t);
  put(dir, 'lib/a.js', 'export const a = 1;\n');
  put(dir, 'changelog.d/README.md', '# 约定\n\n碎片文件名只用单号数字。\n');
  commit(dir, 'fix: 改了实现只动 README');
  const result = check(dir);
  const hits = missingHits(result);
  assert.equal(hits.length, 1, `README 不该充当碎片：${JSON.stringify(result.hits)}`);
  assert.equal(hits[0].path, 'lib/a.js');
  assert.equal(hits[0].level, 'WARN');
  assert.equal(result.verdict, 'WARN');
});

test('⑲ 改 lib/a.js 且新增 changelog.d/410.md → 本条不命中', (t) => {
  const dir = makeRepo(t);
  put(dir, 'lib/a.js', 'export const a = 2;\n');
  put(dir, 'changelog.d/410.md', '- #410：碎片口径收窄\n');
  commit(dir, 'fix(#410): 实现 + 碎片');
  assert.deepEqual(missingHits(check(dir)), [], `有碎片不该命中：${JSON.stringify(check(dir).hits)}`);
});
