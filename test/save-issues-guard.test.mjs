// #160 静态守卫：`saveIssues`（整表替换写）不再是导出符号 —— lib/ 里除 concerto-store.js 的私有定义外，
// 任何出现（export 声明、调用、`import { saveIssues }`、`import * as x` 后的成员访问、
// `await import(...)` 后解构）都必须红。三种导入形态都包含这个标识符本身，所以判据收敛为：
// 去注释后按 token 扫，白名单只剩实现文件一个。
// #97 的教训：只查 `saveIssues(` 单一形态等于没闸 —— 这次连 import 名一起扫。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const LIB = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib');
const ALLOWED = new Set(); // #163：整表写口已删除，白名单为空 —— lib/** 一处都不许出现这个名字。

/** 去掉块注释与行注释（字符串里出现 `https://` 之类的 `//` 不会制造命中，只会截掉行尾 —— 无碍）。 */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
}

function listJsFiles(root) {
  const out = [];
  for (const name of readdirSync(root)) {
    const full = join(root, name);
    if (statSync(full).isDirectory()) out.push(...listJsFiles(full));
    else if (name.endsWith('.js')) out.push(full);
  }
  return out;
}

/** 返回 `saveIssues` 标识符的出现位置（file:line）；stripComments 只对lib 源码生效。 */
export function scanForSaveIssues(text, file, strip = false) {
  const body = strip ? stripComments(text) : text;
  const hits = [];
  body.split(/\r?\n/).forEach((line, i) => {
    if (/\bsaveIssues\b/.test(line)) hits.push(`${file}:${i + 1}`);
  });
  return hits;
}

test('lib/** 里除 concerto-store.js 外不许出现 saveIssues（导出/调用/任何导入形态，#160）', () => {
  const offenders = [];
  for (const full of listJsFiles(LIB)) {
    const rel = full.slice(LIB.length + 1).replace(/\\/g, '/');
    if (ALLOWED.has(rel.split('/').pop())) continue;
    offenders.push(...scanForSaveIssues(readFileSync(full, 'utf8'), rel, true));
  }
  assert.deepEqual(offenders, [], [
    '整表写口 saveIssues 已私有化（#160）：除 concerto-store.js 外任何 lib 文件',
    '不得 import / 调用 / 再导出它；生产路径一律 mutateLedger（锁内读→校验→就地改）。',
    '命中位置：',
    offenders.join('\n'),
  ].join('\n'));
});

test('守卫的区分力：三种导入/调用形态都必须被扫出来（#102 教训）', () => {
  const forms = [
    "import { loadIssues, saveIssues } from './concerto-store.js';",
    "import * as store from './concerto-store.js';\nconst x = store.saveIssues;",
    "const { saveIssues } = await import('./concerto-store.js');",
  ];
  for (const [i, form] of forms.entries()) {
    assert.ok(
      scanForSaveIssues(form, `synthetic-${i}`, true).length >= 1,
      `形态 ${i + 1} 没被守卫识别：${form.split('\n')[0]}`,
    );
  }
  // 注释里的提法不算命中（文档性引用不拦）
  assert.deepEqual(scanForSaveIssues('// saveIssues 已私有（#160）', 'c', true), []);
  // #163：整表写口 saveIssues 已整个删掉（一实体一文件后不存在「整表落盘」这个动作），
  // 实现文件自身也必须一处都没有 —— 谁要把它加回来，这条先红。
  const store = readFileSync(join(LIB, 'concerto-store.js'), 'utf8');
  assert.deepEqual(scanForSaveIssues(store, 'concerto-store.js', true), [], 'concerto-store.js 不许再有整表写口 saveIssues（#163）');
});
