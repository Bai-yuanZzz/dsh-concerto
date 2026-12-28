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
import { HISTORICAL_COUNT_DOCS } from '../scripts/self-check-constraints.mjs';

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

test('#168 互锁：条数闸扫描的每个路径都落在生产派生写域内；根级新文件名必须判越界', () => {
  // 从 test/constraints-count-drift.test.mjs 抽它实际扫描的路径（引号里的相对路径），
  // 别手工抄清单 —— 那清单漂了这里察觉不到。
  const scan = readFileSync(join(HERE, 'constraints-count-drift.test.mjs'), 'utf8');
  const paths = [...new Set([...scan.matchAll(/['"]([A-Za-z0-9_./-]+\.(?:md|js))['"]/g)].map((m) => m[1]))]
    .filter((p) => !p.startsWith('../')); // 排除 import 路径（../lib/...），只留被扫描的仓内路径
  assert.ok(paths.length >= 5, `前提：扫描路径抽到了（got=${paths.join(',')}）`);
  const scope = normalizeIssue({ id: '994', folders: ['lib', 'docs'] }).issue.write_scope;
  for (const p of paths) {
    // 历史快照豁免文件（CHANGELOG.md 等）天然不在派生写域里 —— 显式排除，不用任何兜底洗白
    if (HISTORICAL_COUNT_DOCS.has(p) || HISTORICAL_COUNT_DOCS.has(`docs/${p}`)) continue;
    // 按真实存在性解析路径：根级存在按根级判；只有 docs/x 真实存在时才按 docs/x 判。
    // 禁止无条件 `docs/${p}` 兜底 —— 它把任何根级裸文件名洗成 docs/ 命中（reviewer 第 1 条）。
    const resolved = existsSync(join(ROOT, p))
      ? p
      : existsSync(join(ROOT, 'docs', p))
        ? `docs/${p}`
        : null;
    assert.ok(resolved, `${p} 在仓库根和 docs/ 下都不存在 —— 扫描清单漂了，先修清单再谈互锁`);
    assert.ok(scopeCovers(resolved, scope, ''), `${resolved} 被条数闸扫描却不在派生写域里 —— 要么并进 ROOT_SYNCED_WITH_LIB，要么它天然在 folders 下`);
  }
  // 反事实：未被任何闸强制同步的根级裸文件名必须判越界。按真实存在性解析后，
  // 它解析不出真实路径就红 —— 不存在能把它洗成 docs/ 命中的兜底（reviewer 第 3 条）。
  for (const p of ['NOTES.md', 'TODO.md']) {
    assert.equal(scopeCovers(p, scope, ''), false, `${p} 不应被派生写域覆盖`);
  }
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
