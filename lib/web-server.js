// lib/web-server.js — Concerto网页与 HTTP 层：intake 收件 + page/state/action 三条路由。
// 自 index.js 原样搬出（重构第⑥步）。路径解析助手（projectsRootDir/isWorkDir/sessionCwd）与 opRegistry
// 由 index 注入；merge/cancel/run 收口走 opRegistry（契约在 lib/ops.js）。
// 二轮拆分（#122）：实现按职责搬进 web-server-targeting/intake/panel/actions 四个模块，
// 本文件只剩对外导出簿记、installWebServer 顶层装配与尾部自跑 demo；导出面与拆分前逐名一致。
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

export {
  repoWorkspaceDir,
  resolveAuthorizedRepoDir,
  githubConfigPatch,
  collectRepos,
  sessionCwdsFile,
  resolveGithubAuthRoot,
  clearSessionAndLegacyToken,
} from './web-server-targeting.js';
import {
  repoPathKey,
  repoWorkspaceDir,
  resolveAuthorizedRepoDir,
  githubConfigPatch,
  collectRepos,
  resolveGithubAuthRoot,
  clearSessionAndLegacyToken,
} from './web-server-targeting.js';
import { installIntakeRoute } from './web-server-intake.js';
import { installPanelRoutes } from './web-server-panel.js';
import { normalizeGithub, saveGithubTo } from './concerto-github.js';
import { sessionConcertoDir, loadSessionGithub, loadSessionToken, saveSessionGithub as persistSessionGithub } from './watcher.js';

export function installWebServer(env) {
  installIntakeRoute(env);
  installPanelRoutes(env);
}

async function demo() {
  const root = resolvePath(process.cwd(), 'repo-a');
  const child = join(root, 'packages', 'child');
  const outside = resolvePath(process.cwd(), 'untrusted');
  const { repoDirs } = collectRepos(root, (parent) => parent === root ? [{ dir: child, name: 'child' }] : []);
  const bodyDir = outside;
  const bodyRepoDir = outside;
  assert.equal(resolveAuthorizedRepoDir(repoDirs, bodyRepoDir), null, 'body.dir === repoDir must not authorize an outside path');
  assert.equal(bodyDir, bodyRepoDir);
  assert.equal(resolveAuthorizedRepoDir(repoDirs, child), child, 'authorized child repo remains usable');
  assert.equal(resolveAuthorizedRepoDir(repoDirs, ''), null);
  const differentlyCased = root.toUpperCase();
  assert.equal(resolveAuthorizedRepoDir([root], differentlyCased), process.platform === 'linux' ? null : root);

  const winWorkspaces = ['C:\\Work', 'c:\\work\\nested'];
  assert.equal(repoWorkspaceDir('c:/work/repo', winWorkspaces, 'win32'), 'C:\\Work', 'Windows ownership ignores case and slash style');
  assert.equal(repoWorkspaceDir('C:/Workshop/repo', winWorkspaces, 'win32'), '', 'workspace ownership respects directory boundaries');
  assert.equal(repoWorkspaceDir('C:/Work/nested/repo', winWorkspaces, 'win32'), 'c:\\work\\nested', 'nested workspace uses longest normalized path');
  assert.equal(repoWorkspaceDir('/Work/repo', ['/work'], 'linux'), '', 'Linux ownership remains case-sensitive');
  assert.equal(repoWorkspaceDir('/work/repo', ['/work'], 'linux'), '/work');
  const currentOwner = repoWorkspaceDir('C:/Work/nested', winWorkspaces, 'win32');
  const currentGroups = [...new Set([currentOwner].filter(Boolean).map((d) => repoPathKey(d, 'win32')))];
  assert.equal(currentGroups.length, 1, 'an authorized current dir has one current group');
  const sameNameRepos = [{ dir: 'C:/Work/a/app', name: 'app' }, { dir: 'C:/Work/b/app', name: 'app' }];
  const repoIdentities = new Set(sameNameRepos.map((r) => repoPathKey(r.dir, 'win32')));
  assert.equal(repoIdentities.size, 2, 'same-name repositories retain distinct full-dir identities');

  assert.deepEqual(githubConfigPatch({ autoMerge: true }), { patch: { autoMerge: true } });
  const binding = githubConfigPatch({ repo: 'owner/repo' });
  assert.deepEqual(binding, { patch: { repo: 'owner/repo', enabled: true } });
  const normalized = normalizeGithub(binding.patch);
  assert.equal(normalized.repo, 'owner/repo');
  assert.equal(normalized.enabled, true);
  assert.ok(githubConfigPatch({ repo: 'not a repo' }).error);

  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const legacyRoot = await mkdtemp(join(tmpdir(), 'concerto-web-token-'));
  try {
    const ordinaryCwd = join(legacyRoot, 'ordinary-cwd');
    mkdirSync(ordinaryCwd, { recursive: true });
    const storeFile = join(legacyRoot, 'session-cwds.json');
    const sid = 'ordinary-sid';
    const cwdFor = () => ordinaryCwd;
    const liveRoot = await resolveGithubAuthRoot({ sid, agent: {}, sessionCwd: cwdFor, storeFile });
    assert.equal(liveRoot, ordinaryCwd, 'live ordinary cwd must be persisted by sid');
    assert.equal(JSON.parse(readFileSync(storeFile, 'utf8'))[sid], ordinaryCwd);
    for (const op of ['github', 'token', 'tokenOff']) {
      const offlineRoot = await resolveGithubAuthRoot({ sid, agent: undefined, sessionCwd: cwdFor, storeFile });
      const offlineRepos = collectRepos(offlineRoot, () => [], []);
      assert.equal(resolveAuthorizedRepoDir(offlineRepos.repoDirs, ordinaryCwd), ordinaryCwd, `${op} must keep the persisted ordinary cwd authorization`);
    }
    await persistSessionGithub(ordinaryCwd, sid, { repo: 'owner/repo', enabled: true });
    assert.equal((await loadSessionGithub(ordinaryCwd, sid)).repo, 'owner/repo', 'offline github config persists');
    const sdir = await sessionConcertoDir(ordinaryCwd, sid);
    await saveGithubTo(sdir, { token: 'session-token' });
    assert.equal(await loadSessionToken(ordinaryCwd, sid), 'session-token', 'offline token persists');
    await clearSessionAndLegacyToken(ordinaryCwd, sid);
    assert.equal(await loadSessionToken(ordinaryCwd, sid), '', 'offline tokenOff clears token');
    assert.equal((await loadSessionGithub(ordinaryCwd, sid)).repo, 'owner/repo', 'tokenOff does not unbind repo');
    for (const otherSid of ['different-sid', 'unknown-sid']) {
      const otherRoot = await resolveGithubAuthRoot({ sid: otherSid, agent: undefined, sessionCwd: cwdFor, storeFile });
      const otherRepos = collectRepos(otherRoot, () => [], []);
      assert.equal(resolveAuthorizedRepoDir(otherRepos.repoDirs, ordinaryCwd), null, `${otherSid} cannot self-authorize dir === repoDir`);
    }

    await saveGithubTo(join(legacyRoot, '.Concerto'), { token: 'legacy-only' });
    assert.equal(await loadSessionToken(legacyRoot, 'demo-sid'), 'legacy-only');
    await clearSessionAndLegacyToken(legacyRoot, 'demo-sid');
    assert.equal(await loadSessionToken(legacyRoot, 'demo-sid'), '', 'legacy fallback token must be cleared');
  } finally {
    await rm(legacyRoot, { recursive: true, force: true });
  }
  console.log('web-server repo targeting/token demo: ok');
}

if (process.argv[1] && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url)) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
