// #360：同一位置的两种写法（盘符 symlink / 扩展长度前缀 / 大小写 / `..`）必须归一。
//
// 事故形态（本单自己踩到的）：`C:\Users\…\dsh-agent-team-autonomy` 是指向
// `D:\DSH\dsh-agent-team-autonomy` 的 symlink。台账里的 worktree 是 C: 形态、
// 副本会话的写目标是 D: 形态，三处闸各自拿字符串前缀比一遍，于是：
//   · 工具闸 → `写入越界：这是副本会话（issue issue:359）…`
//   · code_constraints → `…不在授权工作区清单（workspaces.json）里…`
//   · code_merge → USER_DRIFT（判不出这是同一个仓库）
// 判据不是「路径相等」，是「同一份文件」—— 所以一律走 realpath + 大小写归一。
//
// 夹具用「同一位置的另一种写法」：
//   · win32 → 扩展长度前缀 `\\?\D:\x`（永远可写、零延迟；本机建 junction 会 EPERM 且卡 30s）
//   · 其余   → 真 symlink（POSIX 不需要权限）
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { canonicalKey, relativeUnder, underCanonical } from '../lib/path-canonical.js';
import { createToolGate, scopeCovers } from '../lib/concerto-tool-gate.js';
import { isAuthorizedWorkspaceOrChild, workspacesFile } from '../lib/concerto-workspaces.js';
import { markChild, unmarkChild } from '../lib/session-roles.js';

const home = mkdtempSync(join(tmpdir(), 'pc-360-'));
const repo = join(home, 'repo');
const copy = join(repo, '.Concerto', 'worktrees', 'issue-901');
mkdirSync(join(copy, 'lib'), { recursive: true });
mkdirSync(join(copy, 'test'), { recursive: true });
writeFileSync(join(copy, 'lib', 'a.js'), 'export const a = 1;\n');
mkdirSync(join(repo, '.Concerto'), { recursive: true });

/** 同一位置的另一种正确写法；拿不到就返回 ''（本用例组跳过那条断言）。 */
function altForm(value) {
  if (process.platform === 'win32') return `\\\\?\\${value.replace(/\//g, '\\')}`;
  const link = join(dirname(value), `alt-${Math.random().toString(36).slice(2, 8)}`);
  try {
    symlinkSync(value, link, 'dir');
    return link;
  } catch {
    return '';
  }
}

const altRepo = altForm(repo);
const altCopy = altForm(copy);

test('#360 路径归一：同一位置的多种写法落到同一个键', () => {
  assert.equal(canonicalKey(''), '', '空路径不落到 cwd');
  assert.equal(canonicalKey(repo), canonicalKey(repo + '/'), '尾分隔符');
  assert.equal(canonicalKey(repo), canonicalKey(join(repo, 'lib', '..')), '`..` 折叠');
  assert.equal(canonicalKey(repo), canonicalKey(join(repo, '.', 'lib', '..', '.')), '`.` 折叠');
  if (process.platform === 'win32' || process.platform === 'darwin') {
    assert.equal(canonicalKey(repo), canonicalKey(repo.toUpperCase()), '大小写不敏感盘');
  }
  if (altRepo) {
    assert.equal(canonicalKey(altRepo), canonicalKey(repo), '扩展前缀 / symlink 与真身同键');
    assert.equal(
      canonicalKey(altForm(join(copy, 'no-such', 'x.js'))),
      canonicalKey(join(copy, 'no-such', 'x.js')),
      '还不存在的目标：按最近存在的祖先归一',
    );
  }
});

test('#360 归属判定：子路径命中、兄弟目录不命中、写法不同照样命中', () => {
  assert.equal(underCanonical(join(copy, 'lib', 'a.js'), repo), true, '子路径命中根');
  assert.equal(underCanonical(join(home, 'repo-evil', 'a.js'), repo), false, '#140 前缀相同的兄弟目录不算子路径');
  assert.equal(underCanonical(join(copy, 'new', 'deep', 'x.js'), repo), true, '不存在的目标按祖先判归属');
  assert.equal(relativeUnder(join(copy, 'lib', 'a.js'), repo), '.Concerto/worktrees/issue-901/lib/a.js', '相对段');
  assert.equal(relativeUnder(repo, repo), '', '根自己 → 空串');
  assert.equal(relativeUnder(join(home, 'other'), repo), null, '不在根下 → null');
  if (altRepo && altCopy) {
    assert.equal(underCanonical(altForm(join(copy, 'lib', 'a.js')), repo), true, '另一种写法命中普通根');
    assert.equal(underCanonical(join(copy, 'lib', 'a.js'), altRepo), true, '普通写法命中另一种根');
    assert.equal(relativeUnder(altForm(join(copy, 'lib', 'a.js')), repo), '.Concerto/worktrees/issue-901/lib/a.js');
  }
});

test('#360 写域判定：scope 与 target 写法不同仍命中', () => {
  assert.equal(scopeCovers(join(copy, 'lib', 'a.js'), ['lib/**'], copy), true, '基线：同写法');
  assert.equal(scopeCovers(join(copy, 'test', 'a.js'), ['lib/**'], copy), false, '基线：界外');
  if (altCopy) {
    assert.equal(scopeCovers(altForm(join(copy, 'lib', 'a.js')), ['lib/**'], copy), true, 'target 换写法');
    assert.equal(scopeCovers(join(copy, 'lib', 'a.js'), ['lib/**'], altCopy), true, 'scope 根换写法');
    assert.equal(scopeCovers(altForm(join(copy, 'test', 'a.js')), ['lib/**'], copy), false, '换写法也不许越界');
  }
});

test('#360 工具闸：台账存一种写法、会话写在另一种写法，认得出是自己的副本', async () => {
  const sid = 'cs-360-writer';
  let handler;
  createToolGate({
    ctx: { on: (_name, fn) => { handler = fn; return () => {}; } },
    listRepos: () => [{ dir: repo }],
    loadIssues: async () => ({ issues: [{ id: '901', status: 'RUNNING', childId: sid, worktree: repo }] }),
    repoRoots: () => [home],
  });
  assert.equal(typeof handler, 'function', '闸没装上');
  // 登记里的 worktree = 另一种写法（事故里就来自从 C: 会话起的副本派单）。
  markChild(sid, { role: 'worker', label: 'issue:901', issue: '901', worktree: altCopy || copy, repo: altRepo || repo });
  const write = (target) => handler(
    { name: 'write', arguments: { file_path: target }, agent: { session: { header: { id: sid } } } },
    () => ({ kind: 'allow' }),
  ).then((out) => out ?? { kind: 'allow' });

  try {
    const inside = await write(join(copy, 'lib', 'a.js'));
    assert.notEqual(inside.kind, 'deny', `自己的副本不许判越界：${inside.reason ?? ''}`);
    const outside = await write(join(home, 'elsewhere', 'a.js'));
    assert.equal(outside.kind, 'deny', '界外仍要拒（归一不等于放行）');
  } finally {
    try { unmarkChild(sid); } catch { /* 结算失败不影响断言 */ }
  }
});

test('#360 工作区授权：清单存一种写法，副本按另一种写法判 → 认', () => {
  if (!altRepo) return;   // 拿不到「另一种写法」就没什么可比的
  mkdirSync(dirname(workspacesFile()), { recursive: true });
  writeFileSync(workspacesFile(), JSON.stringify([altRepo]));
  assert.equal(isAuthorizedWorkspaceOrChild(copy), true, '授权根之下（写法不同）');
  assert.equal(isAuthorizedWorkspaceOrChild(join(home, 'elsewhere')), false, '界外仍不认');
});
