/**
 * 台账根闸（#166）：台账只落**主工作树**，副本（git linked worktree）里落一份就是假台账。
 *
 * 洞是这样来的：`workDir()` 在调用方没给 `work` 时返回**会话 cwd**，而派出去的 worker 子会话
 * cwd 就是副本（`.coordinate/worktrees/issue-N`）。于是 `code_op set id=166 status=DONE` 落在
 * 副本的 `.coordinate/issues.json` 里 —— 副本是整棵树的拷贝，自己看「已结算」，主工作树看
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

/** `git worktree list --porcelain` 的工作树路径，第 0 条是主工作树。判不出返回 []。 */
function worktreePaths(dir) {
  let out = '';
  try {
    out = execFileSync('git', ['--no-optional-locks', '-C', String(dir ?? ''), 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      windowsHide: true,
    });
  } catch {
    return []; // 不是 git 仓 / 没装 git / 超时：没有「副本」可言，放行
  }
  return out
    .split(/\r?\n/)
    .filter((line) => line.startsWith(ENTRY_PREFIX))
    .map((line) => line.slice(ENTRY_PREFIX.length).trim())
    .filter(Boolean);
}

/** 主工作树路径；判不出（非 git 仓）返回 ''。 */
export function mainWorktreeOf(dir) {
  return worktreePaths(dir)[0] ?? '';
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
    + `（副本里的会话省略 work 也会解析回副本，所以必须写明主工作树根），台账在 ${main}/.coordinate/issues.json。`,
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
  assert(mainWorktreeOf(resolve(cwd, 'no-such-repo-166')) === '', '非 git 目录判不出主工作树');
  let other = null;
  try { rethrowUnlessLedgerRoot(new Error('x')); } catch (error) { other = error; }
  assert(other?.message === 'x', '别的错误不接管');
  console.log(`demo ok：${refused ? `副本被拒（主工作树 ${main}）` : '本目录是主工作树或非 git 目录'}`);
}

// 仅在直接执行时跑 demo（被 import 时不跑）。
if (process.argv[1] && normalize(process.argv[1]).endsWith('studio-ledger-root.js')) demo();
