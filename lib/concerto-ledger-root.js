/**
 * 台账根闸（#166）：台账只落**主工作树**，副本（git linked worktree）里落一份就是假台账。
 *
 * 洞是这样来的：`workDir()` 在调用方没给 `work` 时返回**会话 cwd**，而派出去的 worker 子会话
 * cwd 就是副本（`.Concerto/worktrees/issue-N`）。于是 `code_op set id=166 status=DONE` 落在
 * 副本的 `.Concerto/issues/166.json` 里 —— 副本是整棵树的拷贝，自己看「已结算」，主工作树看
 * 「还在 RUNNING」，两份台账各说各话，谁也不知道哪份是真的。
 *
 * 归一化（改写成主工作树根）在这里是**错**的解法：调用方以为自己写的是副本，实际改了主台账，
 * 静默改掉别人看的账比报错危险。所以判据就是「dir 是不是某个仓库的非主工作树」，
 * 是就当场拒，并在回执里把主工作树路径给出来。
 *
 * 已知上限（有意不做）：只认「dir 自己就是副本工作树的根」。`work=<副本>/lib` 这种子目录
 * 判不出来（子目录不是登记过的工作树），非 git 目录也判不出来（没有「主工作树」可言）。
 * 这两类都放行 —— 多仓工作区里台账落在**子仓根**是合法布局（子仓自己是仓库根），
 * 无条件按「toplevel 必须等于 dir」收紧会误伤它。
 * ponytail: 子目录/非 git 的假台账没堵，等真出现再按 toplevel 口径收紧
 */
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { normalize, resolve } from 'node:path';

const ENTRY_PREFIX = 'worktree ';
const WINDOWSISH = process.platform === 'win32' || process.platform === 'darwin';

/**
 * 路径归一：resolve → realpath（解 junction / 符号链接）→ 正斜杠、去尾斜杠；
 * Windows/macOS 大小写不敏感，统一小写再比。realfile 不存在时退回 resolve 的结果
 * （副本被拆到一半也要能判，而不是抛）。
 */
function canonical(p) {
  let abs;
  try {
    abs = realpathSync.native(resolve(String(p ?? '')));
  } catch {
    abs = resolve(String(p ?? ''));
  }
  const flat = abs.replace(/\\/g, '/').replace(/\/+$/, '');
  return WINDOWSISH ? flat.toLowerCase() : flat;
}

/**
 * 探测 `git worktree list --porcelain`（第 0 条是主工作树）。
 * 明确不是 git 仓库 → { ok:true, paths:[] }；git/spawn 失败/超时 → { ok:false, code }。
 * 两者必须分开：调用方不能把「解析失败」当成「非 git 目录」而回退到被测目录。
 */
export function probeMainWorktree(dir, { exec = execFileSync } = {}) {
  let out = '';
  try {
    out = exec('git', ['--no-optional-locks', '-C', String(dir ?? ''), 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
      windowsHide: true,
    });
  } catch (error) {
    const status = error?.status;
    const stderr = String(error?.stderr ?? '');
    // git 明确回答「这里不是仓库」：可确认的非 git 目录，不是解析失败。
    if (status === 128 && /not a git repository/i.test(stderr)) return { ok: true, paths: [] };
    return { ok: false, code: error?.code ?? `GIT_EXIT_${status ?? 'UNKNOWN'}` };
  }
  const paths = out
    .split(/\r?\n/)
    .filter((line) => line.startsWith(ENTRY_PREFIX))
    .map((line) => line.slice(ENTRY_PREFIX.length).trim())
    .filter(Boolean);
  if (!paths.length) return { ok: false, code: 'EMPTY_WORKTREE_LIST' };
  return { ok: true, paths };
}

/** 台账根闸沿用的旧口径：判不出时不当成副本（没有「主工作树」可言）。 */
function worktreePaths(dir) {
  const probe = probeMainWorktree(dir);
  return probe.ok ? probe.paths : [];
}

/** 主工作树路径；明确非 git 返回 ''；git/spawn 解析失败抛错（不能落回被测目录）。 */
export function mainWorktreeOf(dir, opts = {}) {
  const probe = probeMainWorktree(dir, opts);
  if (!probe.ok) {
    const error = new Error(`无法解析主工作树（${probe.code}）：${dir}`);
    error.code = probe.code;
    throw error;
  }
  return probe.paths[0] ?? '';
}

/**
 * `dir` 是否位于 git linked worktree 内（主工作树的子目录不算）。
 * 判据用 git 自己的 git-dir vs git-common-dir：linked worktree 的 git-dir 在
 * `<main>/.git/worktrees/<name>`，与 common-dir 不同；主工作树（含其子目录）两者相同。
 * 不用 `--path-format=absolute`（git ≥2.31 才有），相对路径按 `-C` 后的 cwd 自行 resolve。
 * 明确「不是 git 仓库」→ { linked:false, inRepo:false }；git/spawn 失败抛
 * `WORKTREE_DETECT_FAILED`（fail-closed，调用方不得当成「非副本」放行）。
 */
export function detectLinkedWorktreeDir(dir, { exec = execFileSync } = {}) {
  let out = '';
  try {
    out = exec('git', ['--no-optional-locks', '-C', String(dir ?? ''), 'rev-parse', '--git-dir', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
      windowsHide: true,
    });
  } catch (error) {
    const status = error?.status;
    const stderr = String(error?.stderr ?? '');
    if (status === 128 && /not a git repository/i.test(stderr)) {
      return { linked: false, inRepo: false };
    }
    const err = new Error(`无法判定是否 linked worktree（${error?.code ?? `GIT_EXIT_${status ?? 'UNKNOWN'}`}）：${dir}`);
    err.code = 'WORKTREE_DETECT_FAILED';
    throw err;
  }
  const [gitDirRaw, commonDirRaw] = out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!gitDirRaw || !commonDirRaw) {
    const err = new Error(`git rev-parse 未返回 git-dir/git-common-dir：${dir}`);
    err.code = 'WORKTREE_DETECT_FAILED';
    throw err;
  }
  const baseDir = resolve(String(dir ?? ''));
  const gitDir = resolve(baseDir, gitDirRaw);
  const commonDir = resolve(baseDir, commonDirRaw);
  return { linked: canonical(gitDir) !== canonical(commonDir), inRepo: true };
}

/** `dir` 是否位于 linked worktree；判不出来抛 `WORKTREE_DETECT_FAILED`（不 fail-open）。 */
export function isLinkedWorktreeDir(dir, opts = {}) {
  return detectLinkedWorktreeDir(dir, opts).linked;
}

/**
 * 台账落点断言：`dir` 是某个仓库的**非主**工作树时抛 `LEDGER_NOT_AT_ROOT`。
 * 非 git 目录、主工作树、副本里的子目录都放行（见文件头「已知上限」）。
 */
export function assertLedgerAtRoot(dir) {
  const trees = worktreePaths(dir);
  if (trees.length < 2) return; // 没有副本的工作树：dir 不可能是副本
  const [main, ...copies] = trees;
  if (canonical(main) === canonical(dir)) return;
  if (!copies.some((copy) => canonical(copy) === canonical(dir))) return; // 主工作树的子目录
  const error = new Error(
    `台账只在主工作树，不在副本：work 指向 ${dir}，它是 ${main} 的副本（git linked worktree）。`
    + `写进副本只会造出一份假台账 —— 你这边看到「已结算」，主工作树那边还在 RUNNING，两边各说各话。`
    + `本次一个字都没落盘。改法：显式给 work=${main}`
    + `（副本里的会话省略 work 也会解析回副本，所以必须写明主工作树根），台账在 ${main}/.Concerto/issues/。`,
  );
  error.code = 'LEDGER_NOT_AT_ROOT';
  error.dir = String(dir);
  error.mainRoot = main;
  throw error;
}

/**
 * 工具层收口：台账根拒绝 → 结构化回执 `{ok:false, code, report}`；别的错误原样上抛。
 * 用法：`execute: (...) => promise.catch(rethrowUnlessLedgerRoot)`。
 */
export function rethrowUnlessLedgerRoot(error) {
  if (error?.code !== 'LEDGER_NOT_AT_ROOT') throw error;
  return { ok: false, code: error.code, report: error.message };
}

function demo() {
  const assert = (cond, label) => {
    if (!cond) throw new Error(`demo 失败：${label}`);
  };
  // demo 不预设自己跑在哪：在主工作树里跑 → 放行；在副本里跑（子会话 cwd）→ 必须被拒。
  const cwd = process.cwd();
  const main = mainWorktreeOf(cwd);
  let refused = null;
  try {
    assertLedgerAtRoot(cwd);
  } catch (error) {
    refused = error;
  }
  if (refused) {
    assert(refused.code === 'LEDGER_NOT_AT_ROOT', 'cwd 被拒时只能是这个码');
    assert(refused.mainRoot && canonical(refused.mainRoot) === canonical(main), '被拒时要报出主工作树');
    assert(rethrowUnlessLedgerRoot(refused)?.ok === false, '拒绝要能转成回执');
  } else {
    assert(main === '' || canonical(main) === canonical(cwd), '放行时本目录该是主工作树或非 git 目录');
  }
  let unresolved = null;
  try { mainWorktreeOf(resolve(cwd, 'no-such-repo-166')); } catch (error) { unresolved = error; }
  assert(unresolved, '解析主工作树失败必须抛错，不能伪装成非 git 目录');
  let other = null;
  try { rethrowUnlessLedgerRoot(new Error('x')); } catch (error) { other = error; }
  assert(other?.message === 'x', '别的错误不接管');
  console.log(`demo ok：${refused ? `副本被拒（主工作树 ${main}）` : '本目录是主工作树或非 git 目录'}`);
}

// 仅在直接执行时跑 demo（被 import 时不跑）。
if (process.argv[1] && normalize(process.argv[1]).endsWith('concerto-ledger-root.js')) demo();
