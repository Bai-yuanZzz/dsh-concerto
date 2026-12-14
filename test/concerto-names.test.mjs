// #287/#288 口径自检：现行口径里不许再出现三种旧名；反证 —— 把任一旧名改回去必须变红。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OLD_NAMES = ['code-studio', 'code_studio', '.coordinate'];
// docs/** 里描述「现在怎么工作」的现行口径；changelog 碎片与 issue 报告是事实记录，不扫。
const CURRENT_DOCS = [
  'docs/collaboration.md', 'docs/agent-bus.md', 'docs/collaboration-review.md',
  'docs/ledger-write-chain.md', 'docs/memory-architecture.md', 'docs/memory-design.md',
  'docs/open-items.md', 'docs/scheduler.md', 'docs/scheduling-architecture.md',
  'docs/state-machine-redesign.md', 'docs/atomic-write-inventory.md',
  'docs/constraints.template.md', 'docs/forms-comparison.md', 'docs/session-per-repo.md',
  'docs/rules-injection-design.md', 'docs/rules-injection-classify.md',
];
const SKIP_DIRS = new Set(['node_modules', '.git', '.Concerto', '.coordinate', 'dist', 'coverage', '.vite']);

function inScope(path) {
  return path === 'cordis.patch.yml' || path === 'package.json'
    || (path.startsWith('lib/') && !path.startsWith('lib/web-dist/'))
    || path.startsWith('design-preview/')
    || CURRENT_DOCS.includes(path);
}

/** 纯读：返回 [{path, line, name, snippet}]，空数组 = 口径干净。 */
export function scanTree(root = ROOT) {
  const hits = [];
  const walkFrom = (dir, base = '') => {
    for (const name of readdirSync(dir)) {
      if (SKIP_DIRS.has(name)) continue;
      const full = join(dir, name);
      let st;
      try { st = statSync(full); } catch { continue; }
      const path = base ? `${base}/${name}` : name;
      if (st.isDirectory()) { walkFrom(full, path); continue; }
      if (!inScope(path)) continue;
      let text;
      try { text = readFileSync(full, 'utf8'); } catch { continue; }
      text.split(/\r?\n/).forEach((lineText, i) => {
        for (const name of OLD_NAMES) {
          if (lineText.includes(name)) hits.push({ path, line: i + 1, name, snippet: lineText.trim() });
        }
      });
    }
  };
  walkFrom(root);
  return hits;
}

test('现行口径无旧名：lib/**（排除 lib/web-dist/**）、design-preview/**、cordis.patch.yml、package.json、docs 现行口径段', () => {
  assert.deepEqual(scanTree(ROOT), [], '三种旧名（code-studio / code_studio / .coordinate）不得出现在现行口径里');
});

test('反证：任一旧名改回任一区域，扫描必须变红（干净副本全绿）', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'concerto-names-'));
  const fixtures = {
    'lib/demo.js': "export const dir = '.Concerto';\nexport const name = 'concerto';\n",
    'cordis.patch.yml': "- insert:\n    - id: concerto\n      name: 'concerto'\n",
    'package.json': '{\n  "name": "concerto",\n  "meta": { "title": "Concerto（协奏）" }\n}\n',
    'docs/collaboration.md': '# 协作\n\n工具名 concerto，状态目录 .Concerto。\n',
    'design-preview/components/issues.js': "export const meta = '<span>副本 .Concerto/worktrees/issue-N</span>';\n",
  };
  const put = (path, text) => {
    const full = join(tmp, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text, 'utf8');
  };
  try {
    for (const [path, text] of Object.entries(fixtures)) put(path, text);
    assert.deepEqual(scanTree(tmp), [], '干净副本必须先全绿，否则反证无意义');
    for (const [path, text] of Object.entries(fixtures)) {
      for (const name of OLD_NAMES) {
        put(path, text.replace(/concerto|Concerto（协奏）|\.Concerto/g, name));
        const hits = scanTree(tmp);
        assert.ok(hits.some((h) => h.path === path && h.name === name),
          `把 ${name} 改回 ${path} 必须变红，实际命中：${JSON.stringify(hits)}`);
        put(path, text);
      }
    }
    assert.deepEqual(scanTree(tmp), [], '复原后应重新全绿');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('扫描范围自证：lib/web-dist/** 与事实记录 docs/issue-*-report.md 不算现行口径', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'concerto-scope-'));
  try {
    const out = ['lib/web-dist/studio.js', 'docs/issue-1-report.md', 'changelog.d/287.md'];
    for (const path of out) {
      const full = join(tmp, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, 'code-studio code_studio .coordinate\n', 'utf8');
    }
    assert.deepEqual(scanTree(tmp), [], '排除区外出现旧名不该影响本次自检');
    writeFileSync(join(tmp, 'lib', 'live.js'), 'const dir = "code-studio";\n', 'utf8');
    assert.equal(scanTree(tmp).length, 1, '范围区内一处旧名应命中一次');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
