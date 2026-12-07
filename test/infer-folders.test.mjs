/**
 * #124 写域只认显式 `folders:` 标记：正文里带斜杠的短语不是写域证据。
 * 改前 inferFolders 把 `import/export`、`schema/i` 当目录，write_scope 变成垃圾并误拒合并。
 * 标记解析的回归用例：显式值里出现 `>` / 行内注释 / 闭合括号都不能让整条标记静默失效
 * —— 声明过的写域丢失比抽出垃圾更危险（判据会因空 scope 直接跳过 outside-write-scope）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { foldersFromMarker } from '../lib/studio-github-config.js';
import { deriveWriteScope } from '../lib/studio-dispatch-decide.js';
import { resolveIssueFields } from '../lib/studio-dispatch-prepare.js';

test('foldersFromMarker：散文路径不再被当文件夹', () => {
  assert.deepEqual(foldersFromMarker('把 import/export 簿记和 /schema/i 匹配改掉'), []);
  assert.deepEqual(foldersFromMarker('见 lib/studio-dispatch.js:14-21 的实现'), []);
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
  assert.deepEqual(deriveWriteScope({ folders: ['lib'] }, ['lib']), ['lib/**']);
  assert.deepEqual(deriveWriteScope({}, []), []);
  assert.deepEqual(deriveWriteScope({ write_scope: ['a/**'] }, ['lib']), ['a/**']);
});

test('resolveIssueFields：semanticRoute 猜的目录只进 foldersHint，不进 folders', async () => {
  const r = await resolveIssueFields({
    issue: { id: '9', title: 't' },
    dir: '.',
    semanticRoute: async () => ['lib/studio-dispatch.js'],
  });
  assert.deepEqual(r.folders, [], 'hint 不进写域证据');
  assert.deepEqual(r.foldersHint, ['lib/studio-dispatch.js'], 'hint 留在 foldersHint 供路由提示');
  // 显式 folders 在时不猜
  const explicit = await resolveIssueFields({
    issue: { id: '9', folders: ['lib'] }, dir: '.', semanticRoute: async () => ['web'],
  });
  assert.deepEqual(explicit.folders, ['lib']);
  assert.deepEqual(explicit.foldersHint, []);
});
