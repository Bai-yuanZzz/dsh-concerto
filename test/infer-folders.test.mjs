/**
 * #124 写域只认显式 `folders:` 标记：正文里带斜杠的短语不是写域证据。
 * 改前 inferFolders 把 `import/export`、`schema/i` 当目录，write_scope 变成垃圾并误拒合并。
 * 标记解析的回归用例：显式值里出现 `>` / 行内注释 / 闭合括号都不能让整条标记静默失效
 * —— 声明过的写域丢失比抽出垃圾更危险（判据会因空 scope 直接跳过 outside-write-scope）。
 */
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { foldersFromMarker } from '../lib/concerto-github-config.js';
import { deriveWriteScope } from '../lib/concerto-dispatch-decide.js';
import { normalizeIssue } from '../lib/concerto-intake.js';
import { scopeCovers } from '../lib/concerto-tool-gate.js';
import { resolveIssueFields } from '../lib/concerto-dispatch-prepare.js';
import {
  countFiles, findUnmarkedCounts, isHistorical, markersIn,
} from '../lib/constraint-count-sync.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

test('foldersFromMarker：散文路径不再被当文件夹', () => {
  assert.deepEqual(foldersFromMarker('把 import/export 簿记和 /schema/i 匹配改掉'), []);
  assert.deepEqual(foldersFromMarker('见 lib/concerto-dispatch.js:14-21 的实现'), []);
  assert.deepEqual(foldersFromMarker('改 `src/auth/login.js` 和 src/api/user.ts 的校验'), []);
});

test('foldersFromMarker：显式标记仍照旧解析', () => {
  const f = foldersFromMarker('folders: lib web/dist');
  assert.ok(f.includes('lib') && f.includes('web/dist'), f.join(','));
  assert.deepEqual(foldersFromMarker('folders: src/auth, src/api'), ['src/auth', 'src/api']);
});

test('foldersFromMarker：显式值里的 `>`、行内注释、闭合括号不吞掉声明', () => {
  // 值里出现 `>`（不是 `-->`）：旧正则会把整条标记判成不匹配 → 声明过的写域静默丢失
  assert.deepEqual(foldersFromMarker('folders: src/a > 说明'), ['src/a']);
  assert.deepEqual(foldersFromMarker('<!-- folders: src/a) -->'), ['src/a']);
  // 行内 HTML 注释整段剔掉，注释里的字不是目录
  assert.deepEqual(foldersFromMarker('folders: lib, test <!-- 说明 -->'), ['lib', 'test']);
});

test('foldersFromMarker：注释声明的每种包裹符都逐一剥离（#127）', () => {
  // 字符类漏一个符号不报错、只静默产出脏值 —— 所以逐种循环，别只测逗号分隔
  for (const [marker, label] of [
    ["folders: 'lib'", '单引号'],
    ['folders: `lib`', '反引号'],
    ['folders: [lib]', '方括号'],
    ['folders: (lib)', '半角圆括号'],
    ['folders: （lib）', '全角圆括号'],
    ['folders: "lib"', '双引号'],
  ]) {
    assert.deepEqual(foldersFromMarker(marker), ['lib'], `${label}未剥离: ${marker}`);
  }
  // 组合与合法斜杠：`(docs` 不得残留在目录名里，值内斜杠不被当包裹符切
  assert.deepEqual(foldersFromMarker('folders: `lib` [test] (docs)'), ['lib', 'test', 'docs']);
  assert.deepEqual(foldersFromMarker('folders: lib/test'), ['lib/test']);
});

test('deriveWriteScope：只吃显式 folders，语义初判的 hint 不进写域', () => {
  assert.deepEqual(deriveWriteScope({ folders: ['docs'] }, ['docs']), ['docs/**']);
  assert.deepEqual(deriveWriteScope({}, []), []);
  assert.deepEqual(deriveWriteScope({ write_scope: ['a/**'] }, ['lib']), ['a/**']);
});

test('#168 normalizeIssue（生产入口）：folders 含 lib 时台账写域并入根级同步文件', () => {
  // 必须经生产入口验，不能只喂无 write_scope 的 issue 给 deriveWriteScope ——
  // normalizeIssue 已先把 write_scope 填满，直测派生函数的红绿与线上无关（reviewer 第 1/4 条）。
  const scope = normalizeIssue({ id: '998', folders: ['lib', 'test'] }).issue.write_scope;
  for (const p of ['lib/**', 'test/**', 'README.md', 'ARCHITECTURE.md', 'skills/**']) {
    assert.ok(scope.includes(p), `缺 ${p}：got=${scope.join(',')}`);
  }
  // changelog-fragment-only 禁止直改 CHANGELOG.md，派生写域不能给它授权
  assert.equal(scope.includes('CHANGELOG.md'), false, 'CHANGELOG.md 不得进派生写域');
  // 不含 lib 的单不放大写域
  assert.deepEqual(normalizeIssue({ id: '997', folders: ['docs'] }).issue.write_scope, ['docs/**']);
  // 显式 write_scope 原样优先（既有契约）
  assert.deepEqual(
    normalizeIssue({ id: '996', folders: ['lib'], write_scope: ['lib/**'] }).issue.write_scope,
    ['lib/**'],
  );
});

test('#168 大小写不一致不得让并入失效（Lib/ 与 lib 同口径）', () => {
  const scope = normalizeIssue({ id: '995', folders: ['Lib'] }).issue.write_scope;
  assert.ok(scope.includes('README.md'), `Lib/ 也应并入根级同步文件，got=${scope.join(',')}`);
});

/**
 * #168 互锁判据本体：给一份「条数闸扫描清单」，逐项判三件事 ——
 *   1. 路径真实存在（清单漂了要当场红，不许靠猜）；
 *   2. 文件里真有条数（标记区间或手抄的「内置/判据 …… N 条」）才关心写域 ——
 *      `.github/pull_request_template.md`、`TODO.md` 这类被扫到却没有条数的文件不算；
 *   3. 带条数的文件必须在生产派生写域内，否则改条数的单只能越界写。
 * 真实清单只有一份来源：`countFiles`（`scanCounts` 用的也是它）。反证用塞了假路径的清单喂同一个函数。
 */
function scanScopeProblems(paths, scope) {
  const problems = [];
  for (const p of paths) {
    if (isHistorical(p)) continue; // 历史快照（CHANGELOG.md 等）天然不在派生写域里，整份豁免
    const full = join(ROOT, ...p.split('/'));
    if (!existsSync(full)) {
      problems.push(`${p} 不存在 —— 扫描清单漂了，先修清单再谈互锁`);
      continue;
    }
    const text = readFileSync(full, 'utf8');
    const carries = markersIn(text).length > 0 || findUnmarkedCounts(p, text).length > 0;
    if (!carries) continue;
    if (!scopeCovers(p, scope, '')) {
      problems.push(`${p} 带条数却不在派生写域里 —— 要么并进 ROOT_SYNCED_WITH_LIB，要么它天然在 folders 下`);
    }
  }
  return problems;
}

test('#168 互锁：条数闸扫到且带条数的文件都落在生产派生写域内；根级新文件名必须判越界', () => {
  // 扫描清单问 countFiles 要，不再从 test/constraints-count-drift.test.mjs 的文本里抽引号路径：
  // 那种抽法把 `countDriftIn(path, text, n)` 的合成夹具（docs/x.md 之类）当成扫描目标，
  // #403/#407 两单各自把夹具改反引号绕开 —— 机制没变，只是把坑让给下一个人。
  const files = countFiles(ROOT);
  assert.ok(files.length >= 100, `前提：条数闸真的扫到了文件（got=${files.length}）`);
  const scope = normalizeIssue({ id: '994', folders: ['lib', 'docs'] }).issue.write_scope;
  assert.deepEqual(scanScopeProblems(files, scope), []);
  // 反事实：未被任何闸强制同步的根级裸文件名必须判越界。按真实存在性解析后，
  // 它解析不出真实路径就红 —— 不存在能把它洗成 docs/ 命中的兜底（reviewer 第 3 条）。
  for (const p of ['NOTES.md', 'TODO.md']) {
    assert.equal(scopeCovers(p, scope, ''), false, `${p} 不应被派生写域覆盖`);
  }
});

test('#168 互锁反证一：清单里塞一个不存在的路径 → 红（哨兵自己不许先瞎）', () => {
  const scope = normalizeIssue({ id: '993', folders: ['lib', 'docs'] }).issue.write_scope;
  const problems = scanScopeProblems(['README.md', 'docs/ghost-fixture.md'], scope);
  assert.equal(problems.length, 1, `got=${problems.join('；')}`);
  assert.match(problems[0], /docs\/ghost-fixture\.md 不存在/);
});

test('#168 互锁反证二：测试里的合成路径字面量（普通引号，不躲）不再进清单', () => {
  // constraints-count-drift.test.mjs 的夹具路径已从反引号恢复成普通单引号；互锁只看 countFiles 的
  // 结果、不看任何测试文本，所以合成字面量再多也判不红它。这条就是「新增夹具字面量 → 不红」的反证。
  const drift = readFileSync(join(HERE, 'constraints-count-drift.test.mjs'), 'utf8');
  assert.ok(drift.includes("'docs/x.md'"), '前提：夹具路径仍是普通引号字面量（改回反引号则本条反证失效）');
  const scope = normalizeIssue({ id: '992', folders: ['lib', 'docs'] }).issue.write_scope;
  assert.deepEqual(scanScopeProblems(countFiles(ROOT), scope), []);
});

test('resolveIssueFields：semanticRoute 猜的目录只进 foldersHint，不进 folders', async () => {
  const r = await resolveIssueFields({
    issue: { id: '9', title: 't' },
    dir: '.',
    semanticRoute: async () => ['lib/concerto-dispatch.js'],
  });
  assert.deepEqual(r.folders, [], 'hint 不进写域证据');
  assert.deepEqual(r.foldersHint, ['lib/concerto-dispatch.js'], 'hint 留在 foldersHint 供路由提示');
  // 显式 folders 在时不猜
  const explicit = await resolveIssueFields({
    issue: { id: '9', folders: ['lib'] }, dir: '.', semanticRoute: async () => ['web'],
  });
  assert.deepEqual(explicit.folders, ['lib']);
  assert.deepEqual(explicit.foldersHint, []);
});
