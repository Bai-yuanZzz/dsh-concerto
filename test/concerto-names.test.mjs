// #287/#288/#301 口径自检：全仓路径名与文件内容里都不许再出现旧英文名（不分大小写）、
// 旧中文名与复合旧名；反证 —— 把任一旧名放回内容或路径，扫描必须变红。
// 扫描源只用 git 跟踪清单（git ls-files）：未跟踪/被忽略的本地产物不参与，避免合并树误红。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** 在临时目录建 git 仓库并提交当前内容，供反证/范围用例使用。 */
function initRepo(root) {
  execFileSync('git', ['init', '-q', root], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'config', 'user.email', 'test@example.invalid'], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'config', 'user.name', 'test'], { stdio: 'ignore' });
}
function commitAll(root, message = 'fixture') {
  execFileSync('git', ['-C', root, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'commit', '-q', '--no-gpg-sign', '-m', message], { stdio: 'ignore' });
}
function gitAdd(root, path) {
  execFileSync('git', ['-C', root, 'add', '--', path], { stdio: 'ignore' });
}
function gitRm(root, path) {
  execFileSync('git', ['-C', root, 'rm', '-q', '-f', '--', path], { stdio: 'ignore' });
}

/** 纯读：返回 [{path, kind:'path'|'content'|'compound', line?, name, snippet}]，空数组 = 口径干净。
 *  扫描源是 root 仓库的 git 跟踪清单；git 不可用或 root 不是 git 仓库时显式抛错，不静默跳过。 */
export function scanTree(root = ROOT) {
  let out;
  try {
    out = execFileSync('git', ['-C', root, 'ls-files', '-z'], {
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const detail = (err?.stderr?.toString?.() || err?.message || String(err)).trim();
    throw new Error(`concerto-names: git ls-files failed in ${root}: ${detail}`);
  }
  const files = out.toString('utf8').split('\0').filter(Boolean);
  const hits = [];
  const checkPath = (path) => {
    const lower = path.toLowerCase();
    if (lower.includes(OLD_EN)) hits.push({ path, kind: 'path', name: OLD_EN, snippet: path });
    if (path.includes(OLD_ZH)) hits.push({ path, kind: 'path', name: OLD_ZH, snippet: path });
  };
  for (const path of files) {
    checkPath(path);
    let buf;
    try { buf = readFileSync(join(root, path)); } catch { continue; }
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
    initRepo(tmp);
    put('lib/demo.js', clean);
    commitAll(tmp);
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

    // 路径反证：英文路径名 / 中文路径名，内容干净也必须红（须进入跟踪清单）
    const pathCases = [
      ['lib/' + OLD_EN + '-view.js', OLD_EN],
      ['lib/' + OLD_ZH + '.js', OLD_ZH],
    ];
    for (const [path, needle] of pathCases) {
      put(path, clean);
      gitAdd(tmp, path);
      const hits = scanTree(tmp);
      assert.ok(hits.some((h) => h.path === path && h.kind === 'path' && h.name === needle),
        `路径 ${path} 必须命中，实际：${JSON.stringify(hits)}`);
      gitRm(tmp, path);
    }
    assert.deepEqual(scanTree(tmp), [], '复原后应重新全绿');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('扫描范围自证：跟踪的构建物与历史记录都在范围内，未跟踪本地产物不误红', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'concerto-scope-'));
  const put = (path, text) => {
    const full = join(tmp, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text, 'utf8');
  };
  try {
    initRepo(tmp);
    const dirty = `${OLD_EN} ${OLD_ZH}\n`;
    const scanned = [
      'lib/web-dist/' + OLD_EN + '.js',
      'docs/issue-1-report.md',
      'changelog.d/287.md',
      '.github/workflows/ci.yml',
    ];
    for (const path of scanned) put(path, dirty);
    commitAll(tmp);
    const hits = scanTree(tmp);
    for (const path of scanned) {
      assert.ok(hits.some((h) => h.path === path), `${path} 应在扫描范围内`);
    }

    // 未跟踪/被忽略的本地产物（如合并树残留的 web/src/app.css）含旧名也不得算命中
    const before = hits.length;
    const untracked = [
      'web/src/app.css',
      'node_modules/pkg/' + OLD_EN + '.js',
      '.Concerto/' + OLD_EN + '.json',
      'lib/' + OLD_EN + '-untracked.js',
    ];
    for (const path of untracked) put(path, dirty);
    assert.equal(scanTree(tmp).length, before, '未跟踪文件里的旧名不该被扫');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('非 git 目录显式失败：scanTree 不静默跳过', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'concerto-nogit-'));
  try {
    writeFileSync(join(tmp, 'a.txt'), 'clean\n', 'utf8');
    assert.throws(() => scanTree(tmp), /git ls-files failed/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
