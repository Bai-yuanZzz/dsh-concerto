/**
 * #124 写域只认显式 `folders:` 标记：正文里带斜杠的短语不是写域证据。
 * 改前 inferFolders 把 `import/export`、`schema/i` 当目录，write_scope 变成垃圾并误拒合并。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { foldersFromMarker } from '../lib/studio-github-config.js';
import { deriveWriteScope } from '../lib/studio-dispatch-decide.js';

test('foldersFromMarker：散文路径不再被当文件夹', () => {
  assert.deepEqual(foldersFromMarker('把 import/export 簿记和 /schema/i 匹配改掉'), []);
  assert.deepEqual(foldersFromMarker('见 lib/studio-dispatch.js:14-21 的实现'), []);
  assert.deepEqual(foldersFromMarker('改 `src/auth/login.js` 和 src/api/user.ts 的校验'), []);
});

test('foldersFromMarker：显式标记仍照旧解析', () => {
  const f = foldersFromMarker('folders: lib web/dist');
  assert.ok(f.includes('lib') && f.includes('web/dist'), f.join(','));
  assert.deepEqual(foldersFromMarker('<!-- folders: src/a) -->'), ['src/a']);
  assert.deepEqual(foldersFromMarker('folders: src/auth, src/api'), ['src/auth', 'src/api']);
});

test('deriveWriteScope：只吃显式 folders，语义初判的 hint 不进写域', () => {
  assert.deepEqual(deriveWriteScope({ folders: ['lib'] }, ['lib']), ['lib/**']);
  // 语义初判（semanticRoute）猜出来的目录只做路由提示，不传给 deriveWriteScope
  assert.deepEqual(deriveWriteScope({}, []), []);
  // 显式 write_scope 优先于派生
  assert.deepEqual(deriveWriteScope({ write_scope: ['a/**'] }, ['lib']), ['a/**']);
});
