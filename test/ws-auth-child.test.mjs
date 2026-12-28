// #140 机制①：code_constraints / code_memory 允许读授权根的子目录（副本 worktree）。
// 核心边界：必须带分隔符比较 —— `C:\repo-evil` 不能被 `C:\repo` 命中；相对路径不放行。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import assert from 'node:assert/strict';
import { basename, join, sep } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { after, test } from 'node:test';
import {
  authorizeWorkspace,
  isAuthorizedWorkspace,
  isAuthorizedWorkspaceOrChild,
  loadWorkspaces,
} from '../lib/concerto-workspaces.js';

const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
const home = await mkdtemp(join(tmpdir(), 'ws-auth-child-'));
const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, DSH_HOME: process.env.DSH_HOME };
process.env.USERPROFILE = home;
process.env.HOME = home;
// #236：`DSH_HOME` 的优先级高于 `HOME`（#234）。宿主 shell 里它通常指向真实 `~/.dsh`，不清掉
// 上面的 HOME 覆写等于没做 —— 裸 `node --test` 会读到真实授权清单（本环境已复现，主干同样红，
// 与 #236 的守卫无关）。npm test 的 helper 用 `DSH_COORDINATE_DIR` 隔离，那条优先级更高，不冲突。
if (!String(process.env.DSH_COORDINATE_DIR ?? '').trim()) delete process.env.DSH_HOME;

// 注意：不能在模块体里 finally 还原环境 —— node:test 的用例在模块体之后才跑，
// 提前还原会让用例读到真实 ~/.dsh 清单。清理放到 after()。
after(async () => {
  for (const key of ['USERPROFILE', 'HOME', 'DSH_HOME']) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  await rm(home, { recursive: true, force: true });
});

// 空清单：没配清单就没有门（与旧函数一致）
assert.equal(isAuthorizedWorkspaceOrChild(join(home, 'anything')), true);
assert.equal(loadWorkspaces().length, 0);

const root = await mkdtemp(join(home, 'repo-'));
assert.equal((await authorizeWorkspace(root)).ok, true);
assert.equal(loadWorkspaces().length, 1);

test('授权根本身 true', () => {
  assert.equal(isAuthorizedWorkspaceOrChild(root), true);
  assert.equal(isAuthorizedWorkspaceOrChild(root + sep), true);
  assert.equal(isAuthorizedWorkspaceOrChild(root + '/'), true);
});

test('根下子目录（副本）true', () => {
  assert.equal(isAuthorizedWorkspaceOrChild(join(root, '.Concerto', 'worktrees', 'issue-140')), true);
  assert.equal(isAuthorizedWorkspaceOrChild(join(root, 'sub', 'deeper')), true);
});

test('<根>-evil 不能命中', () => {
  assert.equal(isAuthorizedWorkspaceOrChild(root + '-evil'), false);
  assert.equal(isAuthorizedWorkspaceOrChild(join(root + '-evil', 'sub')), false);
  // a/../b 形式：归一后是兄弟 evil 目录，不是根的子目录
  assert.equal(isAuthorizedWorkspaceOrChild(join(root, '..', basename(root) + '-evil')), false);
});

test('兄弟目录 false', () => {
  assert.equal(isAuthorizedWorkspaceOrChild(join(home, 'other')), false);
  assert.equal(isAuthorizedWorkspaceOrChild(join(home, `${basename(root)}-sibling`)), false);
});

test('相对路径 / 空串 false（不 resolve 放行）', () => {
  assert.equal(isAuthorizedWorkspaceOrChild('.'), false);
  assert.equal(isAuthorizedWorkspaceOrChild('..'), false);
  assert.equal(isAuthorizedWorkspaceOrChild(''), false);
  assert.equal(isAuthorizedWorkspaceOrChild(join(root, '.', '..', '..', '..')), false);
});

test('精确匹配保持旧行为（子目录不放宽）', () => {
  assert.equal(isAuthorizedWorkspace(root), true);
  assert.equal(isAuthorizedWorkspace(join(root, 'sub')), false);
});

test('win/mac 大小写差异（其他平台跳过）', { skip: !caseInsensitive }, () => {
  assert.equal(isAuthorizedWorkspaceOrChild(root.toUpperCase()), true);
  assert.equal(isAuthorizedWorkspaceOrChild(root.toLowerCase() + sep + 'sub'), true);
});
