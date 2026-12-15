// #287/#288/#301 口径自检：全仓路径名与文件内容里都不许再出现旧英文名（不分大小写）、
// 旧中文名与复合旧名；反证 —— 把任一旧名放回内容或路径，扫描必须变红。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 测试源码自身不得出现连续旧名字面量：一律拼接构造。
const OLD_EN = 'stu' + 'dio';
const OLD_EN_TITLE = 'Stu' + 'dio';
const OLD_EN_UPPER = 'STUD' + 'IO';
const OLD_ZH = String.fromCharCode(0x5de5, 0x4f5c, 0x5ba4);
const OLD_COMPOUNDS = ['code-' + OLD_EN, 'code_' + OLD_EN, 'code' + OLD_EN_TITLE, 'code ' + OLD_EN];
// 只跳过运行数据与依赖目录；lib/web-dist 构建物、历史 docs/changelog 全在扫描范围内。
const SKIP_DIRS = new Set(['node_modules', '.git', '.Concerto', '.coordinate', '.vite', 'coverage', 'dist']);

function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** 纯读：返回 [{path, kind:'path'|'content'|'compound', line?, name, snippet}]，空数组 = 口径干净。 */
export function scanTree(root = ROOT) {
  const hits = [];
  const checkPath = (path) => {
    const lower = path.toLowerCase();
    if (lower.includes(OLD_EN)) hits.push({ path, kind: 'path', name: OLD_EN, snippet: path });
    if (path.includes(OLD_ZH)) hits.push({ path, kind: 'path', name: OLD_ZH, snippet: path });
  };
  const walkFrom = (dir, base = '') => {
    for (const name of readdirSync(dir)) {
      if (SKIP_DIRS.has(name)) continue;
      const full = join(dir, name);
      let st;
      try { st = statSync(full); } catch { continue; }
      const path = base ? `${base}/${name}` : name;
      checkPath(path);
      if (st.isDirectory()) { walkFrom(full, path); continue; }
      if (!st.isFile()) continue;
      let buf;
      try { buf = readFileSync(full); } catch { continue; }
      if (isBinary(buf)) continue;
      const text = buf.toString('utf8');
      text.split(/\r?\n/).forEach((lineText, i) => {
        const lower = lineText.toLowerCase();
        const snippet = lineText.trim().slice(0, 200);
        if (lower.includes(OLD_EN)) hits.push({ path, kind: 'content', line: i + 1, name: OLD_EN, snippet });
        for (const compound of OLD_COMPOUNDS) {
          if (lower.includes(compound)) hits.push({ path, kind: 'compound', line: i + 1, name: compound, snippet });
        }
        if (lineText.includes(OLD_ZH)) hits.push({ path, kind: 'content', line: i + 1, name: OLD_ZH, snippet });
      });
    }
  };
  walkFrom(root);
  return hits;
}

test('全仓无旧名：所有跟踪文本的路径名与文件内容（含 lib/web-dist、docs、changelog.d）', () => {
  assert.deepEqual(scanTree(ROOT), [], '旧英文名 / 旧中文名 / 复合旧名不得出现在路径名或任何文本内容里');
});

test('反证：旧名放回内容（英文/中文/大小写/复合）或路径（英文/中文），扫描必须变红', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'concerto-names-'));
  const put = (path, text) => {
    const full = join(tmp, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text, 'utf8');
  };
  const clean = 'export const name = "concerto";\nexport const dir = ".Concerto";\n';
  try {
    put('lib/demo.js', clean);
    assert.deepEqual(scanTree(tmp), [], '干净副本必须先全绿，否则反证无意义');

    // 内容反证：英文小写 / 首字母大写 / 全大写 / 中文 / 复合旧名
    const contentCases = [
      [OLD_EN, 'content'],
      [OLD_EN_TITLE, 'content'],
      [OLD_EN_UPPER, 'content'],
      [OLD_ZH, 'content'],
      ['code-' + OLD_EN, 'compound'],
      ['code_' + OLD_EN, 'compound'],
    ];
    for (const [needle, kind] of contentCases) {
      put('lib/demo.js', `export const name = "${needle}";\n`);
      const hits = scanTree(tmp);
      assert.ok(hits.some((h) => h.path === 'lib/demo.js' && h.kind === kind && h.line === 1),
        `内容放回 ${JSON.stringify(needle)} 必须命中（kind=${kind}），实际：${JSON.stringify(hits)}`);
      put('lib/demo.js', clean);
    }

    // 路径反证：英文路径名 / 中文路径名，内容干净也必须红
    const pathCases = [
      ['lib/' + OLD_EN + '-view.js', OLD_EN],
      ['lib/' + OLD_ZH + '.js', OLD_ZH],
    ];
    for (const [path, needle] of pathCases) {
      put(path, clean);
      const hits = scanTree(tmp);
      assert.ok(hits.some((h) => h.path === path && h.kind === 'path' && h.name === needle),
        `路径 ${path} 必须命中，实际：${JSON.stringify(hits)}`);
      rmSync(join(tmp, path));
    }
    assert.deepEqual(scanTree(tmp), [], '复原后应重新全绿');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('扫描范围自证：构建物与历史记录都在范围内，只有 .git/node_modules/.Concerto 被跳过', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'concerto-scope-'));
  const put = (path, text) => {
    const full = join(tmp, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text, 'utf8');
  };
  try {
    const dirty = `${OLD_EN} ${OLD_ZH}\n`;
    const scanned = [
      'lib/web-dist/' + OLD_EN + '.js',
      'docs/issue-1-report.md',
      'changelog.d/287.md',
      '.github/workflows/ci.yml',
    ];
    for (const path of scanned) put(path, dirty);
    const hits = scanTree(tmp);
    for (const path of scanned) {
      assert.ok(hits.some((h) => h.path === path), `${path} 应在扫描范围内`);
    }
    const skipped = [
      '.git/' + OLD_EN,
      'node_modules/pkg/' + OLD_EN + '.js',
      '.Concerto/' + OLD_EN + '.json',
    ];
    const before = hits.length;
    for (const path of skipped) put(path, dirty);
    assert.equal(scanTree(tmp).length, before, '运行数据/依赖目录里的旧名不该被扫');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
