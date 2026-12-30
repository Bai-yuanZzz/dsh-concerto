/**
 * 副本生命周期：建/复用/提交/清理/拆除，以及「干净 ≠ 可拆」的未合并闸。
 *
 * 从 lib/concerto-dispatch.js 拆分而来（#89），纯搬家，未改逻辑。
 */

import { normalizeIssueId } from './concerto-ids.js';
import { normalizePath } from './session-roles.js';
import { scopeCovers, scopesOfIssue } from './concerto-tool-gate.js';
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { loadIssues, upsertIssue, loadPrMode } from './concerto-store.js';

// ---- #366：同一对 (repo, base, head) 只算一次 ------------------------------------------
// 合并闸对一条用例会把 patchId/worktreeState 问十来遍，每问一遍都是 2–4 个 git 子进程，
// `git diff` 还要把整段 diff 读进内存。这里只做**进程内**记忆化：不做常驻服务、不落盘 ——
// 跨进程复用会把「别的进程刚改过这棵树」藏起来，那是另一类 bug。

const SHA1_RE = /^[0-9a-f]{40}$/i;

/** `CONCERTO_GIT_SPAWN_TRACE=1` 时累计 git 子进程数并打 stderr；关着时只多一次字符串比较。 */
const spawnTraceOn = () => process.env.CONCERTO_GIT_SPAWN_TRACE === '1';
let gitSpawnCount = 0;
function tallySpawn(label) {
  if (!spawnTraceOn()) return;
  gitSpawnCount += 1;
  process.stderr.write(`[git-spawn #${gitSpawnCount}] ${label}\n`);
}
/** 只读探针（测试 / demo 用）：当前累计的 git 子进程数。 */
export function gitSpawnCountNow() { return gitSpawnCount; }
/** 归零计数器（只在 `CONCERTO_GIT_SPAWN_TRACE=1` 下有内容）。 */
export function resetGitSpawnCount() { gitSpawnCount = 0; }

/**
 * 缓存键的目录锚：realpath 折掉 symlink / `..` / 相对写法，Windows 再折大小写
 * （同一棵树经 `C:\` 与符号链接两条路进来时必须命中同一个键，见 #360）。
 */
function dirKeyOf(dir) {
  let abs;
  try { abs = realpathSync(String(dir)); } catch { abs = resolve(String(dir)); }
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

const CACHE_CAP = 500;
/** 纯缓存：满了整清，语义上只可能是「重算一次」——记错比算错更贵。 */
function cachePut(map, key, value) {
  if (map.size >= CACHE_CAP) map.clear();
  map.set(key, value);
}

const patchIdCache = new Map(); // `${dirKey}|${baseSha}|${headSha}` → { ok, patchId }/'' 结果
// #383（#379 审校 LOW）：键是 `${dirKey}|resolve|${请求的 baseline}`（`reviewBaseRef` 写、`dropGitCache` 清）。
// 不是 `${dirKey}|baseline` —— 那是 #379 之前 `baselineRefOf` 的形态，已经删了；旧注释留在原处会骗下一个读的人。
const baselineCache = new Map();

/**
 * 清掉某棵树的全部缓存条目 —— **写操作之后唯一该调的一处**。
 *
 * 写操作会改写 HEAD/index/工作区，而缓存键虽然也吃这三样，仍然在这里主动清一遍：
 * 不依赖「键一定跟着变」这种推导（index 被 `git add` 重写、mtime 粒度不够都会让推导落空）。
 * @param {string} dir 仓库根 / 副本目录（与查询时传的路径同一棵树即可，不必逐字相同）
 */
export function dropGitCache(dir) {
  if (!dir) return;
  const prefix = `${dirKeyOf(dir)}|`;
  for (const map of [patchIdCache, baselineCache]) {
    for (const key of [...map.keys()]) if (key.startsWith(prefix)) map.delete(key);
  }
}

/**
 * 副本当前状态：`HEAD` 的 sha + 工作区是否干净。
 *
 * 这是「审校结论绑定不可变对象」的地基（照 GitHub 的 stale-review）：结论记的是当时那个
 * commit，副本之后再有提交/未提交改动，这份结论就不该再算数。取不到（非 git / 无 git）返 null，
 * 调用方按「绑定不了」处理，不许当成没问题。
 *
 * 用 execFileSync 而不是 shell 字符串：路径带空格、带引号都不用转义，也没有注入面。
 *
 * #366：这份**不缓存**，每个调用都真跑。`clean` 是一条闸的输入（`concerto-review-record.js:248`
 * 的 REVIEW_DIRTY_COPY：副本脏就不许把 PASS 绑上去），而「有没有人刚往子目录深处改了一个文件」
 * 只有 `git status` 能看出来 —— 廉价键（HEAD / index / 根目录 mtime）全都不动。所以闸这条路径
 * 不许吃缓存：只读 sha 的调用方请改用 `headShaOf`（它只回 sha，压根没有 `clean` 可读）。
 *
 * @param {string} worktree
 * @returns {{sha:string, clean:boolean, dirty:string[], dirtyCount:number}|null}
 */
export function worktreeState(worktree) {
  const wt = String(worktree ?? '').trim();
  if (!wt || !existsSync(wt)) return null;
  const run = (args, label) => {
    tallySpawn(`${label} ${wt}`);
    return execFileSync('git', ['--no-optional-locks', '-C', wt, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
  };
  try {
    const sha = String(run(['rev-parse', 'HEAD'], 'worktreeState:rev-parse')).trim();
    if (!sha) return null;
    const porcelain = String(run(['status', '--porcelain', '-uall'], 'worktreeState:status'));
    const dirty = porcelain.split('\n').map((s) => s.trim()).filter(Boolean);
    // #194：dirty 只留前 5 项给回执看，dirtyCount 是真总数 —— 别拿截断后的长度报「N 项」。
    return { sha, clean: dirty.length === 0, dirty: dirty.slice(0, 5), dirtyCount: dirty.length };
  } catch { return null; }
}

/**
 * 副本 HEAD 的 sha —— **只回 sha**，一条 `rev-parse`，不读工作区、也不缓存。
 *
 * #367（#366 审校遗留）：这里是原来的 `worktreeStateCached`，它把 `clean/dirty` 一起缓存，而键
 * 只看 index 指纹与根目录 mtime —— 往**已存在的子目录深处**改一个文件两个键都不动，命中时就会
 * 报 `clean:true` 而真值是 false。当时护栏只是一条注释 + 一条源码字符串断言，等于劝告。
 *
 * 收窄成只回 sha 之后，缓存本身也没有存在理由了：命中判定得先 `rev-parse` 出 sha（否则键无从算起），
 * 于是「命中」与「不命中」都是 1 个子进程；留着只多两次 statSync 和一张会记错的表。所以删掉缓存，
 * 「拿 sha 的地方顺手读 clean」在返回值形状上变成不可能 —— 机制层堵住，而不是靠注释劝。
 *
 * 要 `clean` 请调不缓存的 `worktreeState`（脏树闸走那条）。
 * @param {string} worktree
 * @returns {{sha:string}|null} 取不到（非 git / 无 git）→ null，调用方按「绑定不了」处理
 */
export function headShaOf(worktree) {
  const wt = String(worktree ?? '').trim();
  if (!wt || !existsSync(wt)) return null;
  try {
    tallySpawn(`headSha ${wt}`);
    const sha = String(execFileSync('git', ['--no-optional-locks', '-C', wt, 'rev-parse', 'HEAD'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    })).trim();
    return sha ? { sha } : null;
  } catch { return null; }
}

/** 同一棵树的 git 调用通道（argv 数组，不经 shell）。 */
function gitRunner(wt) {
  return (args, label, input) => {
    tallySpawn(`${label} ${wt}`);
    return execFileSync('git', ['--no-optional-locks', '-C', wt, ...args], {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      ...(input === undefined ? {} : { input }),
    });
  };
}

/**
 * 缺省要探的基线分支名 —— 先问远端默认分支，读不到才回落 main / master（#383）。
 *
 * `refs/remotes/origin/HEAD` 是 `git clone` 照远端 HEAD 抄下的符号引用（形如 `origin/develop`），
 * 是唯一能直接说出「这个仓的主干叫什么」的东西。不看它，develop 系仓库就只能探到 main，
 * 写侧把基线落成 `origin/main` 而闸侧守着 `origin/develop` —— 同一份内容两个 patch-id，
 * PR 停在 Expected（#379 事后审校的 HIGH）。
 *
 * `why` 只在这一条路径上带出来：它就是「基线为什么是 develop」的答案，随 `review.baseNote` 入账（#383 LOW）。
 *
 * origin/HEAD 的名字是**追加**在 main / master 之前，不是替换（#383 审校 MEDIUM）：`origin/HEAD` 可以悬空 ——
 * 远端删过默认分支、或 `fetch --prune` 把旧默认分支的远端跟踪分支清掉，symref 还指着 `origin/<已删分支>`。
 * 那种仓 `refs/heads/main` 与 `refs/remotes/origin/main` 都在，只留 headName 会报 `BASE_NOT_FOUND`，
 * 写侧恒落 `UNKNOWN:`、闸侧恒 `REVIEW_UNVERIFIED`，整仓拒合并，提示还让人去补一条已删的分支。
 * 探不到 headName 就继续试 main / master —— 这条回落是原来就走得通的路径，不能因为多了个头名就丢掉。
 */
function defaultBaseNames(run) {
  try {
    const short = String(run(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], 'reviewBase:symref')).trim();
    const name = short.replace(/^origin\//, '');
    if (name && name !== short) {
      const names = [name, ...['main', 'master'].filter((n) => n !== name)];
      return { names, head: name, why: `origin/HEAD → ${short}（远端默认分支）` };
    }
  } catch { /* 本地仓 / 老 clone 没有 origin/HEAD：回落探测 */ }
  return { names: ['main', 'master'], head: '', why: '' };
}

/**
 * 同一条缺省决策的**工作区版**（#382）：给闸侧「先去 origin 抓哪个分支」用。
 *
 * 抓取清单必须和解析同源。清单另抄一份 `['main','master']` 时，`origin/HEAD` 指 develop 的仓就会这样：
 * 解析落到 `origin/develop`，而抓取只刷新 `origin/main` → 闸侧拿一条**没刷新**的远端跟踪分支算指纹，
 * 与写侧那次的 develop 基底对不上 → `REVIEW_STALE` 拒盖。这正是「改缺省只改一半」的形态（#383 落地
 * `defaultBaseNames` 之后，pr-create 里那句写死的清单就是最后半处）。
 */
export function defaultBaseNamesOf(worktree) {
  const wt = String(worktree ?? '').trim();
  if (!wt || !existsSync(wt)) return { names: ['main', 'master'], head: '', why: '' };
  return defaultBaseNames(gitRunner(wt));
}

/**
 * 审校指纹的基线引用 —— **全仓唯一来源**（#379）。
 *
 * 根源：闸侧曾把基线钉在 `origin/<base>`（#375），写侧 `patchIdOf` 默认仍探本地 `refs/heads/main`。
 * 而闸自己就要求「先 merge origin/main 再落 REVIEW」，于是分支并过上游之后，两侧对同一份内容
 * 算出不同 patch-id → 补盖判 `REVIEW_STALE` → 零状态 → 必需检查武装后 PR 永远 Expected。
 * 这不是边界情况，是规定工作流的必经路径。所以只留这一处决策，写侧与闸侧共用：
 * 先在 origin 找同名分支，没有 origin 才回落本地同名分支，回落必须带 `baseNote`。
 *
 * #383：缺省（调用方没说 base）先认 `refs/remotes/origin/HEAD` 指的那条，读不到才 main / master；
 * 写死这两个名字等于让 develop 系仓库的写侧恒落 `origin/main`，与闸侧的 develop 基底永久错配。
 *
 * 失败码分开（不许塌成一个）：没有 origin 远端 = `NO_ORIGIN`；有 origin 但它没有这条分支 =
 * `BASE_NOT_FOUND`；副本目录根本不在 = `NO_WORKTREE`（#379 审校：别把「目录没了」报成「分支不在」，
 * 那会把「去 origin 补个分支」这类指引带到错方向）。
 *
 * @param {string} worktree
 * @param {{base?:string}} [opts] base：写侧落账的 `review.patchBase` 或 PR 读回的 `baseRefName`；缺省先读 `refs/remotes/origin/HEAD` 指的那条，再试 main / master
 * @returns {{ok:true, ref:string, baseNote?:string}|{ok:false, code:'NO_ORIGIN'|'BASE_NOT_FOUND'|'NO_WORKTREE', reason:string}}
 */
export function reviewBaseRef(worktree, opts = {}) {
  const wt = String(worktree ?? '').trim();
  if (!wt || !existsSync(wt)) return { ok: false, code: 'NO_WORKTREE', reason: '副本目录不存在' };
  const run = gitRunner(wt);
  const probe = (ref) => {
    try {
      run(['rev-parse', '--verify', '--quiet', ref], 'reviewBase:probe');
      return true;
    } catch { return false; }
  };
  const named = String(opts.base ?? '').trim().replace(/^refs\/heads\//, '').replace(/^origin\//, '');
  // 解析结论按「目录 + 请求的 baseline」记：命中就一次子进程都不起（#366 的缓存纪律同样适用）。
  // 缺省那条也缓存：origin/HEAD 被改写（远端换默认分支）属于写操作，改完要 `dropGitCache`。
  const cacheKey = `${dirKeyOf(wt)}|resolve|${named}`;
  const cached = baselineCache.get(cacheKey);
  if (cached) return { ...cached };
  // #383：缺省的名字必须问远端默认分支（origin/HEAD），写死 main/master 会让 develop 系仓库永久错配。
  const decided = named ? { names: [named], head: '', why: '' } : defaultBaseNames(run);
  const names = decided.names;
  // `why` 只在命中的就是 origin/HEAD 指名的那条时才算数：悬空 symref 回落到 main 时，
  // 「origin/HEAD → origin/gone」不能当成这条基线的由来写进账（那是假解释）。
  const whyFor = (name) => (decided.head && name === decided.head ? decided.why : '');

  for (const name of names) {
    if (probe(`refs/remotes/origin/${name}`)) {
      const hit = { ok: true, ref: `origin/${name}`, ...(whyFor(name) ? { baseNote: whyFor(name) } : {}) };
      cachePut(baselineCache, cacheKey, hit);
      return { ...hit };
    }
  }

  let hasOrigin = true;
  try {
    run(['remote', 'get-url', 'origin'], 'reviewBase:origin-probe');
  } catch { hasOrigin = false; }

  for (const name of names) {
    if (!probe(`refs/heads/${name}`)) continue;
    const why = whyFor(name);
    const baseNote = hasOrigin
      ? `origin 上没有 ${name}${why ? `（${why}）` : ''}，回落到本地 ${name}`
      : `没有 origin 远端，用本地 ${name}`;
    const hit = { ok: true, ref: `refs/heads/${name}`, baseNote };
    // 没有远端时本地分支是稳定结论，可以记；有远端时它只是「这次没抓到」的临时结果，
    // 下次 fetch 就可能出现 origin/<name> —— 那种不缓存，否则回落会钉死成误判的源头。
    if (!hasOrigin) cachePut(baselineCache, cacheKey, hit);
    return { ...hit };
  }
  return hasOrigin
    ? { ok: false, code: 'BASE_NOT_FOUND', reason: `origin 上没有 ${names.join(' / ')} 分支` }
    : { ok: false, code: 'NO_ORIGIN', reason: `没有 origin 远端，本地也没有 ${names.join(' / ')} 分支` };
}

/**
 * 被审 diff 的内容指纹（`git patch-id --stable`）。
 *
 * 为什么不绑 sha：副本 rebase、补一条与改动无关的提交都会换 sha，但「本分支要合进主干的那组
 * 改动」一点没变 —— 拿 sha 判过期只会让审校空转重审（#138 两轮、#135 一轮）。patch-id 只对
 * diff 内容求哈希，内容不变它就相等，所以 PASS 绑它才能在 rebase 后继续有效。
 *
 * diff 区间固定为 `merge-base(base, head)..head`：主干前进不影响「本分支带了什么」。
 * 全程 execFileSync + argv 数组，不经 shell（判据闸禁 shell 管道）。
 *
 * #379：基线**只有一个来源** —— 缺省/纯分支名一律经 `reviewBaseRef`（origin 优先、回落带 baseNote），
 * 闸侧 `prHeadPatchId` 也用它。两侧各挑一个 ref 会让「并过上游」的必经路径算出差两个 patch-id。
 *
 * @param {string} worktree
 * @param {string} [base] 基线：分支名（**经 `reviewBaseRef` 统一解析**，origin 优先）、
 *   已带来源的引用（`origin/…` / `refs/…`，原样用）或 40 位 sha；缺省按 `reviewBaseRef` 解析
 * @param {string} [head] 被审的版本；缺省 HEAD
 * @returns {{ok:boolean, patchId?:string, code?:string, reason?:string}}
 *   空 diff → `{ok:true, patchId:''}`（没内容可哈希 ≠ 判不了）；
 *   git 跑不动 / 找不到基线 → `{ok:false}` + `code`（`NO_WORKTREE` / `NO_ORIGIN` / `BASE_NOT_FOUND`，判不了 ≠ 通过）。
 *
 * 记忆化（#366）：键是 `${目录}|${baseSha}|${headSha}` —— **必须是解出来的 sha**，不许用分支名
 * 或相对引用作键（`main` 会前进，`HEAD` 会换）。所以命中判定的前提是先 rev-parse；入参本身就是
 * 40 位 sha 时连这一步都省，命中缓存一次子进程都不起。命中不了才真跑 `diff` + `patch-id`，
 * 而且用三点号 `A...B`（git 内部取 merge-base）把原来那次单独的 `merge-base` 子进程也省掉。
 */
export function patchIdOf(worktree, base, head = 'HEAD') {
  const wt = String(worktree ?? '').trim();
  if (!wt || !existsSync(wt)) return { ok: false, code: 'NO_WORKTREE', reason: '副本目录不存在' };
  const run = gitRunner(wt);
  try {
    const rawBase = String(base ?? '').trim();
    let ref = '';
    let baseSha = SHA1_RE.test(rawBase) ? rawBase.toLowerCase() : '';
    if (!baseSha) {
      // 只有**带来源**的引用才算显式基线：`refs/…`、`origin/…`。别用 includes('/')：`release/2.0`
      // 这类分支名会被当成引用原样 diff，绕开 reviewBaseRef 的 origin 优先（#379 审校 LOW）。
      if (/^(refs\/|origin\/)/.test(rawBase)) ref = rawBase;
      else {
        const resolved = reviewBaseRef(wt, { base: rawBase });
        if (!resolved.ok) return { ok: false, code: resolved.code, reason: resolved.reason };
        ref = resolved.ref;
      }
    }
    const headRef = String(head ?? '').trim() || 'HEAD';
    let headSha = SHA1_RE.test(headRef) ? headRef.toLowerCase() : '';
    const unresolved = [...(baseSha ? [] : [ref]), ...(headSha ? [] : [headRef])];
    if (unresolved.length) {
      // 一次 rev-parse 解出全部未知引用：分支名只当「怎么解」，缓存的键永远是解出来的 sha。
      const shas = String(run(['rev-parse', ...unresolved.map((r) => `${r}^{commit}`)], 'patchId:rev-parse'))
        .trim().split('\n').map((s) => s.trim()).filter(Boolean);
      if (shas.length !== unresolved.length) {
        return { ok: false, reason: `解析引用失败：${unresolved.join(', ')}` };
      }
      let i = 0;
      if (!baseSha) baseSha = shas[i++];
      if (!headSha) headSha = shas[i++];
    }
    const key = `${dirKeyOf(wt)}|${baseSha}|${headSha}`;
    const hit = patchIdCache.get(key);
    if (hit) return { ...hit };
    // 三点号 = `diff $(merge-base base head) head`：与原实现逐字节同值，少一次子进程。
    const diff = String(run(['diff', '--no-color', `${baseSha}...${headSha}`], 'patchId:diff'));
    if (!diff.trim()) {
      const empty = { ok: true, patchId: '' };
      cachePut(patchIdCache, key, empty);
      return { ...empty };
    }
    // patch-id 对整段 diff 输出 `<patchid> <sha>`（喂的是裸 diff 时只有第一列有意义）。
    const patchId = String(run(['patch-id', '--stable'], 'patchId:patch-id', diff)).trim().split(/\s+/)[0] ?? '';
    if (!patchId) return { ok: false, reason: 'git patch-id 没有输出' };
    const value = { ok: true, patchId };
    cachePut(patchIdCache, key, value);
    return { ...value };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200) };
  }
}

/**
 * 判断目录是不是本机 git 工作树。
 * 先看 `.git`（零成本）；没有再用 `git rev-parse --is-inside-work-tree` 兜（能认出子目录）。
 * 拿不到 runCommand 时只信 `.git` 的存在性。
 * @param {string} dir
 * @param {Function|null} runCommand
 * @returns {Promise<boolean>}
 */
export async function isGitWorkTree(dir, runCommand) {
  if (!dir) return false;
  try {
    if (existsSync(`${dir}/.git`) || existsSync(`${dir}\\.git`)) return true;
  } catch { /* 忽略 */ }
  if (typeof runCommand !== 'function') return false;
  try {
    const r = await runCommand('git rev-parse --is-inside-work-tree', { cwd: dir, timeoutMs: 15000 });
    return r?.code === 0 && String(r?.stdout ?? '').trim() === 'true';
  } catch {
    return false;
  }
}

/**
 * 分支 `issue-<id>` 上还有多少提交没进主干（`main..issue-<id>`，没有 main 试 master）。
 *
 * 「副本干净」不等于「可以拆」：实现者已 commit 的成果全在那条分支上，`git worktree remove`
 * 之后紧接着的 `git branch -D` 会把它变成没有引用指向的孤儿提交（#86 实证：审校就这么审到了空 diff）。
 *
 * @returns {Promise<number|null>} 提交数；`null` = 判不了（不是 git / 找不到主干分支 / git 跑不动），
 *   调用方必须保持原有行为 —— 判不了不能当成「有成果」也不能当成「没成果」。
 */
async function unmergedRange(dir, issueId, runCommand) {
  const id = normalizeIssueId(issueId);
  if (!id || !dir || typeof runCommand !== 'function') return null;
  const branch = `issue-${id}`;
  // gate: safe branch 由上一行 normalizeIssueId 归一（不在模板里，判据回溯看不到）；双引号包裹
  const exists = await runCommand(`git rev-parse --verify --quiet "refs/heads/${branch}"`, { cwd: dir, timeoutMs: 15000 }).catch(() => null);
  if (exists?.code !== 0) {
    // 分支本身不存在：没有可保留的成果（这是 0，不是判不了）。
    return exists?.code === 1 ? { branch, base: null, gone: true } : null;
  }
  for (const base of ['main', 'master']) {
    // gate: safe base 取自本行写死的字面量数组，不接外部输入；双引号包裹
    const hasBase = await runCommand(`git rev-parse --verify --quiet "refs/heads/${base}"`, { cwd: dir, timeoutMs: 15000 }).catch(() => null);
    if (hasBase?.code === 0) return { branch, base };
  }
  // ponytail: 主干只认 main/master 两个字面量；默认分支叫别的（如 trunk）时一律「判不了」。
  // 升级路径：再问 `git symbolic-ref --short HEAD` 当第三个候选（现在没做，免得把「已合进 main、
  // 但 HEAD 在 develop」的分支误判成未合并，卡死不清理的老单）。
  return { branch, base: null };
}

export async function unmergedCount(dir, issueId, runCommand) {
  const range = await unmergedRange(dir, issueId, runCommand);
  if (!range) return null;
  if (range.gone) return 0;
  if (!range.base) return null;
  // gate: safe base 是写死字面量、branch 经 normalizeIssueId 归一；双引号包裹
  const r = await runCommand(`git rev-list --count "${range.base}..${range.branch}"`, { cwd: dir, timeoutMs: 20000 }).catch(() => null);
  const n = Number(String(r?.stdout ?? '').trim());
  return r?.code === 0 && String(r?.stdout ?? '').trim() !== '' && Number.isFinite(n) ? n : null;
}

/**
 * 分支 `issue-<id>` 上未合进主干的提交（#241）：删除副本/分支前要能点名「即将丢掉哪几笔」。
 * 返回 `{count, base, commits}`；`null` = 判不了（同 {@link unmergedCount}）。
 * @param {number} [limit] 回执里最多列几个 sha（count 仍是全量）
 */
export async function unmergedCommits(dir, issueId, runCommand, limit = 10) {
  const range = await unmergedRange(dir, issueId, runCommand);
  if (!range) return null;
  if (range.gone) return { count: 0, base: null, commits: [] };
  if (!range.base) return null;
  // gate: safe base 是写死字面量、branch 经 normalizeIssueId 归一；双引号包裹
  const r = await runCommand(`git rev-list "${range.base}..${range.branch}"`, { cwd: dir, timeoutMs: 30000 }).catch(() => null);
  if (r?.code !== 0) return null;
  const all = String(r?.stdout ?? '').split('\n').map((s) => s.trim()).filter(Boolean);
  return { count: all.length, base: range.base, commits: all.slice(0, Math.max(1, limit)) };
}

/**
 * 「分支曾经存在过」的证据 —— 只认可证明存在的东西（#238）。
 *
 * 台账行只证明「登记过」：分支可能从没建过。以前拿台账 progress/report/review 当痕迹，
 * 于是 #188/#192 那种「新单被拒成 WORKTREE_BRANCH_GONE」只能靠人手动 `git branch` 才过得去；
 * 真丢了成果的场景反而和它一模一样，毫无区分。证据只认两类：
 *  - reflog：`git branch -D` 连 log 文件一起删，能留下的现场是「ref 没了、log 文件还在」
 *    （手工删 ref、仓库被拷/恢复过）。这时 `git reflog show <branch>` 报 unknown revision，
 *    所以直接读 log 文件本身 —— 那就是 reflog 的存储，`git reflog show` 读的也是它。
 *  - 副本目录残留：`.Concerto/worktrees/<id>` 还在。分支与 log 都没了时它只能证明「碰过」，
 *    证明不了有提交成了孤儿，所以措辞不许说「可能成了孤儿」。
 * `git fsck --lost-found` 不做：悬空提交不带分支名，证明不了属于哪根分支，千提交仓库上还慢。
 *
 * @returns {Promise<null|{kind:'reflog',logPath:string,last:string}|{kind:'worktree',worktree:string}>}
 */
async function branchTraceOf(dir, issueId, runCommand) {
  const br = `issue-${issueId}`;
  try {
    // gate: safe issueId 已过 normalizeIssueId；双引号包裹
    const gp = await runCommand(`git rev-parse --git-path "logs/refs/heads/${br}"`, { cwd: dir, timeoutMs: 15000 });
    if (gp?.code === 0) {
      const logPath = resolve(dir, String(gp.stdout ?? '').trim());
      try {
        const lines = readFileSync(logPath, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean);
        if (lines.length) return { kind: 'reflog', logPath, last: lines[lines.length - 1] };
      } catch { /* 没有 log 文件 = 没有 reflog 证据 */ }
    }
  } catch { /* 查不到就是没证据 */ }
  const wtPath = join(dir, '.Concerto', 'worktrees', br);
  if (existsSync(wtPath)) return { kind: 'worktree', worktree: wtPath };
  return null;
}

/** 分支没了、但有存在证据 → 拒，并把**实际查到的**证据原样附上（不用「可能」）。 */
function branchGoneResult(issueId, trace) {
  const br = `issue-${issueId}`;
  const reason = trace.kind === 'reflog'
    ? [
      `分支 ${br} 曾经存在但当前不存在：reflog 文件 ${trace.logPath} 里还留着「${trace.last}」。`,
      '先确认那些提交要不要：git fsck --lost-found（按上面的 sha 找悬空提交）；git log --all --oneline。',
      `确认不要了再手动重建：git branch "${br}" <要接上的提交>（插件不替你猜哪条是该留的成果）。`,
    ]
    : [
      `分支 ${br} 不存在，只剩副本目录残留：${trace.worktree}。`,
      // 措辞纪律：只剩目录时证明不了有提交成了孤儿，reason 里就不许出现那个词。
      '分支与 reflog 都查不到 —— 没有任何可找回的提交证据。',
      `确认目录没用再拆：git worktree remove --force "${trace.worktree}"；之后再派单会按新单从当前 HEAD 建 ${br}。`,
    ];
  return { ok: false, code: 'WORKTREE_BRANCH_GONE', reason: reason.join('\n') };
}

/**
 * 台账里「这份成果已经出过本机」的痕迹（#414）。
 *
 * 分支被清理（`cleanupMergedPrCopies` → `deleteBranch:true`，把分支 ref、reflog 文件、副本目录
 * 一起删干净）之后重派单：`branchTraceOf` 三条证据全空 → 被当成「全新单」从当前 HEAD 建空分支，
 * 本地提交变孤儿（只剩远端同名分支或 merge commit 能追），审校员对着空树审 —— #403 的实证路径。
 * 判据只认机器写过的字段，不从 progress/report 散文里猜（#238 的纪律）。
 *
 * DONE **不**豁免（#414 二审）：清理链删分支的前提恰好是 `status===DONE && remoteMerged===true`
 * （`lib/watcher-sync.js:61`，开关在 `:66-67`），所以关单态正是这条判据最该生效的现场。
 * 以前这里对 DONE 早退、指望「已有守卫会回 ISSUE_ALREADY_CLOSED」，而那个守卫在**写台账**入口，
 * 派单入口没有 —— 于是空分支先建出来，拒因才回来。现在两道各拒一次，互不指望：
 * 派单/备单入口见 `lib/tools-concerto-dispatch.js` 与 `lib/concerto-dispatch-bind.js` 的 DONE 闸，
 * 副本层见本函数。
 *
 * 三审（fail-closed）：台账读不到 / 解析失败**不等于**「没有痕迹」。`loadIssues` 的 `readErrors`
 * 非空即判不了 —— 回 `{ unreadable }`，由 `ensureWorktree` 拒建分支（`LEDGER_UNREADABLE`）。
 * 只有「读到了、但没有未合并的外证」才是真的无痕迹（回 `null`，按新单建）。
 *
 * 「外证」只认**未合并**的那两种（#414 CI 实证）：`headSha` 在，或 `prNumber` 且
 * `remoteMerged !== true`。`mergeCommit` / `remoteMerged===true` 恰恰是「已经进主干」的证据 ——
 * 从当前 HEAD 另起分支不丢任何东西（旧成果已在 main 里），拿它拦只会把「本地重开的 DONE 单」
 * 误判成成果被顶掉；那一半已由派单/备单入口的 DONE 闸挡住，不必在这里再拦一遍。
 */
async function publishedTraceOf(dir, issueId) {
  let data;
  try {
    data = await loadIssues(dir);
  } catch (error) {
    // 三审（fail-closed）：判不了 ≠ 没痕迹 —— 台账读不动时不许按「全新单」建分支。
    return { unreadable: `台账读不了：${String(error?.message ?? error)}` };
  }
  const broken = Array.isArray(data?.readErrors) ? data.readErrors : [];
  // 只认「可能是这一单的行」：别的单坏掉不该拦住本单（一行坏档案卡死整仓派单不是 fail-closed 是自伤）。
  const mine = broken.filter((item) => {
    const name = String(item?.file ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
    return name.startsWith(`${issueId}.json`) || name.startsWith(`${issueId}~`);
  });
  if (mine.length) {
    return { unreadable: mine.map((item) => `${item?.file ?? '?'}（${item?.reason ?? '读不出来'}）`).join('；') };
  }
  const row = (Array.isArray(data?.issues) ? data.issues : [])
    .find((item) => String(item?.id ?? '') === String(issueId));
  if (!row || typeof row !== 'object') return null;
  const head = String(row.headSha ?? '').trim();
  const merge = String(row.mergeCommit ?? '').trim();
  const pr = row.prNumber ? `#${row.prNumber}` : '';
  const remoteMerged = row.remoteMerged === true;
  // 只认「未合并的外证」：mergeCommit / remoteMerged===true 是已进主干的证据，不算 trace。
  if (!head && !(pr && !remoteMerged)) return null;
  return { head, merge, pr, remoteMerged };
}

/** 分支没了、台账说成果已出过本机 → 拒建空分支，把「哪份成果在哪」原样写进原因。 */
function publishedBranchGoneResult(issueId, t) {
  const br = `issue-${issueId}`;
  const where = [
    t.head ? `headSha ${t.head}` : '',
    t.merge ? `mergeCommit ${t.merge}` : '',
    t.pr ? `PR ${t.pr}` : '',
    t.remoteMerged ? 'remoteMerged=true' : '',
  ].filter(Boolean).join('、');
  const resume = t.head || t.merge;
  return {
    ok: false, code: 'BRANCH_PUSHED_ALREADY',
    reason: [
      `分支 ${br} 不存在，reflog 与副本目录也都没了，但台账说这单的成果已经出过本机（${where}）。`,
      `这时从当前 HEAD 建 ${br} 会把「已落地」演成「全新单」：本地提交成孤儿、审校只能审到空 diff（#414）。`,
      resume
        ? `要接着这批成果做：git branch "${br}" ${resume}（插件会复用这条分支，不再重建），再派单。`
        : `要接着这批成果做：先 git branch "${br}" <提交>，再派单（插件会复用，不再重建）。`,
      `确认这一单要从当前 HEAD 另起：git branch "${br}" HEAD 之后照常派单。`,
      '查清楚现场：git log --all --oneline；git fsck --lost-found',
    ].join('\n'),
  };
}

/**
 * 记进台账 / 会话登记的副本路径统一存**真实路径**（#360）。
 *
 * 事故形态：工作区根 `C:\...\dsh-agent-team-autonomy` 是指向 `D:\DSH\dsh-agent-team-autonomy` 的
 * symlink，`dir` 是 C: 形态而派出去的会话 cwd 是 D: 形态，于是「同一个副本」在台账与运行时是
 * 两个字符串，工具闸/写域判定把它当越界。落盘只存一种写法（真身），下游就不必各自归一。
 * realpath 解不出来（权限/半拆）时**保持原值**并打标记：绝不因为归一失败就把派单搞挂。
 */
function ledgerWorktreePath(p) {
  try {
    return { worktree: realpathSync.native(p) };
  } catch {
    return { worktree: p, worktreeRealpathFailed: true };
  }
}

/**
 * 新建分支的基座 —— prMode 下取**远端默认分支的提交**，取不到回落本地 HEAD（#424）。
 *
 * 为什么：prMode 里合并发生在 GitHub 侧（squash），本地 main 只在有人手动 ff 时才前进，
 * 于是「从本地 HEAD 开副本」系统性落后 `origin/main` —— 副本缺的正好是它要复用的那部分代码，
 * 到 PR 合并时才以冲突的形式暴露（#423 实测：副本建在 `f5dcd17`，`origin/main` 已是 `664571c`）。
 *
 * 名字清单与 `reviewBaseRef` 同源（`defaultBaseNamesOf`），不另抄一份 `['main','master']`：
 * 另抄一份在 `origin/HEAD` 指 develop 的仓里会「抓 main、解析 develop」，等于两边各挑一条。
 *
 * 抓不到（本地仓 / 没 origin / 离线）回落本地 HEAD。回落是**刻意**的，绝不抛：这条路径在派单
 * 主链上，一个抓不通的远端不能让人派不出单。回落也要说话 —— `basis` 写清是哪种回落、被什么挡住，
 * 能比就给出落后几个提交，比不了（没有远端跟踪分支）就写明「无远端跟踪分支可比」，不编数字。
 *
 * @returns {Promise<{sha:string, basis:string}>} basis='' = 非 prMode（与旧行为一致，回执不多解释）
 */
async function decideBranchBase(dir, runCommand) {
  const localHead = async () => {
    const head = await runCommand('git rev-parse HEAD', { cwd: dir, timeoutMs: 15000 }).catch(() => null);
    return head?.code === 0 ? String(head.stdout ?? '').trim() : '';
  };
  let prMode = false;
  try {
    prMode = await loadPrMode(dir) === true;
  } catch { prMode = false; } // 台账读不动按非 prMode（旧行为）：基座注解不该让派单失败
  if (!prMode) return { sha: await localHead(), basis: '' };
  // 分支名可含 `$()`、反引号（git refname 只禁空格与 ~^:?*[\ 等），进 shell 前先过白名单。
  const names = defaultBaseNamesOf(dir).names.filter((n) => /^[A-Za-z0-9._/-]+$/.test(n));
  let fetchedName = '';
  let fetchWhy = '';
  for (const name of names) {
    // 目的端写全名：`+refs/heads/x:refs/remotes/origin/x`。只写源端那种（`refs/heads/x`）会把
    // 远端跟踪分支留在旧位置，抓了等于没抓（#418 审校因此打回过一行）。
    // gate: safe name 已过白名单；dir 由调用方双引号包裹
    const got = await runCommand(
      `git -C "${dir}" fetch --quiet --no-tags origin "+refs/heads/${name}:refs/remotes/origin/${name}"`,
      { cwd: dir, timeoutMs: 20000 },
    ).catch((e) => ({ code: -1, stderr: String(e?.message ?? e) }));
    if (got?.code === 0) { fetchedName = name; break; }
    fetchWhy = String(got?.stderr ?? '').trim().split('\n')[0];
  }
  const resolved = reviewBaseRef(dir);
  // 抓到的名字必须**就是**解析出来的那条基线：「任一候选抓成功」不构成证据（#424 审校实测）。
  // origin/HEAD 悬空（远端默认分支已删、本地还留着那条远端跟踪分支）时，抓 main 成功、解析却落回
  // **没刷新**的 origin/develop，回执照写「prMode 远端默认分支 origin/develop」——副本仍缺
  // origin/main 的提交，正是本单要消的病。名字对不上就按回落处理，并说清是哪条抓不到。
  const resolvedOrigin = resolved.ok && String(resolved.ref).startsWith('origin/') ? String(resolved.ref) : '';
  if (fetchedName && resolvedOrigin === `origin/${fetchedName}`) {
    // gate: safe resolved.ref 来自 reviewBaseRef 的白名单名字（origin/<name>）
    const rev = await runCommand(`git rev-parse --verify --quiet "${resolvedOrigin}"`, { cwd: dir, timeoutMs: 15000 }).catch(() => null);
    const sha = rev?.code === 0 ? String(rev.stdout ?? '').trim() : '';
    if (sha) return { sha, basis: `prMode 远端默认分支 ${resolvedOrigin}` };
  }
  const lagOf = async (name) => {
    // gate: safe name 已过白名单
    const n = await runCommand(`git rev-list --count "HEAD..refs/remotes/origin/${name}"`, { cwd: dir, timeoutMs: 15000 }).catch(() => null);
    const count = n?.code === 0 ? String(n.stdout ?? '').trim() : '';
    if (!count) return '';
    // 落后数读的是**盘上那条**远端跟踪分支：不是本次抓的那条时，它可能停在上一轮（#424 审校低危）。
    const stale = name === fetchedName ? '' : `（落后数基于上次抓取的 origin/${name}，可能过时）`;
    return `，本地 HEAD 落后 origin/${name} ${count} 个提交${stale}`;
  };
  let lag = '';
  // 先拿本次真抓过的那条比：它才是刚刷新的远端形态；其余候选只作退路。
  for (const name of [...new Set([fetchedName, ...names].filter(Boolean))]) {
    lag = await lagOf(name);
    if (lag) break;
  }
  // reviewBaseRef 的 baseNote 说得最准（没 origin / origin 上没这条 / 回落到本地）；没有它才用 fetch 的错。
  // 但**本地分支的 baseNote 不能照抄**：下面取的 sha 来自 `git rev-parse HEAD`，主树在 feature 分支时
  // 两者不是同一条 —— 审校实测（prMode + origin 上没有 main + 主树在 feature）回执写着「回落到本地 main」，
  // 基座却是 feature 的尖。报告的那条必须是取数的那条：本地分支一律只报 HEAD，也不转述 fetch 的报错
  // （它写着 `refs/heads/<name>`，读者仍会拿它当基座名字）。
  const resolvedLocal = resolved.ok && String(resolved.ref).startsWith('refs/heads/');
  let note = '';
  if (fetchedName && resolvedOrigin && resolvedOrigin !== `origin/${fetchedName}`) {
    note = `远端默认分支 ${resolvedOrigin} 抓不到（${fetchWhy ? `fetch 失败：${fetchWhy}` : 'git fetch 失败'}）`;
  } else if (resolvedLocal) {
    note = '没有可用的远端默认分支';
  } else {
    note = String((resolved.ok ? resolved.baseNote : resolved.reason) ?? '');
  }
  const why = note || (fetchWhy ? `抓取失败（${fetchWhy}）` : '远端默认分支不可用');
  return { sha: await localHead(), basis: `${why}，基座回落本地 HEAD${lag || '（无远端跟踪分支可比）'}` };
}

// ---- #433：副本自己身上的基座记录 ---------------------------------------------------
// 判据输入不能只挂在台账上：唤醒那一笔把 `dependsOn` 清空，下一次状态迁移又把 `wokeDeps` 作废
// （`lib/concerto-store.js` 的 applyIssuePatch），而「这份副本是在前置合并之前建的」这个事实
// 不会因为台账怎么写而消失。所以基座事实落在副本自己的 gitdir 里（`<gitdir>/concerto-base.json`）：
// 不进版本库、不脏工作区、`git reset --hard` 也擦不掉。台账字段只当索引。

/** 副本 gitdir 里的基座记录路径（worktree 里 `.git` 是个文件，内容是 `gitdir: <路径>`）。 */
function baseRecordPath(wtPath) {
  if (!wtPath) return '';
  const dotGit = join(wtPath, '.git');
  try {
    if (!existsSync(dotGit)) return '';
    if (statSync(dotGit).isDirectory()) return join(dotGit, 'concerto-base.json');
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
    return m ? join(resolve(wtPath, m[1].trim()), 'concerto-base.json') : '';
  } catch { return ''; }
}

/** 读基座记录；没有 / 坏了都返回 null（判据按「没有记录」处理，不猜）。 */
export function readWorktreeBase(wtPath) {
  const p = baseRecordPath(wtPath);
  if (!p) return null;
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return {
      baseSha: String(raw.baseSha ?? '').trim(),
      deps: (Array.isArray(raw.deps) ? raw.deps : [])
        .map((dep) => ({ id: String(dep?.id ?? '').trim(), mergeCommit: String(dep?.mergeCommit ?? '').trim() }))
        .filter((dep) => dep.id),
    };
  } catch { return null; }
}

/**
 * 写基座记录：`deps` 按 id **累积**（新提交号覆盖旧值，已有的不因台账变化而缩水）。
 * 文件落在 gitdir 里，`git status` 看不见、`reset --hard` 不动它 —— 这正是它比台账可靠的原因。
 *
 * #435：累积必须有删除出口。`resolved` 里的边由判据方点名「那笔提交已经在副本历史上」
 * （`merge-base --is-ancestor <sha> HEAD` 为真），从这里落掉 —— 只累积不删的话，前置被远端重开、
 * 旧 `mergeCommit` 永不回主干时，这单每次派单都永久 `BASE_STALE_DEP`，出口只剩 `cancel removeCopy=true`（丢副本）。
 * 删的判据必须由调用方用 git 实体判好再传进来：不许按台账状态删（台账说「已合」≠ 提交真在树上）。
 * @returns {string} 实际写入的路径（写不进去返回 ''，调用方不因此失败）
 */
export function writeWorktreeBase(wtPath, { baseSha = '', deps = [], resolved = [] } = {}) {
  const p = baseRecordPath(wtPath);
  if (!p) return '';
  const prev = readWorktreeBase(wtPath);
  const merged = new Map((prev?.deps ?? []).map((dep) => [dep.id, dep.mergeCommit]));
  for (const dep of Array.isArray(deps) ? deps : []) {
    const id = String(dep?.id ?? '').trim();
    if (!id) continue;
    const sha = String(dep?.mergeCommit ?? '').trim();
    if (sha || !merged.has(id)) merged.set(id, sha);
  }
  // prune 放在 set 之后：同一次调用既可能带上旧边（deps）又点名它已落树（resolved），净效果是删。
  for (const raw of Array.isArray(resolved) ? resolved : []) {
    const id = String(raw ?? '').trim();
    if (id) merged.delete(id);
  }
  const wantBase = String(baseSha ?? '').trim();
  const body = {
    baseSha: SHA1_RE.test(wantBase) ? wantBase : String(prev?.baseSha ?? '').trim(),
    deps: [...merged].map(([id, mergeCommit]) => ({ id, mergeCommit })),
    at: new Date().toISOString(),
  };
  try {
    writeFileSync(p, `${JSON.stringify(body, null, 2)}\n`);
    return p;
  } catch { return ''; }
}

/**
 * #433：这一单的副本该含哪些前置提交 —— 副本基座记录（稳定面）∪ 台账（索引：备单之后新加的边只在这里）。
 *
 * 提交号取哪一份有讲究：台账里最具体的那份优先 —— `wokeDeps.mergeCommit` 记的是唤醒那一刻的落地形态，
 * 而回读前置行拿到的是**当前**值，前置被远端重开时它已被抹成 undefined（`lib/concerto-store.js:947`），
 * 手里有 40 位有效 sha 却判「判不了」。两者都没有才用基座记录里那一份。
 */
async function depCommitsOf(dir, issueId, wtPath) {
  let data;
  try {
    data = await loadIssues(dir);
  } catch (error) {
    return { unreadable: String(error?.message ?? error) };
  }
  const rows = Array.isArray(data?.issues) ? data.issues : [];
  const row = rows.find((item) => String(item?.id ?? '').trim() === String(issueId));
  const byId = new Map(rows.map((item) => [String(item?.id ?? '').trim(), item]));
  const cleanId = (value) => String(value ?? '').trim().replace(/^#/, '');
  const ledgerDeps = new Map();
  for (const dep of Array.isArray(row?.wokeDeps) ? row.wokeDeps : []) {
    const id = cleanId(dep?.id);
    if (!id || ledgerDeps.has(id)) continue;
    ledgerDeps.set(id, String(dep?.mergeCommit ?? '').trim());
  }
  for (const raw of Array.isArray(row?.dependsOn) ? row.dependsOn : []) {
    const id = cleanId(raw);
    if (!id || ledgerDeps.has(id)) continue;
    ledgerDeps.set(id, String(byId.get(id)?.mergeCommit ?? '').trim());
  }
  const record = readWorktreeBase(wtPath);
  const recordDeps = new Map((record?.deps ?? []).map((dep) => [dep.id, dep.mergeCommit]));
  const ids = [...new Set([...recordDeps.keys(), ...ledgerDeps.keys()])];
  return {
    status: String(row?.status ?? '').trim().toUpperCase(),
    base: [record?.baseSha, row?.worktreeBaseSha]
      .map((value) => String(value ?? '').trim()).find((value) => SHA1_RE.test(value)) ?? '',
    list: ids.map((id) => ({
      id,
      mergeCommit: [ledgerDeps.get(id), recordDeps.get(id)]
        .map((value) => String(value ?? '').trim()).find((value) => SHA1_RE.test(value)) ?? '',
    })),
  };
}

/**
 * #445：副本落后主干时「怎么跟上」的**唯一**一份措辞 —— 投递层的 `baseShiftNotice` 与两处
 * `WORKTREE_DIRTY` 回执都调它。以前这三处各写各的，其中两处写的是「commit 后重派就会自动重置」：
 * 假的。重置分支只在**副本零提交**时可达（`baseDriftCheck` 里 `own > 0` 先返回 `kept`），
 * `git commit` 一笔就让 `own ≥ 1` —— 照那句做永远不会生效，而这段通告是直接投给写者当指令用的。
 * 措辞跟着机制走，只有两条真能动的出口：
 *   - 守住自己的提交：在副本里自己 merge / rebase 主干（commit 过就只剩这条）；
 *   - 整树换基座：`git stash` 掉改动再重派（此刻副本零提交，才会 reset），完事 `stash pop`。
 * #449：第二条只在**副本零提交**时成立。`ownCommits` 档位（`baseShift === 'kept'`，副本里已有本单
 * 自己的提交）下工作区必是干净的、stash 也收不到任何东西，重派更不会重置 —— 那条出口在这里是假话，
 * 只留 merge / rebase 一条。
 * 传 `wtPath` 拼 `git -C "<副本>"`（回执里的命令要能直接粘）；不传就是写者自己 cwd 的命令（投给会话的正文）。
 *
 * 命令里的目标一律是**判据实际用的那一笔提交**（`baseDriftCheck`/`reuseBaseCheck` 里 `decideBranchBase`
 * 算出的 tip sha），不写死 `origin/main` 这类名字：非 prMode 下判据取本地 HEAD，prMode 才抓远端默认分支 ——
 * 名字与判据不同源时，照这条命令做要么并进判据不认的提交（本地 main 落后 origin/main 时），
 * 要么在没有远端的仓里直接 `merge: origin/main - not something we can merge`。
 */
export function catchUpBaseText(wtPath = '', tip = '', { ownCommits = false } = {}) {
  const at = String(wtPath ?? '').trim() ? `git -C "${String(wtPath).trim()}" ` : 'git ';
  const target = SHA1_RE.test(String(tip ?? '').trim())
    ? String(tip).trim()
    : '<上面报文里主干那个提交的 sha>';
  const lines = [
    `- 跟上主干又不丢自己的提交：${at}merge ${target}（或 ${at}rebase ${target}），然后接着干；`,
  ];
  if (ownCommits) {
    lines.push('- 副本已有本单自己的提交：整树换基座这条路走不通（重置会丢工作），只能把主干并进来。');
    return lines.join('\n');
  }
  lines.push(
    // `-u` 不能省：新建的（未跟踪）文件不在默认 stash 范围里，不带上它工作区照样脏、重派照样被拒 ——
    // 那样「跟着回执做」还是原地卡死（#445 ⑮ 实测：不加 -u 时重派仍是 WORKTREE_DIRTY）。
    `- 工作区干净、想把整树换到最新基座：${at}stash -u（含新建的未跟踪文件）→ 重派（副本零提交时才会重置）→ ${at}stash pop。`,
  );
  return lines.join('\n');
}

/**
 * #445：复用副本的第二个前提 —— 基座不能**落后主干**。
 *
 * 病：`#443` 合进 main 之后唤醒 `#444`，副本还停在上一笔 main。`reuseBaseCheck` 只验 dependsOn 边的
 * `mergeCommit`（「前置单有没有落进副本」），完全不看「主干前进了」这种普通漂移 —— 边是干净的、
 * 记录里的 base 也没变，校验通过 → 复用旧树。实现者开工即发现任务书要改的函数在副本里不存在；
 * 不自己核就在旧树上改，就是照旧形状重写一遍，合并必撞 `#422`（副本混进兄弟分支）。
 *
 * 判据只认 git 实体（不看台账、不比 sha 记录）：`git rev-list --left-right --count HEAD...<tip>`
 * 两个数 —— 右侧 > 0 = 主干有副本没有的提交（落后）；左侧 > 0 = 副本有不在主干线上的提交（本单自己的活）。
 * `tip` 与 `#433` 的重置目标同一个来源（`decideBranchBase`：非 prMode 是主工作树 HEAD，prMode 先抓
 * `origin/<base>`），不新造第二套「主干是哪棵树」的判定。
 *
 * 四种终态（沿用 `reuseBaseCheck` 的既有语义，不新造）：
 *   - 不落后 → 照旧复用，一个字都不多说；
 *   - 落后 + 无本单提交 + 工作区干净 → `reset --hard` 到 `tip`，`baseNote` 说清「从哪到哪」；
 *   - 落后 + 有本单提交 → **不重置**（`#435` 的口径：重置会丢工作），`baseNote` 明说「没有重建」；
 *   - 落后 + 工作区脏 → 拒 `WORKTREE_DIRTY`（重置会丢那些未提交改动）。
 *
 * 两种「带 note」的结局用 `baseShift` 区分（`'moved'` 真重置 / `'kept'` 树没动）：下游按字段选通告，
 * 不按 `baseNote` 的措辞猜 —— 猜错就是谎报（说树变了，其实一个字节都没动），而且跨模块耦合到文案上。
 *
 * @returns {Promise<{ok:boolean, code?:string, reason?:string, worktreeBaseSha?:string, baseShift?:'kept'|'moved', baseTip?:string, baseNote?:string}>}
 */
async function baseDriftCheck({ dir, issueId, wtPath, runCommand, base = '' }) {
  const tip = await decideBranchBase(dir, runCommand);
  if (!SHA1_RE.test(String(tip.sha ?? ''))) {
    return { ok: false, code: 'BASE_STALE_UNVERIFIED', reason: '取不到主干最新提交（git rev-parse HEAD 为空），判不了副本基座是否落后 —— 派单不放行。' };
  }
  const tipSha = String(tip.sha);
  const tipText = tipSha.slice(0, 10);
  // gate: safe wtPath 由本模块 join(dir,'.Concerto/worktrees',…) 拼出、双引号包裹；tipSha 来自 git rev-parse 输出并已过 SHA1_RE
  const lr = await runCommand(`git -C "${wtPath}" rev-list --left-right --count "HEAD...${tipSha}"`, { cwd: dir, timeoutMs: 30000 }).catch(() => null);
  const [ownRaw, behindRaw] = String(lr?.stdout ?? '').trim().split(/\s+/);
  const own = Number(ownRaw);
  const behind = Number(behindRaw);
  if (lr?.code !== 0 || !Number.isInteger(own) || !Number.isInteger(behind)) {
    return { ok: false, code: 'BASE_STALE_UNVERIFIED', reason: `判不了副本基座是否落后主干（git rev-list 退出码 ${lr?.code ?? '无'}）：${String(lr?.stderr ?? '').slice(0, 200)}` };
  }
  // 不落后：两侧都为 0 时 HEAD 就是 tip，顺手把基座 sha 报出来（以前复用时这一项常常是空的，
  // 回执只剩「工作树 <路径>」一句，人看不出它站在哪一刻的树上）。自己有提交时基座无从得知，留空。
  if (behind === 0) {
    const known = String(base ?? '').trim() || (own === 0 ? tipSha : '');
    return { ok: true, ...(known ? { worktreeBaseSha: known } : {}) };
  }
  const where = `主干 ${tipText}${tip.basis ? `（${tip.basis}）` : ''}`;
  if (own > 0) {
    return {
      ok: true,
      ...(String(base ?? '').trim() ? { worktreeBaseSha: String(base).trim() } : {}),
      // baseShift 是给下游「该说哪一段通告」用的**结构**判别：靠 baseNote 措辞前缀判变体的话，
      // 改一个字就静默谎报（说树动了，其实一个字都没动），而且跨模块耦合到文案上。
      baseShift: 'kept',
      // tip 随 baseShift 一起交出去：下游那段「怎么跟上主干」的命令要写**判据实际用的那一笔**，
      // 不让它自己再猜一遍主干是哪条 ref（猜错就是一条跑不通的指令）。
      baseTip: tipSha,
      baseNote: `没有重建基座：${where} 比副本多 ${behind} 个提交，但副本里还有本单自己的 ${own} 个提交（重置会丢工作），保持原树不动`,
    };
  }
  // gate: safe wtPath 同上
  const st = await runCommand(`git -C "${wtPath}" status --porcelain`, { cwd: dir, timeoutMs: 30000 }).catch(() => null);
  if (st?.code !== 0) {
    return { ok: false, code: 'BASE_STALE_UNVERIFIED', reason: `判不了副本工作区是否干净（git status 退出码 ${st?.code ?? '无'}），不重置` };
  }
  if (String(st?.stdout ?? '').trim()) {
    return {
      ok: false, code: 'WORKTREE_DIRTY',
      reason: [
        `issue #${issueId} 的副本基座落后主干（${where} 比副本多 ${behind} 个提交），副本里还有未提交改动 —— 不重置（会丢那些改动），这一单不投。`,
        `先看清楚：git -C "${wtPath}" status`,
        '留着改（重派不会替你重置，真能动的两条）：',
        catchUpBaseText(wtPath, tipSha),
      ].join('\n'),
    };
  }
  // 回执里的「从哪」取重置前**实测**的 HEAD（同 #440），不是记录里那棵树。
  // gate: safe wtPath 同上
  const nowHead = await runCommand(`git -C "${wtPath}" rev-parse HEAD`, { cwd: dir, timeoutMs: 30000 }).catch(() => null);
  const fromSha = (nowHead?.code === 0 ? String(nowHead.stdout ?? '').trim() : '') || String(base ?? '').trim();
  // gate: safe tipSha 同上
  const rs = await runCommand(`git -C "${wtPath}" reset --hard "${tipSha}"`, { cwd: dir, timeoutMs: 60000 }).catch(() => null);
  if (rs?.code !== 0) {
    return { ok: false, code: 'WORKTREE_FAILED', reason: `副本重置到主干最新提交失败：${String(rs?.stderr ?? '').slice(0, 300)}` };
  }
  writeWorktreeBase(wtPath, { baseSha: tipSha });
  return {
    ok: true, worktreeBaseSha: tipSha, baseShift: 'moved',
    baseNote: `副本基座落后主干，已把副本从 ${fromSha.slice(0, 10) || '（判不出）'} 重置到 ${tipText}${tip.basis ? `（${tip.basis}）` : ''}`,
  };
}

/**
 * #433：复用副本的基座前提 —— 副本 HEAD 必须先含全部前置的 `mergeCommit`。
 *
 * 病：依赖单在**备单**那一刻就把副本建出来（`worktreeBaseSha` 记的也是那一刻的树），唤醒后
 * `dispatch` 复用同一份副本（`reuseIfExists:true`）→ 子会话站在前置合并**之前**的代码上开工，
 * 前置提交不在基座里，全链路无提示。状态说「前置已合、可以开工」，代码给的却是前置之前的树，
 * 于是子会话把前置已经实现过的东西再实现一遍（比合并冲突更难查，`#431` 审校实测）。
 *
 * 为什么闸长在 `ensureWorktree` 的复用分支：它覆盖所有把副本交给子会话的路径（唤醒后派单、
 * 人工 `set READY` 后派单、前置被人工补合后派单），且不需要 store 里做 IO。
 * 判据只读机器字段，不从 progress/report 散文里猜：副本 gitdir 的基座记录（`concerto-base.json`，
 * 唤醒与建副本时写，台账怎么写都改不了它）+ 台账索引（`dependsOn` 还没被唤醒的边、
 * `wokeDeps` 唤醒那一刻凭哪几个前置的哪个提交、`worktreeBaseSha` 分支从哪笔提交开的）。
 * 无依赖边的单只多跑 `#445` 那一次 `rev-list`（主干有没有自己前进），其余判据一次 git 都不多跑。
 *
 * 五种终态：
 *   - 含全部前置提交（绝大多数）→ 照旧复用，并把判过的事实写回副本的基座记录；
 *   - 不含、副本里没有本单自己的提交（`worktreeBaseSha..HEAD` 计数为 0）、工作区干净 →
 *     `reset --hard` 到最新基座（等价于按最新主干重建，但保留分支与 reflog，见 #241 的教训）；脏就拒 `WORKTREE_DIRTY`；
 *   - 不含、但副本里有本单自己的提交 → **不删**（会丢工作），拒 `BASE_STALE_DEP`，给出两条人工出口；
 *   - 不含，且最新基座里也没有那几笔（前置被远端重开 / 主干改写历史）→ 拒 `BASE_STALE_DEP`（重置也补不齐，不白挪树）；
 *   - 缺 `mergeCommit` / 判不出副本里有多少自己的提交 / 祖先关系判不了 → 拒 `BASE_STALE_UNVERIFIED`（判不了不放行）。
 *
 * `baseShift` 由 `#445` 的 `baseDriftCheck` 产出（`'kept'` = 主干走了但树没动、`'moved'` = 真重置过），
 * 原样透给投递层决定讲哪一段环境通告；本函数自己的终态不带这个字段（那些都是真重置或直接拒）。
 *
 * @returns {Promise<{ok:boolean, code?:string, reason?:string, worktreeBaseSha?:string, baseShift?:'kept'|'moved', baseTip?:string, baseNote?:string}>}
 */
export async function reuseBaseCheck({ dir, issueId, wtPath, runCommand, driftCheck = true }) {
  if (typeof runCommand !== 'function') {
    return { ok: false, code: 'NO_RUN_COMMAND', reason: '校验副本基座需要 runCommand。' };
  }
  const deps = await depCommitsOf(dir, issueId, wtPath);
  if (deps.unreadable) {
    return { ok: false, code: 'BASE_STALE_UNVERIFIED', reason: `台账读不了，判不了副本基座是否含前置提交：${deps.unreadable}` };
  }
  // 等待中的单不判：此刻没人会在副本里开工（备单只备工位），唤醒后派单那一刻才判。
  if (deps.status === 'PARKED') return { ok: true, worktreeBaseSha: deps.base };
  // #445：没有依赖边 ≠ 基座新鲜 —— 主干可能自己前进（单子等了一次人工合并）。这条才是最常的漂移。
  // 但 `driftCheck:false` 时回到改动前的语义（只验依赖边，一个字都不动树）：审校/审计派单复用同一份副本，
  // 它们审的就是实现者那棵树，**绝不能**被 reset。这一支的 fail-closed 曾把 `WORKTREE_COMMIT_FAILED`
  // 顶成 `BASE_STALE_UNVERIFIED`（审校副本的基座由 `refreshReviewBase` 另管，不归本闸）。
  if (!deps.list.length) {
    return driftCheck
      ? baseDriftCheck({ dir, issueId, wtPath, runCommand, base: deps.base })
      : { ok: true, worktreeBaseSha: deps.base };
  }
  const bad = deps.list.filter((dep) => !SHA1_RE.test(dep.mergeCommit));
  if (bad.length) {
    return {
      ok: false, code: 'BASE_STALE_UNVERIFIED',
      reason: [
        `issue #${issueId} 的依赖边指向 ${bad.map((dep) => `#${dep.id}`).join(' ')}，但台账与副本基座记录里都没有它的 \`mergeCommit\`（或形状不可信），判不了副本基座是否含前置提交。`,
        '派单不放行（判不了 ≠ 没问题）：先看 `code_op op=issues` 里那几个前置的 `mergeCommit` 字段。',
        '前置确实已合进主干就补上它的 `mergeCommit`，再派单（台账一有提交号，闸就能判）。',
      ].join('\n'),
    };
  }
  /** 这些前置提交在 `ref` 里吗（'HEAD' 或某个基座 sha）。 */
  const missingIn = async (ref, list) => {
    const notIn = [];
    for (const dep of list) {
      // 判据三件事：mergeCommit 已过 SHA1_RE 白名单；ref 只来自 'HEAD' 或本模块对 git rev-parse 输出的引用；
      // wtPath 由本模块 join(dir,'.Concerto/worktrees',…) 拼出、双引号包裹 —— 插值都不来自工具入参。
      // gate: safe mergeCommit 过 SHA1_RE；ref 是本模块自己产生的 'HEAD'/40 位 sha；wtPath 由本模块拼出并双引号包裹
      const res = await runCommand(`git -C "${wtPath}" merge-base --is-ancestor "${dep.mergeCommit}" "${ref}"`, { cwd: dir, timeoutMs: 30000 }).catch(() => null);
      if (res?.code === 0) continue;
      if (res?.code === 1) { notIn.push(dep); continue; }
      const where = ref === 'HEAD' ? '副本 HEAD' : `基座 ${ref.slice(0, 10)}`;
      return { notIn, unknown: `判不了前置 #${dep.id} 的 ${dep.mergeCommit.slice(0, 8)} 是否在${where}里（git 退出码 ${res?.code ?? '无'}）：${String(res?.stderr ?? '').slice(0, 200)}` };
    }
    return { notIn, unknown: '' };
  };
  const head = await missingIn('HEAD', deps.list);
  if (head.unknown) return { ok: false, code: 'BASE_STALE_UNVERIFIED', reason: head.unknown };
  if (!head.notIn.length) {
    // 判过一遍就把事实落到副本自己身上：之后台账被改状态、抹字段，闸仍有据可判（审校中危的反例路径）。
    // 同一刻也是这些边的出口：探针已证明每笔提交都在副本 HEAD 里，留着它们只会让后续派单永久要求已落树的提交。
    writeWorktreeBase(wtPath, { baseSha: deps.base, deps: deps.list, resolved: deps.list.map((dep) => dep.id) });
    // #445：前置都落树了还要再问一句「主干自己有没有前进」—— 前置合进来之后主干继续走的那几笔也一样不能缺。
    return driftCheck
      ? baseDriftCheck({ dir, issueId, wtPath, runCommand, base: deps.base })
      : { ok: true, worktreeBaseSha: deps.base };
  }
  const notIn = head.notIn;
  const where = notIn.map((dep) => `#${dep.id} 的 ${dep.mergeCommit.slice(0, 8)}`).join('、');
  const tip = await decideBranchBase(dir, runCommand);
  const tipText = tip.sha ? tip.sha.slice(0, 10) : '主干当前提交';
  // 「副本里有本单自己的提交吗」只认台账的 worktreeBaseSha：它是建副本那一刻的树，没有就判不了。
  if (!SHA1_RE.test(deps.base)) {
    return {
      ok: false, code: 'BASE_STALE_UNVERIFIED',
      reason: [
        `issue #${issueId} 的副本基座不含前置提交（${where}），但台账没有 \`worktreeBaseSha\`，`
          + '判不了副本里有没有本单自己的提交（重建会不会丢活）。',
        `看一眼现场：git -C "${wtPath}" log --oneline --graph -20`,
        `副本里没有本单的提交就人工重建：code_op op=cancel id=${issueId} removeCopy=true 后重派（按最新主干建）。`,
      ].join('\n'),
    };
  }
  // gate: safe wtPath 同上；deps.base 已过 SHA1_RE 白名单
  const cnt = await runCommand(`git -C "${wtPath}" rev-list --count "${deps.base}..HEAD"`, { cwd: dir, timeoutMs: 30000 }).catch(() => null);
  const own = Number(String(cnt?.stdout ?? '').trim());
  if (cnt?.code !== 0 || !Number.isFinite(own)) {
    return {
      ok: false, code: 'BASE_STALE_UNVERIFIED',
      reason: `判不了副本里有多少本单自己的提交（git rev-list 退出码 ${cnt?.code ?? '无'}）：${String(cnt?.stderr ?? '').slice(0, 200)}`,
    };
  }
  if (own > 0) {
    return {
      ok: false, code: 'BASE_STALE_DEP',
      reason: [
        `issue #${issueId} 的副本基座落后前置：${where} 不在副本 HEAD 里（副本还有本单自己的 ${own} 个提交，不替你重建 —— 那会丢工作）。`,
        '子会话就地开工会把前置已经实现过的东西再实现一遍，所以不派。',
        `保留手头的活：git -C "${wtPath}" merge ${tipText}（或 rebase 到含前置的提交），解完再 code_op op=set id=${issueId} status=READY 后派单；`,
        `丢掉重来：code_op op=cancel id=${issueId} removeCopy=true 后重派（按最新主干重建副本）。`,
      ].join('\n'),
    };
  }
  // gate: safe wtPath 由本模块 join(dir,'.Concerto/worktrees',…) 拼出，双引号包裹
  const st = await runCommand(`git -C "${wtPath}" status --porcelain`, { cwd: dir, timeoutMs: 30000 }).catch(() => null);
  if (st?.code !== 0) {
    return { ok: false, code: 'BASE_STALE_UNVERIFIED', reason: `判不了副本工作区是否干净（git status 退出码 ${st?.code ?? '无'}），不重置` };
  }
  if (String(st?.stdout ?? '').trim()) {
    return {
      ok: false, code: 'WORKTREE_DIRTY',
      reason: [
        `issue #${issueId} 的副本基座不含前置提交（${where}），副本里还有未提交改动 —— 不重置（会丢那些改动）。`,
        `先看清楚：git -C "${wtPath}" status`,
        `留着改（重派不会替你重置，真能动的两条）：`,
        catchUpBaseText(wtPath, tip.sha),
        // #438：回执里的路径一律插值成真值 —— 手抄 `<副本>` 出去的人下一步就得回来问「副本是哪一份」。
        `不要了就手动清：git -C "${wtPath}" checkout -- .`,
      ].join('\n'),
    };
  }
  if (!tip.sha) {
    return { ok: false, code: 'BASE_STALE_UNVERIFIED', reason: '取不到最新基座（git rev-parse HEAD 为空），不重置副本' };
  }
  // 重置前先问一句：最新基座自己含不含这些前置提交？不含就重置也补不齐（前置被远端重开、主干改写过历史），
  // 那样每轮派单都把副本挪到另一棵同样缺前置的树、回执照旧说「已对齐」—— 判不了就说判不了，比静默挪树强。
  // 问的是**整批** `deps.list`，不是只问 `notIn`：prune 的 id 集合必须 ≡ 本次探针实际证过的集合。
  // 只验 notIn、删整批的话，「在旧 HEAD 里、新基座里没有」的边（主干被 reset / 改写时）会被一并抹掉 ——
  // 那条边正是台账被改状态后闸仍能判的唯一凭据，删掉无痕。多一次 git 调用换判据完整。
  const inTip = await missingIn(tip.sha, deps.list);
  if (inTip.unknown) return { ok: false, code: 'BASE_STALE_UNVERIFIED', reason: inTip.unknown };
  const missingInTip = new Set(inTip.notIn.map((dep) => dep.id));
  const hopeless = notIn.filter((dep) => missingInTip.has(dep.id));
  if (hopeless.length) {
    const hopelessWhere = hopeless.map((dep) => `#${dep.id} 的 ${dep.mergeCommit.slice(0, 8)}`).join('、');
    return {
      ok: false, code: 'BASE_STALE_DEP',
      reason: [
        `issue #${issueId} 的副本基座不含前置提交（${hopelessWhere}），而最新基座 ${tip.sha.slice(0, 10)} 里也没有这几笔 —— 重置也补不齐。`,
        '多半是前置被远端重开 / 主干改写历史：先看 `code_op op=issues` 里那几个前置的 `mergeCommit`，确认它落在哪条分支上。',
        `真要按当前主干重建：code_op op=cancel id=${issueId} removeCopy=true 后重派（按最新主干建）。`,
        '只是台账脏了：确认前置的工作已在主干上，把它的 `mergeCommit` 补正后再派单。',
      ].join('\n'),
    };
  }
  // #440：回执里的「从哪」必须是**这一刻副本真实的 HEAD**，不是记录里记着的那棵树（`deps.base`）。
  // 记录只说「上次记的是哪一笔」：副本可能被人 checkout 到别的提交、被别的流程挪过，
  // 那样通告会把「从 c1 重置过来」写给一个其实站在 c0 上的写者，它按错的起点算「变了多少」。
  // gate: safe wtPath 由本模块拼出并双引号包裹
  const nowHead = await runCommand(`git -C "${wtPath}" rev-parse HEAD`, { cwd: dir, timeoutMs: 30000 }).catch(() => null);
  const fromSha = (nowHead?.code === 0 ? String(nowHead.stdout ?? '').trim() : '') || String(deps.base ?? '').trim();
  // gate: safe tip.sha 来自 git rev-parse HEAD 的输出，双引号包裹
  const rs = await runCommand(`git -C "${wtPath}" reset --hard "${tip.sha}"`, { cwd: dir, timeoutMs: 60000 }).catch(() => null);
  if (rs?.code !== 0) {
    return { ok: false, code: 'WORKTREE_FAILED', reason: `副本重置到最新基座失败：${String(rs?.stderr ?? '').slice(0, 300)}` };
  }
  // 重置后 HEAD 就是 tip.sha：只有探针在 tip.sha 里证过的边才落掉，其余留在记录里等下次（清掉就不再拦人）。
  writeWorktreeBase(wtPath, {
    baseSha: tip.sha,
    deps: deps.list,
    resolved: deps.list.filter((dep) => !missingInTip.has(dep.id)).map((dep) => dep.id),
  });
  return {
    // #440：「从哪」取重置前实测的 HEAD（fromSha），不取记录里的 deps.base。
    // #438：基座移动要说清「从哪到哪」—— 子会话上一轮读的是重置前那棵树，只报新基座等于让它自己猜变了多少。
    baseNote: `基座落后前置 ${notIn.map((dep) => `#${dep.id}`).join(' ')}，已把副本从 ${fromSha.slice(0, 10) || '（判不出）'} 重置到 ${tip.sha.slice(0, 10)}${tip.basis ? `（${tip.basis}）` : ''}`,
  };
}

/**
 * 开（或复用）一份副本：`git worktree add`（同仓库分支，几乎零成本）。
 *
 * `reuseIfExists=true`（派单路径）时**绝不删已有副本**：副本里通常躺着实现者未提交的改动，
 * 以前这里先 `worktree remove --force` 再重开，等于把人家整棵工作树抹掉 —— 于是 reviewer
 * 审到的是干净树，合并时 `git merge` 无内容却照样报成功（审校闸被实质绕过）。
 * 只有路径残留（不是本单的活副本）才清，且脏就拒，不 force。
 *
 * @param {string} dir
 * @param {string} issueId
 * @param {Function} runCommand
 * @param {{reuseIfExists?:boolean, driftCheck?:boolean}} [opts] driftCheck=false 时复用前不判「基座落后没落后」，
 *   也不重置（审校/审计派单走这条：它们审的是实现者的树，基座由 `refreshReviewBase` 另管）。
 * @returns {Promise<{ok:boolean, code?:string, reason?:string, worktree?:string, reused?:boolean,
 *   branchCreated?:boolean, branchBase?:string, worktreeBaseSha?:string, branchBasis?:string}>} branchCreated/branchBase/worktreeBaseSha 只在分支是本次新建时有值（#238/#424）
 */
export async function ensureWorktree(dir, issueId, runCommand, { reuseIfExists = false, driftCheck = true } = {}) {
  if (typeof runCommand !== 'function') {
    return { ok: false, code: 'NO_RUN_COMMAND', reason: '建 worktree 副本需要 runCommand。' };
  }
  // 编号先过白名单：下面的分支名/路径都会进 git 命令，未归一的编号等于给 shell 开口子。
  const id = normalizeIssueId(issueId);
  if (!id) return { ok: false, code: 'NO_ISSUE_ID', reason: 'issue.id 不能为空。' };
  issueId = id;
  const wtPath = join(dir, '.Concerto', 'worktrees', `issue-${issueId}`);
  if (existsSync(wtPath)) {
    if (reuseIfExists) {
      // 复用的前提是「它真是一份本单的工作树」：空目录/半截目录/挂着别的分支都不算。
      const [inside, branch] = await Promise.all([
        runCommand(`git -C "${wtPath}" rev-parse --is-inside-work-tree`, { cwd: dir, timeoutMs: 30000 }).catch(() => null),
        runCommand(`git -C "${wtPath}" rev-parse --abbrev-ref HEAD`, { cwd: dir, timeoutMs: 30000 }).catch(() => null),
      ]);
      const onRightBranch = String(branch?.stdout ?? '').trim() === `issue-${issueId}`;
      if (inside?.code === 0 && String(inside.stdout ?? '').trim() === 'true' && onRightBranch) {
        // #433：复用前提还包括「基座含全部前置提交」—— 唤醒后派单最常见的那条路，见 reuseBaseCheck。
        const base = await reuseBaseCheck({ dir, issueId, wtPath, runCommand, driftCheck });
        if (base.ok === false) return base;
        // 基座 sha 一律回执出来：以前只有「分支本次新建」才带，复用时「基座是哪一刻的树」全靠人猜。
        return {
          ok: true, ...ledgerWorktreePath(wtPath), reused: true,
          ...(base.worktreeBaseSha ? { worktreeBaseSha: base.worktreeBaseSha } : {}),
          ...(base.baseShift ? { baseShift: base.baseShift } : {}),
          ...(base.baseTip ? { baseTip: base.baseTip } : {}),
          ...(base.baseNote ? { baseNote: base.baseNote } : {}),
        };
      }
    }
    // 残留（不是本单可用的工作树）：一律不重建 —— 脏的不 force 抹别人的活，干净/空目录的
    // 也不替你拆（可能是别人刚建、或手动留的现场）。只有「路径不存在」才新开。
    const st = await runCommand(`git -C "${wtPath}" status --porcelain`, { cwd: dir, timeoutMs: 30000 }).catch(() => null);
    if (st?.code === 0 && String(st.stdout ?? '').trim() !== '') {
      return {
        ok: false, code: 'WORKTREE_DIRTY',
        reason: [
          `副本 ${wtPath} 有未提交改动（或挂着别的分支），拒绝强制重建（会丢别人的活）。`,
          `先看清楚：git -C "${wtPath}" status`,
          `确认这些改动不要了再手动拆：git worktree remove --force "${wtPath}"（插件不会替你删）。`,
        ].join('\n'),
      };
    }
    const emptyish = st?.code !== 0 || !existsSync(join(wtPath, '.git'));
    if (st?.code === 0 && !existsSync(join(wtPath, '.git'))) {
      // #238：空/半截目录本身不是「分支存在过」的证据，但它挡着重建 —— 先把「分支还在不在」问清楚。
      // 分支也没了 → 与分支丢失同一类（证据只有目录残留），报 GONE 而不是「副本被占用」，
      // 免得人去找根本不存在的占用者。
      // gate: safe issueId 已过 normalizeIssueId；双引号包裹
      const brStill = await runCommand(`git rev-parse --verify --quiet "issue-${issueId}"`, { cwd: dir, timeoutMs: 15000 }).catch(() => null);
      if (brStill?.code !== 0) return branchGoneResult(issueId, { kind: 'worktree', worktree: wtPath });
    }
    return {
      ok: false, code: 'WORKTREE_RESIDUE',
      reason: [
        emptyish
          ? `副本路径 ${wtPath} 是空目录残留（不是有效工作树），插件不替你删。`
          : `副本路径 ${wtPath} 已被占用（不是本单的工作树，或挂在别的分支上），插件不替你重建。`,
        `先看清楚：git -C "${wtPath}" status`,
        `确认没用再手动拆：git worktree remove --force "${wtPath}"（插件不会替你删）。`,
      ].join('\n'),
    };
  }
  const hasBranch = await runCommand(`git rev-parse --verify --quiet "issue-${issueId}"`, { cwd: dir, timeoutMs: 15000 });
  const branchNew = hasBranch?.code !== 0;
  let branchBase = '';
  let branchBasis = '';
  if (branchNew) {
    // 分支没了 ≠ 全新单：分支被删过的话，之前的提交可能成了孤儿（副本被当"干净"拆掉的后果），
    // 这时静默 `add -b` 会从当前 HEAD 开一份空副本，审校就将审到空 diff（#88 的实证路径）。
    // 但「是新单」只有证据能说（#238）：台账里登记过不算 —— reflog 文件有记录、或副本目录还残留才算。
    const trace = await branchTraceOf(dir, issueId, runCommand);
    if (trace) return branchGoneResult(issueId, trace);
    // #414：no 痕迹、但台账说成果已出过本机（push / PR / merge 落过账）—— 这时静默建空分支
    // 就是在演「全新单」。拒建，给回「成果在哪、怎么接着干」。
    const published = await publishedTraceOf(dir, issueId);
    if (published?.unreadable) {
      // 三审：判不了 ≠ 没痕迹 —— 台账读不动时按「全新单」建分支，正是把已推送成果演成空副本的入口。
      return {
        ok: false, code: 'LEDGER_UNREADABLE',
        reason: [
          `台账读不到 / 解析失败，判不了 issue #${issueId} 的成果是否已出过本机，因此不建分支（判不了不放行）：`,
          String(published.unreadable),
          '先查台账文件（`.Concerto/issues/` 或 `.Concerto/issues.json`；坏文件会留 `.bad-<ts>` 档），修好再派单。',
          `确认这单确实要从当前 HEAD 另起：git branch "issue-${issueId}" HEAD 之后照常派单。`,
        ].join('\n'),
      };
    }
    if (published) return publishedBranchGoneResult(issueId, published);
    // 没有任何存在证据 → 就当新单建。base 明写进命令：回执要能说清「从哪个提交开的分支」。
    // #424：prMode 下基座取远端默认分支（本地 main 落后 origin 时，从本地 HEAD 开的副本缺的正是
    // 它要复用的那部分代码）；取不到回落本地 HEAD，但 basis 必须说清是哪种回落。
    const decided = await decideBranchBase(dir, runCommand);
    branchBase = decided.sha;
    branchBasis = decided.basis;
  }
  const addCmd = branchNew
    ? `git worktree add -b "issue-${issueId}" "${wtPath}"${branchBase ? ` "${branchBase}"` : ''}`
    : `git worktree add "${wtPath}" "issue-${issueId}"`;
  const add = await runCommand(addCmd, { cwd: dir, timeoutMs: 60000 });
  if (add?.code !== 0) {
    return { ok: false, code: 'WORKTREE_FAILED', reason: `建 worktree 失败：${String(add?.stderr ?? '').slice(0, 300)}` };
  }
  // #433：新副本当场落一份基座记录（`<gitdir>/concerto-base.json`）—— 「这份副本是从哪笔提交开的」
  // 写进副本自己身上，之后台账被改状态、`worktreeBaseSha` 被状态迁移清掉都改不动它。
  let seedBase = branchNew ? branchBase : '';
  if (!seedBase) {
    // gate: safe wtPath 由本模块 join(dir,'.Concerto/worktrees',…) 拼出，双引号包裹（从已有分支开副本时问它的 HEAD）
    const head = await runCommand(`git -C "${wtPath}" rev-parse HEAD`, { cwd: dir, timeoutMs: 30000 }).catch(() => null);
    seedBase = head?.code === 0 ? String(head.stdout ?? '').trim() : '';
  }
  writeWorktreeBase(wtPath, { baseSha: seedBase });
  // branchCreated/branchBase 一路带到回执（#238）：不写出来，人只能从「什么都没说」猜分支是新是旧。
  // #424：`worktreeBaseSha` 由调用方并进它那一笔台账写（建副本时新单的行还没立起来，
  // 这里自己 upsert 只会造一条只有 id + sha 的半截行）。
  return {
    ok: true, ...ledgerWorktreePath(wtPath),
    ...(branchNew ? { branchCreated: true, branchBase, ...(branchBase ? { worktreeBaseSha: branchBase } : {}), branchBasis: branchBasis || 'no-evidence' } : {}),
  };
}

/**
 * 盘上校验「这份副本还在不在、还能不能 git 读」（#220）。
 *
 * 派单的复用分支过去只看台账 `worktree` 字段：字段有值就当副本存在，于是副本被拆掉后
 * 仍起一个 cwd 指向不存在目录的子会话 —— 开工第一秒死，report/progress 双空，再派再死。
 * 复用前必须先问盘，且**不是只判目录在不在**：空目录、半截目录、挂着别的分支都不算。
 *
 * @returns {Promise<{ok:boolean, code:'COPY_OK'|'COPY_MISSING', reason?:string}>}
 */
export async function probeCopy({ worktree, issueId, dir, runCommand } = {}) {
  if (!worktree) return { ok: false, code: 'COPY_MISSING', reason: '台账里没有副本路径' };
  if (!existsSync(join(worktree, '.git'))) return { ok: false, code: 'COPY_MISSING', reason: `副本目录不存在：${worktree}` };
  if (typeof runCommand !== 'function') return { ok: false, code: 'COPY_MISSING', reason: '没有 runCommand，无法确认副本可用' };
  const cwd = dir || worktree;
  // gate: safe worktree 是台账记录的副本绝对路径（或本模块 join(dir,'.Concerto/worktrees',…) 拼出），双引号包裹，不接工具入参
  const inside = await runCommand(`git -C "${worktree}" rev-parse --is-inside-work-tree`, { cwd, timeoutMs: 30000 }).catch(() => null);
  if (inside?.code !== 0 || String(inside?.stdout ?? '').trim() !== 'true') {
    return { ok: false, code: 'COPY_MISSING', reason: `副本路径不是有效工作树（git 读不了）：${worktree}` };
  }
  const id = normalizeIssueId(issueId);
  if (id) {
    // gate: safe 同上行的 worktree 来源；双引号包裹
    const branch = await runCommand(`git -C "${worktree}" rev-parse --abbrev-ref HEAD`, { cwd, timeoutMs: 30000 }).catch(() => null);
    const name = String(branch?.stdout ?? '').trim();
    if (name !== `issue-${id}`) {
      return { ok: false, code: 'COPY_MISSING', reason: `副本挂在别的分支上（${name || '未知'}，应为 issue-${id}）：${worktree}` };
    }
  }
  return { ok: true, code: 'COPY_OK' };
}

/**
 * git 硬闸：非 git 目录没有分支与合并，派单/备单都无从谈起。
 * proposeGitInit=true 且还没问过 → 返回 GIT_INIT_PROPOSE（交互式入口问一次）；
 * 其余一律 NOT_GIT_REPO。返回 null 表示放行。
 */
export async function gitGate(dir, issueId, runCommand, proposeGitInit, asked) {
  const gitOk = await isGitWorkTree(dir, runCommand);
  if (gitOk) return null;
  if (proposeGitInit && !asked) {
    return {
      code: 'GIT_INIT_PROPOSE',
      reason: [
        `「${dir}」还不是 git 仓库，无法派单（派单需要开 worktree 副本，worktree 依赖 git）。`,
        '建议先 `git init`（最好再补一个初始提交）再派——之后每单都是独立分支，可回滚、可 review。',
        `请先跟用户确认：回复「init」就先建仓库再派单；不建仓库就无法派单（issue #${issueId} 已记 gitInitAsked，不会再问第二次）。`,
      ].join('\n'),
    };
  }
  return {
    code: 'NOT_GIT_REPO',
    reason: `「${dir}」不是 git 仓库，无法派单。先 git init（或对该目录回复过 git-init 询问后仍拒绝）——没有副本就没有安全的派单方式。`,
  };
}

/**
 * 审校/审计的一次性草稿副本：clone 主仓到 `.Concerto/tmp/review-<id>-<rand>/`
 * 再 checkout 该 issue 的副本分支。真 worktree 保持只读，草稿可写、用完不回收
 * （merge / cancel 时由 cleanupReviewScratch 清）。git clone 不可用就退化成
 * 原只读路径 —— 调用方把退化写进 capsWarnings，绝不抛。
 */
export async function makeReviewScratch({ dir, issueId, runCommand } = {}) {
  if (typeof runCommand !== 'function') return { ok: false, reason: 'runCommand 缺席' };
  const scratch = join(dir, '.Concerto', 'tmp', `review-${issueId}-${Math.random().toString(36).slice(2, 8)}`);
  const clone = await runCommand(`git clone --no-hardlinks --quiet "${dir}" "${scratch}"`, { cwd: dir, timeoutMs: 120000 });
  if (clone?.code !== 0) {
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* 半截目录下次清理兜底 */ }
    return { ok: false, reason: `git clone 失败：${String(clone?.stderr ?? clone?.stdout ?? '').trim().slice(0, 200)}` };
  }
  const co = await runCommand(`git -C "${scratch}" checkout --quiet "issue-${issueId}"`, { cwd: dir, timeoutMs: 60000 });
  if (co?.code !== 0) {
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* 同上 */ }
    return { ok: false, reason: `checkout issue-${issueId} 失败：${String(co?.stderr ?? co?.stdout ?? '').trim().slice(0, 200)}` };
  }
  const ledger = ledgerWorktreePath(scratch);
  return { ok: true, path: ledger.worktree, ...(ledger.worktreeRealpathFailed ? { pathRealpathFailed: true } : {}) };
}

/**
 * 还原 porcelain 里的 C 风格引号路径（`"\344\270\255.txt"` → `中.txt`）。
 *
 * 不改 `git status` 的命令行（`-c core.quotepath=false` 会让 scripts/constraint-self-allow.json
 * 的白名单失效，那是写域外的文件），改为在这里解 git 的八进制字节转义：git 按 UTF-8 字节逐个
 * 转义，所以先攒字节再整体按 utf8 解码，不能逐字符 fromCharCode（会成乱码、匹配不到写域）。
 */
function gitUnquote(shown) {
  if (!(shown.startsWith('"') && shown.endsWith('"'))) return shown;
  const inner = shown.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] !== '\\') {
      bytes.push(...Buffer.from(inner[i], 'utf8'));
      continue;
    }
    const octal = inner.slice(i + 1, i + 4);
    if (/^[0-7]{3}$/.test(octal)) { bytes.push(parseInt(octal, 8)); i += 3; continue; }
    const simple = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, '\\': 92 };
    const one = inner[i + 1] ?? '';
    bytes.push(simple[one] ?? one.charCodeAt(0));
    i += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * 副本工作区里未提交的改动（`git status --porcelain -uall` 的路径清单，相对副本根）。
 *
 * #138：合并收尾以前在这里 `git add -A && commit`，把副本所有者写到一半的中间态落成正式
 * 提交再合进主干（#137 的回归用例就这样丢过）。现在两边共用这一份判定：合并闸看到 paths
 * 非空就拒（DIRTY_COPY，不替所有者提交），commitWorktreePending 只按写域收窄后提交。
 * 判不了返回 { ok:false, reason } —— 调用方不许把它当成「干净」。
 *
 * @returns {Promise<{ok:boolean, reason?:string, lines?:string[], paths?:string[]}>}
 */
export async function pendingPaths(worktree, runCommand) {
  const wt = String(worktree ?? '').trim();
  if (!wt) return { ok: false, reason: 'worktree 缺席' };
  if (typeof runCommand !== 'function') return { ok: false, reason: 'runCommand 缺席' };
  const st = await runCommand(`git -C "${wt}" status --porcelain -uall`, { cwd: wt, timeoutMs: 30000 });
  if (st?.code !== 0) return { ok: false, reason: `git status 失败：${String(st?.stderr ?? st?.stdout ?? '').trim().slice(0, 200)}` };
  const lines = String(st.stdout ?? '').split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.trim());
  const paths = [];
  for (const line of lines) {
    const rest = line.slice(3).trim();
    if (!rest) continue;
    // 重命名/复制是 `R  old -> new`：两边都算改动（旧路径消失、新路径出现）。
    for (const part of (rest.includes(' -> ') ? rest.split(' -> ') : [rest])) {
      const p = gitUnquote(part.trim());
      if (p && !paths.includes(p)) paths.push(p);
    }
  }
  return { ok: true, lines, paths };
}

/**
 * 把副本工作区里的未提交改动提交成一个 commit，返回 {ok, committed, sha?}。
 *
 * 为什么必须有它（#74）：「被审对象 == 被合并对象」的地基。审校草稿是 clone 出来的，
 * 只看得见 commit —— 工作区里没提交的改动 clone 不到。旧流程审校审的是旧 commit，
 * 而合并闸在合并前才 `git add -A && commit`，把从未被审过的未提交改动一并合进主干。
 * 现在只剩一条路调它：派审校/审计前（dispatchIssue 的 meta 角色分支）把工作区收干净。
 * 合并闸不再调它（#138：它不该替副本所有者提交快照）。
 *
 * #138 兜底：只 `git add` 命中写域（write_scope，缺省按 folders 派生）与 declaredDeletes 的
 * 路径；出现域外改动就整体拒（COMMIT_OUT_OF_SCOPE + 文件清单），不 stash / 不 reset /
 * 不部分提交 —— 那都会悄悄改副本所有者的现场。write_scope 为空的老单保持全量并回 warn。
 *
 * @param {string} worktree
 * @param {string|number} issueId
 * @param {Function} runCommand
 * @param {{write_scope?:string[], folders?:string[], declaredDeletes?:string[]}|null} [issue] 台账行（写域来源）
 */
export async function commitWorktreePending(worktree, issueId, runCommand, issue = null) {
  if (typeof runCommand !== 'function') return { ok: false, reason: 'runCommand 缺席' };
  const wt = String(worktree ?? '').trim();
  const id = String(issueId ?? '').replace(/^#/, '');
  if (!wt || !id) return { ok: false, reason: 'worktree / issueId 缺席' };
  const st = await pendingPaths(wt, runCommand);
  if (!st.ok) return { ok: false, reason: st.reason };
  // 根源修：旧实现把「无改动」和「没有 sha」混成同一个返回，下游（审校起点 startedAtSha）拿不到
  // 绑定对象，绑定机制只在「副本脏」这条支路上生效 —— 而实现者提交完再派审才是主路径。
  // 无改动 ≠ 没有被审对象：当前 HEAD 就是它，读一次照常带回。
  const headSha = async () => {
    const head = await runCommand(`git -C "${wt}" rev-parse HEAD`, { cwd: wt, timeoutMs: 30000 });
    return head?.code === 0 ? String(head.stdout ?? '').trim() : null;
  };
  // #366：写路径的清理点就在本函数内部 —— 凡是「动过 index/HEAD/工作区」的成功出口都先
  // dropGitCache(wt)，之后同一棵树的 patchId/worktreeState 一律重算，不把写之前的旧值
  // 喂回合并闸。宁可多重算一次，也不许把旧值当新值。
  if (!st.paths.length) {
    const sha = await headSha();
    dropGitCache(wt);
    return { ok: true, committed: false, ...(sha ? { sha } : {}) };
  }
  // 写域收窄（#138 兜底）：域外改动 → 整体拒。write_scope 为空的老单保持全量提交并 warn。
  const scopes = issue ? scopesOfIssue(issue) : [];
  let scopeNote = '';
  if (!scopes.length) {
    scopeNote = '⚠ 该单没有 write_scope（旧台账）：本次按全量提交，域外改动不会被单独拦下。';
  } else {
    const declared = new Set((Array.isArray(issue?.declaredDeletes) ? issue.declaredDeletes : [])
      .map((p) => normalizePath(p)).filter(Boolean));
    const outOfScope = st.paths.filter((p) => !scopeCovers(p, scopes, '') && !declared.has(normalizePath(p)));
    if (outOfScope.length) {
      return {
        ok: false,
        code: 'COMMIT_OUT_OF_SCOPE',
        files: outOfScope.slice(0, 20),
        reason: [
          `副本 ${wt} 有 ${outOfScope.length} 处改动在写域外，拒绝提交（不替副本所有者把域外改动落成 commit）：`,
          ...outOfScope.slice(0, 10).map((p) => `> ${p}`),
          `写域：${scopes.map((s) => `\`${s}\``).join(' / ')}`,
          `把改动移回写域，或让主 Agent 用 code_op set id=${id} write_scope=… 调整写域后再试。`,
        ].join('\n'),
      };
    }
  }
  // argv 数组（runner 走 spawn(shell:false)）：路径来自 git 自己，绝不再拼进 shell 字符串。
  const add = await runCommand(['git', '-C', wt, 'add', '--', ...st.paths], { cwd: wt, timeoutMs: 60000 });
  if (add?.code !== 0) {
    return { ok: false, reason: `git add 失败：${String(add?.stderr ?? '').trim().slice(0, 300) || '提交副本改动失败'}` };
  }
  const commit = await runCommand(
    ['git', '-C', wt, '-c', 'user.name=concerto', '-c', 'user.email=concerto@local', 'commit', '-m', `issue-${id} work`],
    { cwd: wt, timeoutMs: 60000 },
  );
  if (commit?.code !== 0) {
    const out = `${commit?.stdout ?? ''}${commit?.stderr ?? ''}`;
    // status 与 commit 之间工作区被并发清空 → 当作没提交，不算失败。
    if (!/nothing to commit|no changes added/i.test(out)) {
      return { ok: false, reason: String(commit?.stderr ?? '').trim().slice(0, 300) || '提交副本改动失败' };
    }
    const emptySha = await headSha();
    dropGitCache(wt);
    return { ok: true, committed: false, ...(emptySha ? { sha: emptySha } : {}) };
  }
  const head = await runCommand(`git -C "${wt}" rev-parse HEAD`, { cwd: wt, timeoutMs: 30000 });
  dropGitCache(wt);
  return {
    ok: true, committed: true,
    ...(head?.code === 0 ? { sha: String(head.stdout ?? '').trim() } : {}),
    ...(scopeNote ? { warn: scopeNote } : {}),
  };
}

/** 删掉某条 issue 的所有草稿副本（merge 成功 / cancel 时调），失败不抛。 */
export function cleanupReviewScratch(dir, issueId) {
  if (!dir || !issueId) return 0;
  const base = join(dir, '.Concerto', 'tmp');
  let names = [];
  try { names = readdirSync(base); } catch { return 0; }
  // 调用方可能传 `#36`（code_merge 允许带井号），草稿名只用归一化后的数字 → 先剥井号，否则永远删不到。
  const prefix = `review-${String(issueId).replace(/^#/, '')}-`;
  let n = 0;
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    try { rmSync(join(base, name), { recursive: true, force: true }); n += 1; } catch { /* 删不掉下次再删 */ }
  }
  return n;
}

export async function cleanupWorkspace({ issue, dir, runCommand, force = false, keepBranch = false, allowUnmerged = false, deleteBranch = false } = {}) {
  // #311：deleteBranch=true 只在调用方已确认分支成果已合入远端主干时才传；keepBranch（#220 启动失败清理）优先。
  const dropBranch = deleteBranch === true && keepBranch !== true;
  // 脏副本不拆：实现者干到一半失败（超时/崩溃）时，未提交的改动恰恰是唯一的现场。
  // 成功路径（merge 后、PR 建后）副本本来就该是干净的，所以这道闸不会挡正常收尾。
  if (!force && issue?.worktree && existsSync(issue.worktree) && typeof runCommand === 'function') {
    try {
      const st = await runCommand('git status --porcelain', { cwd: issue.worktree, timeoutMs: 30000 });
      const dirty = st?.code === 0 && String(st.stdout ?? '').trim();
      if (dirty) {
        const lines = String(st.stdout).trim().split('\n');
        return {
          ok: false,
          code: 'WORKTREE_DIRTY',
          reason: `副本里还有 ${lines.length} 处未提交改动，没拆：${issue.worktree}`,
          files: lines.slice(0, 10).map((l) => l.slice(3).trim()),
        };
      }
    } catch { /* 探测失败就当没脏，保持原有行为 */ }
  }
  // 干净 ≠ 可拆：已提交未合并的成果全在分支上，拆了目录再 -D 分支就等于把它扔了（#88）。
  // #241：这条闸不再被 force 豁免 —— `cancel removeCopy=true` 是真正的删除点，删之前必须能证明
  // 「这条分支上没有未合进主干的提交」；force 只豁免上面那道「未提交改动」闸。以前 force 连这条一起
  // 跳过，`worktree remove --force` + `branch -D` 把成果变成孤儿提交、盘上不留痕迹（#238 之后就成了
  // 派单静默建空副本的入口）。
  // 判不了时：非删除路径保持旧行为（不为探不到的答案新增误拒），删除路径（force）一律拒 ——
  // 判不了不等于没成果，先人工看一眼比静默强删强。
  // allowUnmerged 只给 PR 模式收尾用：远端 PR 已合并、本地 main 未更新，分支相对 main
  // 必然显示未合并；#311 起该路径另传 deleteBranch=true 显式删本地分支（成果已在远端主干上）。
  // 只传 allowUnmerged 不传 deleteBranch 时，removeWorktree 的 unmerged>0 仍会保分支。脏副本保护照旧生效。
  if (!allowUnmerged && !dropBranch && issue?.id && dir && typeof runCommand === 'function') {
    const scan = await unmergedCommits(dir, issue.id, runCommand);
    if (scan && scan.count > 0) {
      const id = normalizeIssueId(issue.id);
      return {
        ok: false,
        code: 'WORKTREE_UNMERGED',
        unmerged: scan.count,
        base: scan.base,
        commits: scan.commits,
        reason: [
          `分支 issue-${id} 上还有 ${scan.count} 个提交没进 ${scan.base}（成果在这里），没拆：`,
          ...scan.commits.map((sha) => `> ${sha}`),
          `要保留成果就走 \`code_op merge id=${id}\`（或人工 git merge）；确认不要了先人工 \`git branch -D issue-${id}\`，再拆副本。`,
        ].join('\n'),
      };
    }
    if (!scan && force) {
      const id = normalizeIssueId(issue.id);
      return {
        ok: false,
        code: 'WORKTREE_UNMERGED_UNKNOWN',
        reason: `判不出分支 issue-${id} 上有没有未合并提交（git 跑不动 / 找不到 main 或 master），不拆：判不了不等于没成果。人工核对：\`git -C "${dir}" log --oneline main..issue-${id}\``,
      };
    }
  }
  const cleaned = await removeWorktree({
    worktree: issue?.worktree,
    branch: issue?.id ? `issue-${normalizeIssueId(issue.id)}` : undefined,
    repoRoot: dir,
    runCommand,
    keepBranch,
    deleteBranch: dropBranch,
  });
  // 副本真没了就把台账指针一起清掉，否则 code_state 会一直打出已经失效的路径。
  // 清理失败保留指针，留作人工现场（与 clearCleanedWorkspace 同一语义）。
  if (cleaned?.ok && dir && issue?.id) {
    try { await upsertIssue(dir, { id: String(issue.id), worktree: '' }); } catch { /* 台账写不进去不挡清理 */ }
  }
  return cleaned;
}

/**
 * 清理一棵 worktree：`git worktree remove --force` + `git branch -D`（尽力而为，失败不抛）。
 * worktrees 服务只有 create 没有 remove，所以走 git 命令。repoRoot 用于执行 git。
 * 只在该单收尾（PR 已建 / 全部终结）后调用，别在建 PR 前删。
 *
 * `keepBranch=true`：只拆目录、分支必留（#220 —— 启动失败的清理不许删分支，否则下次 dispatch
 * 连「分支已存在但副本被拆」这个现场都没了，该单再也自愈不了）。
 *
 * `deleteBranch=true`（#311）：调用方已确认该分支成果已合并（远端 PR merged），允许越过
 * `unmerged > 0` 的保分支闸；只在 worktree 确认移除之后执行 `git branch -D`。删分支失败
 * 如实返回 `ok:false` + `code:'BRANCH_DELETE_FAILED'` + `branchKept`，不吞；分支已不存在算成功。
 * `keepBranch=true` 与它同传时 `keepBranch` 优先（启动失败清理语义不变）。
 *
 * 没有 force 开关（#241）：`force` 曾经专门用来「连未合并提交一起丢」，正是 `cancel removeCopy=true`
 * 把已提交成果变成孤儿提交的那条路。要不要丢由调用方在 {@link cleanupWorkspace} 的删除点先判，
 * 这里只按「分支上有没有未合并提交」保不保分支。
 *
 * @param {{worktree?:string, branch?:string, repoRoot?:string, runCommand?:Function, keepBranch?:boolean, deleteBranch?:boolean}} opts
 * @returns {Promise<{ok:boolean, reason?:string}>}
 */
export async function removeWorktree({ worktree, branch, repoRoot, runCommand, keepBranch = false, deleteBranch = false }) {
  if (!worktree || typeof runCommand !== 'function') return { ok: false, reason: '缺少 worktree 或 runCommand' };
  const cwd = repoRoot || worktree;
  // 分支上还有未合并提交时只拆目录、保留分支：目录是「工位」，分支才是成果。
  // 删了分支却不删提交，等于制造孤儿（#86 的 b12c7d8）；判不了（null）时保持原行为。
  // #311：deleteBranch=true 显式越过 unmerged>0（调用方已确认远端已合并）；keepBranch=true 永远优先。
  const branchId = branch && branch.startsWith('issue-') ? branch.slice('issue-'.length) : null;
  const unmerged = branchId ? await unmergedCount(cwd, branchId, runCommand) : null;
  const keep = keepBranch === true || (deleteBranch !== true && unmerged > 0);
  const kept = keep ? { branchKept: branch } : {};
  const retained = branch ? { branchKept: branch } : {};
  const shouldDelete = !!branch && !keep;
  // 默认路径（未传 deleteBranch）保持旧行为：`git branch -D` 失败不挡清理、不吞成失败；
  // #311 显式 deleteBranch=true 的路径才把删分支失败如实回成 ok:false。
  const swallowDeleteFailure = deleteBranch !== true;
  // #311：worktree 确认移除之后才删分支；移除失败/有残留时绝不删分支。
  const finish = async (result) => {
    if (!shouldDelete) return result;
    const deleted = await deleteLocalBranch(cwd, branch, runCommand);
    if (!deleted.ok) {
      if (swallowDeleteFailure) return result;
      return {
        ...result,
        ...deleted,
        ok: false,
        reason: result?.reason ? `${result.reason}；${deleted.reason}` : deleted.reason,
      };
    }
    return { ...result, ...deleted };
  };
  // 目录已消失也要删分支：否则 issue 分支永远残留，下次 worktree add -b 会撞名。
  if (!existsSync(worktree)) {
    if (shouldDelete) {
      // 目录手删了，git 的 worktree 管理记录还在，直接 -D 会被「used by worktree」拒；
      // 先 prune 掉死记录再删分支（实测 Windows 上同样如此）。
      try { await runCommand('git worktree prune', { cwd, timeoutMs: 30000 }); } catch { /* prune 失败就试删 */ }
      const deleted = await deleteLocalBranch(cwd, branch, runCommand);
      if (!deleted.ok) return swallowDeleteFailure ? { ok: true, reason: 'already gone', ...kept } : deleted;
      return { ok: true, reason: 'already gone', ...deleted };
    }
    return { ok: true, reason: 'already gone', ...kept };
  }
  try {
    const r = await runCommand(`git worktree remove --force "${worktree}"`, { cwd, timeoutMs: 60000 });
    if (r?.code === 0) {
      // #133：exit=0 也可能留空壳。有进程的 cwd 钉在副本目录里时，git 能删光内容、
      // 却删不掉顶目录本身，退出码仍是 0。不补这一刀就成了半删现场（误诊比崩掉更难查）。
      if (!existsSync(worktree)) return finish({ ok: true, ...kept });
      let entries = [];
      try { entries = readdirSync(worktree); } catch { /* 读不了按残留处理 */ }
      if (entries.length === 0) {
        try { rmSync(worktree, { recursive: true, force: true }); } catch (error) {
          return { ok: false, path: worktree, reason: `顶目录空壳补删失败：${error instanceof Error ? error.message : String(error)}`, ...retained };
        }
        return finish({ ok: true, reason: '顶目录已补删', ...kept });
      }
      return { ok: false, path: worktree, reason: `git worktree remove 退出 0 但目录非空（有进程占用或句柄未释放）：${worktree}`, ...retained };
    }
    // #130：remove 非零退出 ≠ 目录完整。实测（子进程 cwd 钉在副本里）git 已把内容删光、
    // 根目录留在原地退 255（stderr: failed to delete ... Permission denied），不清就成了空壳
    // ——#123/#126/#128 的 MODULE_NOT_FOUND 现场都来自这条路径。
    try { rmSync(worktree, { recursive: true, force: true }); } catch { /* 清不掉就如实回报，不抛 */ }
    if (!existsSync(worktree)) {
      // 手动删了目录，git 的 worktree 管理记录成了死记录，prune 掉（与 already-gone 路径一致）。
      try { await runCommand('git worktree prune', { cwd, timeoutMs: 30000 }); } catch { /* prune 失败不挡 */ }
      return finish({ ok: true, reason: `git worktree remove 失败（${String(r?.stderr ?? '').slice(0, 120)}），残留目录已手动清掉`, ...kept });
    }
    return {
      ok: false,
      path: worktree,
      reason: `worktree remove 失败且残留目录清不掉（有进程占用或句柄未释放）：${worktree}；${String(r?.stderr ?? '').slice(0, 200)}`,
      ...retained,
    };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 删掉一条本地 issue 分支（仅在 worktree 已确认移除/不存在之后调）。
 * 分支本来就不存在算成功（幂等，重试不报错）；判不出存在性或 `git branch -D` 失败如实回报。
 */
async function deleteLocalBranch(cwd, branch, runCommand) {
  // gate: safe branch 是调用方传入的 issue-<id>（cleanupWorkspace 已过 normalizeIssueId），双引号包裹
  const exists = await runCommand(`git rev-parse --verify --quiet "refs/heads/${branch}"`, { cwd, timeoutMs: 15000 }).catch(() => null);
  if (exists?.code === 1) return { ok: true, branchGone: branch };
  if (exists?.code !== 0) {
    return {
      ok: false,
      code: 'BRANCH_DELETE_FAILED',
      branchKept: branch,
      reason: `判不出本地分支 ${branch} 是否还在（${String(exists?.stderr ?? '').trim().slice(0, 120) || 'git 跑不动'}），未删`,
    };
  }
  // gate: safe branch 同上（调用方传入的 issue-<id>），双引号包裹
  const del = await runCommand(`git branch -D "${branch}"`, { cwd, timeoutMs: 30000 })
    .catch((error) => ({ code: -1, stderr: error instanceof Error ? error.message : String(error) }));
  if (del?.code === 0) return { ok: true, branchDeleted: branch };
  return {
    ok: false,
    code: 'BRANCH_DELETE_FAILED',
    branchKept: branch,
    reason: `本地分支 ${branch} 删除失败：${String(del?.stderr ?? '').trim().slice(0, 200) || `git 退出 ${String(del?.code)}`}`,
  };
}

// ---- 模块自检（#366）：`node lib/concerto-worktree.js` --------------------------------------
// 只证明「同一对 sha 只算一次」这条机制在真实 git 上成立；对测试套件不算证据（真正的用例在
// test/worktree-patchid-cache.test.mjs）。
async function demo() {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'cs-worktree-demo-'));
  // gate: safe dir 是 mkdtempSync 现建的临时目录
  const git = (args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const commit = (msg) => git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', msg]);
  process.env.CONCERTO_GIT_SPAWN_TRACE = '1';
  try {
    git(['init', '-q', '-b', 'main']);
    writeFileSync(join(dir, 'README.md'), 'base\n');
    git(['add', '-A']);
    commit('base');
    const base = git(['rev-parse', 'HEAD']).trim();
    git(['checkout', '-q', '-b', 'issue-demo']);
    writeFileSync(join(dir, 'a.txt'), 'x\n');
    git(['add', '-A']);
    commit('work');
    const head = git(['rev-parse', 'HEAD']).trim();
    // #367：只回 sha 这条形状也要有跑得动的断言 —— 它是「读 clean 不可能」的机制保证。
    const headNow = headShaOf(dir);
    if (!headNow || headNow.sha !== head) throw new Error(`headShaOf 读到的 sha 与 HEAD 不一致：${headNow?.sha ?? 'null'} vs ${head}`);
    if (Object.keys(headNow).join(',') !== 'sha') throw new Error(`headShaOf 只许回 sha，实际回了 ${Object.keys(headNow).join(',')}`);
    resetGitSpawnCount();
    const first = patchIdOf(dir, base, head);
    const firstSpawns = gitSpawnCountNow();
    resetGitSpawnCount();
    const second = patchIdOf(dir, base, head);
    const secondSpawns = gitSpawnCountNow();
    if (!first.ok) throw new Error(`第一次 patchIdOf 就失败：${first.reason}`);
    if (second.patchId !== first.patchId) throw new Error('同一对 sha 两次算出不同 patchId');
    if (secondSpawns !== 0) throw new Error(`第二次仍起了 ${secondSpawns} 个 git 子进程 —— 缓存没生效`);
    const other = patchIdOf(dir, base, base);
    // 反证：同一 base 自比必须算得出，且不能复用上面的 patchId。
    // 算不出（ok:false）不能当成「没复用」放过去 —— 那是 fail-open。
    if (!other.ok) throw new Error(`空 diff 的 patchId 算不出：${other.reason}`);
    if (other.patchId === first.patchId) throw new Error('不同 head 复用了同一个 patchId');
    console.log(`OK 同一对 sha：第一次 ${firstSpawns} 个 git 子进程，第二次 ${secondSpawns} 个，patchId=${first.patchId}`);
  } finally {
    delete process.env.CONCERTO_GIT_SPAWN_TRACE;
    rmSync(dir, { recursive: true, force: true });
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
