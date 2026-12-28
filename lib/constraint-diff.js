/**
 * constraint-diff —— diff 采集（#107 从 lib/concerto-constraints.js 原样搬出，
 * 纯搬家、零行为变化，doc 块随函数走）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, msgOf } from './constraint-util.js';

/**
 * 基线解析：默认依次用 `main`、`master`、`origin/main`、`origin/master` 与 HEAD 的
 * merge-base——副本里改动是先 commit 再结算的，用 `HEAD` 当基线会对着空 diff 放行。
 * GitHub Actions PR 检出只有 detached merge ref，没有本地 main，因此保留远程跟踪分支回退。
 *
 * 主/从分支都找不到时返回 null，让调用方判 UNKNOWN：退回 'HEAD' 等于只看工作区，
 * 已 commit 的改动全部隐身，空 diff 静默 PASS——那是比「判不了」严重得多的错。
 * ponytail: 只认 main/master 及其 origin 远程跟踪分支；要支持任意基线就把 base 显式传进来。
 */
export function resolveBase(dir, base) {
  const explicit = String(base ?? '').trim();
  if (explicit) return explicit;
  // #383：写死的四个名字之外还要认远端默认分支（`refs/remotes/origin/HEAD`）。
  // 不认它，develop 系仓库里一个都探不到 → 整块判定塌成「找不到基线分支」，命中 PROTECTED_CORE_UNVERIFIED
  // 把合并拒掉，读提示的人却以为要手动补一条 main。放在**最后**：能正常解析的仓库走的还是原来那几条，
  // 行为不变；这一条只救「主干不叫 main」的仓。
  const names = ['main', 'master', 'origin/main', 'origin/master'];
  try {
    const short = git(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).trim();
    if (short) names.push(short);
  } catch { /* 本地仓 / 没有 origin/HEAD：只用上面那几条 */ }
  for (const name of names) {
    try {
      const mb = git(dir, ['merge-base', name, 'HEAD']).trim();
      if (mb) return mb;
    } catch { /* 该分支不存在，试下一个 */ }
  }
  return null;
}

/**
 * @param {string} dir
 * @param {{base?:string, head?:string}} [opts]
 * @returns {{files:Array<{status:string,path:string,oldPath?:string}>, added:string[], removed:string[],
 *            addedAt:Array, removedAt:Array, error?:string}}
 */
export function collectDiff(dir, opts = {}) {
  const head = String(opts.head ?? 'WORKTREE') || 'WORKTREE';
  const base = resolveBase(dir, opts.base);
  if (!base) {
    return { files: [], added: [], removed: [], addedAt: [], removedAt: [], error: '找不到基线分支（main/master/origin/main/origin/master/origin-HEAD-指向的分支）' };
  }
  const range = head === 'WORKTREE' ? [base] : [`${base}..${head}`];
  let text = '';
  try {
    // --find-renames 显式给：rename 检测不能依赖用户 git 配置。纯重命名不产生 + 行，
    // 搬家豁免按 - 行判定；检测只减少无谓的 +/− 噪声，不影响判定语义。
    text = git(dir, ['diff', '--find-renames', '--unified=0', '--no-color', ...range]);
  } catch (error) {
    return { files: [], added: [], removed: [], addedAt: [], removedAt: [], error: msgOf(error) };
  }

  const files = [];
  const added = [];
  const removed = [];
  const addedAt = [];
  const removedAt = [];
  let cur = null;
  let newLine = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
      cur = { status: 'M', path: m ? m[2] : line.slice('diff --git '.length) };
      files.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('new file mode')) { cur.status = 'A'; continue; }
    if (line.startsWith('deleted file mode')) { cur.status = 'D'; continue; }
    // rename 必须同时留旧路径与新路径：只认新路径会让「把受保护核心/判据定义 git mv 走」
    // 在按路径比对的校验里整段隐身；删行属于旧文件，removedAt 也按旧路径归。
    if (line.startsWith('rename from ')) { cur.status = 'R'; cur.oldPath = line.slice('rename from '.length).trim(); continue; }
    if (line.startsWith('rename to ')) { cur.status = 'R'; cur.path = line.slice('rename to '.length).trim(); continue; }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { newLine = Number(hunk[1]); continue; }
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) {
      const t = line.slice(1);
      added.push(t);
      addedAt.push({ path: cur.path, line: newLine, text: t });
      newLine += 1;
      continue;
    }
    if (line.startsWith('-')) {
      const t = line.slice(1);
      removed.push(t);
      removedAt.push({ path: cur.oldPath ?? cur.path, line: 0, text: t });
    }
  }
  // 未跟踪文件在 `git diff` 里是看不见的（新文件没 add 时既不算 files 也不算 added）
  if (head === 'WORKTREE') {
    try {
      const list = git(dir, ['ls-files', '--others', '--exclude-standard'])
        .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      for (const path of list) {
        files.push({ status: 'A', path });
        let body = '';
        try { body = readFileSync(join(dir, path), 'utf8'); } catch { continue; }
        body.split(/\r?\n/).forEach((t, i) => {
          added.push(t);
          addedAt.push({ path, line: i + 1, text: t });
        });
      }
    } catch { /* 非 git 仓或权限不足：当作没有未跟踪文件 */ }
  }

  return { files, added, removed, addedAt, removedAt };
}
