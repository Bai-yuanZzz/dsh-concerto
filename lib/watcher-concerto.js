// lib/watcher-concerto.js — 进入「Concerto 语境」的幂等入口：.Concerto 骨架、仓库登记、会话绑定。
import { join } from 'node:path';
import { ensureWorkspaceDir, upsertRepo, upsertSession, sessionIdOf } from './concerto-workspace.js';
import { enrichRemotes } from './concerto-repo.js';
import { ensureFactoryRules } from './concerto-factory-rules.js';
import { runCommand } from './runner.js';
import { listRepos } from './watcher-prompt.js';

/**
 * 进入「Concerto 语境」的幂等入口：自动建 .Concerto 骨架（index.json + memory/ + sessions/<sid>/ + .gitignore），
 * 把发现的 git 仓库登进索引，并 upsert 当前会话绑定。
 * 触发点：打开面板 / 派单(submit,dispatch) / 写规则 / 开监听 / 绑 GitHub。纯读账不调它。
 * config.autoCreate=false 时整个函数不做事（退回「只在绑 GitHub 时建」）。
 */
export async function ensureConcerto(env, wsRoot, agent, patch = {}) {
  const { ctx, config } = env;
  if (!config.autoCreate) return;
  if (!wsRoot) return;
  try {
    await ensureWorkspaceDir(wsRoot);
    // 出厂纪律随包来：首启/升级只补缺，用户删过的不复活。改动发生在用户文件里，必须留痕。
    const mig = (await ensureFactoryRules(wsRoot, { disabled: config.disableFactoryRules === true }));
    if (mig.added || mig.skipped === 'budget') {
      const budgetNote = mig.skipped === 'budget' ? '；预算已满，其余未补种（skipped:budget）' : '';
      const note = `concerto: 补入 ${mig.added} 条出厂规则（${mig.existed} 条已存在、${mig.disabled} 条已被禁用${budgetNote}）`;
      ctx.logger?.info?.(note);
      console.log(note);
    }
    const sid = sessionIdOf(agent) || 'unknown';
    const repos = await enrichRemotes(listRepos(wsRoot), runCommand).catch(() => []);
    for (const r of repos) {
      const slug = r.remotes?.origin || r.remotes?.upstream || r.name;
      await upsertRepo(wsRoot, slug, { dir: r.dir, kind: 'local', remotes: r.remotes?.raw ?? {} }).catch(() => {});
    }
    await upsertSession(wsRoot, sid, { stateDir: join(wsRoot, '.Concerto'), repos: repos.map((r) => r.name), ...patch });
  } catch { /* 索引层失败不影响主流程 */ }
}

/**
 * 把一个「会话 ↔ GitHub 源」绑定记进工作区级 .Concerto 索引。
 * wsRoot = 会话 cwd（工作区根）；多仓库工作区的仓库发现由 concerto-repo 负责。
 */
export async function recordSessionBinding(env, wsRoot, agent, gh) {
  const { config } = env;
  try {
    if (gh?.repo && config.autoCreate) {
      await ensureWorkspaceDir(wsRoot);
      await upsertRepo(wsRoot, gh.repo, { dir: wsRoot, kind: 'local', remotes: { origin: gh.repo } });
    }
    await ensureConcerto(env, wsRoot, agent, { boundRepo: gh?.enabled ? (gh.repo ?? '') : '' });
  } catch { /* 索引层失败不影响监听本身 */ }
}
