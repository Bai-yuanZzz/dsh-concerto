/**
 * concerto / fs-lock —— 本仓唯一的跨进程互斥 + 原子替换原语（#157）。
 *
 * ## 为什么不是 `openSync(file, 'wx')`
 *
 * 那是 #149/#151/#152/#155/#156 五轮补丁的根因：Win32 上「文件已存在」常报 `EPERM`/`EACCES`
 * 而不是 `EEXIST`，于是「有没有人持锁」没法从错误码看出来，只能先失败、再 `statSync` 猜、
 * 再给每次猜错补一段文案与二次确认。**原语把「已存在」编码成了不可判的东西**，判据再细也补不回来。
 *
 * 换 `mkdirSync(lockPath)`：建目录是原子的，且「已存在」在 win32/linux 上都确定报 `EEXIST`。
 * 只认这一个码就是全部竞争判据 —— 没有 errno 集合，没有二次确认。
 *
 * ## 两个原语
 *
 * - `withFileLock(lockPath, fn, opts)`：持锁跑 `fn`，`finally` 必释放。`fn` 返回 Promise 时
 *   （或调用方 `await` 时）走异步路径、等锁期间让出事件循环；`opts.sync=true` 走同步路径
 *   （`Atomics.wait` 阻塞），给那些整条链路都是同步 API 的调用方（marks.json）。
 * - `writeFileAtomic(file, content)`：同目录 tmp → `renameSync` → **读回比对**。
 *   读回校验只此一处（`#149` 的防线），调用方不要再各写一份。
 *
 * ## 接管判据：持有人已死（#443）或锁自身的 mtime 超龄
 *
 * 持锁进程被 `SIGKILL`/崩溃后锁目录留在盘上，`owner.json` 里的 pid 可证明已不存在 → 立刻按无主锁接管，
 * 不必等满 60s（否则崩一次 = 台账一分钟不可写）。判活只认 `ESRCH`：`EPERM` 与 pid 复用一律当活着。
 * 剩下的情况仍看 mtime：空锁（目录刚建、`owner.json` 还没写进）的 mtime 就是创建时刻 → 年龄≈0 → 不会被当成 stale。
 * 过去按「缺 `at` 即 stale」判过，两个进程同时起跑时会互相抢锁、各写一版整表（`.Concerto/memory/rules.json` 有这条）。
 *
 * 判活还要求**同一台主机**（#444）：`owner.json` 里记 `host`，对不上就退回 mtime。锁落在跨机共享盘时，
 * 别机活人的 pid 在**本机**查必然 `ESRCH` —— 只看 pid 就会把别机的活锁判死接管。老锁没有 `host` 字段，按本机处理（与升级前一致）。
 *
 * 接管本身必须**独占**（#444）：`判死 → 删锁 → 重抢` 之间没有互斥，两个等锁方同时判死就各删一次，
 * 后删者删掉的是前者刚建好的新锁 —— 于是两个写者同时进临界区。只把删除换成 `rename` 不够（实测）：
 * 判死到 rename 之间新锁可能已经建好，被搬走的活锁在「还回去」的那几微秒里又腾出了位置，第三方照样能 `mkdir`。
 * 所以拿一把**接管闸**（`<lockPath>.takeover` 目录，`mkdir` 是这套原语里唯一的原子仲裁）：闸内 nobody 能再删，
 * 也没人能新建（死锁还占着路径），于是删除是干净的单赢家操作；进闸之后再复核一次对象身份（inode + 出生时间），
 * 确认这把还是刚才判死的那个（换过就是别人刚建的锁，不碰）。
 *
 * 两条不许回退的边：①「超龄」不等于「已清掉」—— 判死后进 `.takeover` 闸（`mkdir` 仲裁），闸内按判死那次 `stat`
 * 复核对象身份，同一个对象才 `rmSync` 删锁（见 `takeOverIfStale`）；进不了闸、复核不过、删不掉都回 `WAIT`，
 * 且 `RETRY` 同样受截止约束，否则这把锁会把等锁循环变成没有期限的忙转。`rename` 只出现在 `enterTakeoverGate`
 * 清闸残留那一步，**不是**接管手段。② `owner.json` 读不到按「不是我的锁」处理，
 * 不许动（那正是别人「已 mkdir、还没写持有人」的窗口）。
 *
 * ## 原子替换要吸收 Win32 的共享冲突（#199 / #274 / #352）
 *
 * `renameSync` 在目标文件正被别的句柄打开时会报 `EPERM`/`EACCES`/`EBUSY` —— 那是共享冲突，
 * 不是「写不了盘」。句柄有两个来源，等法必须分开：
 *
 * - **同进程里还没跑完的异步读**（`fs/promises` 的 readFile 只关在微任务里）：重试必须 `await`
 *   让出事件循环，同步自旋会把它钉死、冲突永远解不开 → `writeFileAtomicAsync`（2000ms 预算，
 *   指数退避 5→10→20→…→200ms，带 ±25% 抖动）。
 * - **别的进程的读者**：#274 实测 4 进程 × 100 键 × 10 轮里，只要同时有个只读进程在
 *   `readFileSync` 钟 marks.json，就有 121/4000 = 3% 的写死在 rename 的 EPERM 上（全在提交点
 *   之前、无 tmp 残留、持锁重试也照撞）。那个句柄与本进程事件循环无关，**同步等是真能等开的**，
 *   所以 `writeFileAtomic` 自己也在 rename 上退避重试（同一套指数序列，且至少试 3 次）。
 *
 * 同步预算（`SYNC_RENAME_BUDGET_MS` = 120ms）故意比异步的小：这段时间调用方多半**正持着锁**
 * （marks 的整条写链在 `withFileLock` 里），等太久会把等锁的一侧推成 `MARKS_LOCK_TIMEOUT`。
 *
 * ## 预算耗尽有两种含义，必须在错误码上分开（#352）
 *
 * 预算是「吸收瞬时冲突」的额度，不是「写不写得了盘」的判据。所以出口按**阶段 + 提交点**分流
 * （`error.stage = 'mkdir' | 'write' | 'rename' | 'verify'`）：
 *
 * - `rename` 阶段预算耗尽仍是共享冲突 → `WRITE_BUSY`（`retryable: true`、`stage: 'rename'`、
 *   `path`、`budgetMs`、`cause` = 原 errno）。这是「目标暂时被占用」，稍后重试就行；
 *   调用方不许把它当成写坏，也不许落 recovery。**只有这一个阶段能产出 `WRITE_BUSY`。**
 * - `mkdir` / `write` 阶段失败（同一个 `EACCES`/`EPERM` 在这里是**权限持久拒绝**，目标文件
 *   根本没被碰）、`ENOSPC`/`ENOENT`、读回校验不过 → 立刻抛 `FS_WRITE_FAILED`（带 `cause` 与
 *   `stage`），不陪跑预算，也不冒充可重试。加 errno 特例是不够的：同一个码在不同阶段含义相反，
 *   分类必须绑阶段（#352 审校①）。
 *
 * 同步路径的冲突耗尽**仍然**抛 `FS_WRITE_FAILED`：那条路的调用方正持着锁，给不了「稍后重试」的语义
 * （它一让出事件循环，等锁的一侧就超时），冲突码由上层（marks）自己翻。
 *
 * ponytail: 同步自旋最多把事件循环钉住这 120ms；若冲突其实来自同进程里还没关掉的异步读，
 * 预算到点照旧抛原 errno（这种调用方本就该走 `writeFileAtomicAsync`）。别把这里的预算调大，
 * 也别指望它等开一个长期持着读句柄的进程 —— 那是「读侧不持锁」的既有设计，不是这里能修的。
 */
import fs from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';

/** 持有人信息：只在锁目录里，用来判「这把锁还是不是我的」与超时回执里的 pid。 */
const OWNER_FILE = 'owner.json';
/** 本机标识：`owner.json` 的 `host` 与它比对，判活只在同一台机器上讲得通（#444）。 */
const HOST = os.hostname();
/** 接管闸残留清理 / 接管凭据的后缀：`rename` 到带这个后缀的名字上再删，「谁搬走谁说了算」（#444）。 */
const CAPTURED_PREFIX = '.dead.';
/** 接管闸（`<lockPath>.takeover`）：只为「搬走死锁」这一步提供独占（#444）。 */
const GATE_SUFFIX = '.takeover';
/** 接管闸残留多久算无主：闸内只有一次 stat + 一次 rm，正常是毫秒级；接管方在闸内崩了从这里自愈。 */
const GATE_STALE_MS = 2000;
/** 一轮重试间隔。 */
const RETRY_MS = 20;
/** 超龄阈值：持锁进程崩了、锁留在盘上；超过这个年龄按「已无主」接管。 */
const STALE_MS = 60 * 1000;
/** 等锁预算默认值：历史上 50×20ms 与 200ms 两套预算收成这一个，`DSH_LOCK_BUDGET_MS` 可覆盖。 */
const BUDGET_MS = 2000;
/** 单轮尝试的三种结果。 */
const WAIT = 'wait';
const RETRY = 'retry';

const sleepSync = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 拿锁阶段的故障都打上 `fsLock` 标记：调用方据此区分「锁拿不到」与「fn 自己抛的错」。 */
function markLockError(error, lockPath) {
  const e = error instanceof Error ? error : new Error(String(error));
  e.fsLock = true;
  if (!e.lockPath) e.lockPath = lockPath;
  return e;
}

function lockOwner(lockPath) {
  try {
    const info = JSON.parse(fs.readFileSync(join(lockPath, OWNER_FILE), 'utf8'));
    return { pid: info?.pid, token: info?.token, host: info?.host };
  } catch {
    return undefined;
  }
}

/**
 * 持锁进程是否**已可证明不存在**（#443）。
 *
 * `owner.json` 里本来就记着 pid，只是以前没人用它判活：`SIGKILL`/崩溃的持锁进程把锁目录留在盘上，
 * 下一个写者只能等满 `STALE_MS`（60s）或按预算（2s）失败 —— 一次 kill 换来一分钟台账不可写。
 * 判活只在能**证明已死**（`ESRCH`）时才算数：`EPERM`（别人的进程，探不到）与 pid 复用一律当活着，
 * 宁可回退到 mtime 超龄，也不许把「慢」误判成「死」—— 抢活人的锁等于互斥当场破。
 */
function ownerGone(lockPath) {
  const owner = lockOwner(lockPath);
  // 别机的锁本机拿不到判据（别机活人的 pid 在本机必然 ESRCH）：只认 mtime。
  // 老锁没有 `host` 字段 → 按本机处理，与升级前行为一致（#444）。
  if (owner?.host && owner.host !== HOST) return 0;
  const pid = Number(owner?.pid);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return 0;
  try {
    process.kill(pid, 0);
    return 0;
  } catch (error) {
    return error?.code === 'ESRCH' ? pid : 0;
  }
}

/**
 * 两次 `stat` 说的是不是同一个目录对象（#444）。
 *
 * 判死到动手之间 `lockPath` 上可能已经是别人**刚建好的新锁** —— 比 inode + 出生时间：
 * 同一个目录对象这两项不变，删掉再建同名目录必然不同。`ino` 拿不到（0）时退回出生时间。
 */
function sameLockObject(before, after) {
  if (!after) return false;
  if (before.ino && after.ino) return before.ino === after.ino && before.birthtimeMs === after.birthtimeMs;
  return before.birthtimeMs === after.birthtimeMs;
}

/**
 * 进接管闸：只要一个等锁方拿到「搬走死锁」的资格（#444）。
 * 返回 false = 这轮不接管（别人正在接管 / 建不了闸），调用方照常等一轮再看。
 *
 * 闸残留（接管方在闸内崩了）按 mtime 清：判据与锁超龄同源 —— 闸内只有一次 stat + 一次 rm，正常毫秒级，
 * 过了 `GATE_STALE_MS` 还在就是无主。清闸本身用 `rename` 仲裁（只有一个能搬走），且**清完这轮不接管**：
 * 免得两个进程同时判「闸无主」后一起进闸。
 */
function enterTakeoverGate(gate) {
  try {
    fs.mkdirSync(gate);
    return true;
  } catch (error) {
    if (error?.code !== 'EEXIST') return false;
    let stat;
    try { stat = fs.statSync(gate); } catch { return false; }
    if (Date.now() - stat.mtimeMs < GATE_STALE_MS) return false;
    const captured = `${gate}${CAPTURED_PREFIX}${process.pid}.${Date.now()}`;
    try { fs.renameSync(gate, captured); } catch { return false; }
    try { fs.rmSync(captured, { recursive: true, force: true }); } catch { /* 留垃圾，不误删锁 */ }
    return false;
  }
}

/**
 * 超龄接管：持锁进程已死（pid 可证明不存在）**或** mtime 超龄（目录锁与旧版普通文件同一套判据）。
 * 返回 true 只代表「锁确实已经不在了（或刚被我清掉）」→ 调用方可以立刻重抢；
 * 删不掉（Windows 上句柄还开着 → `EPERM`/`EBUSY`、目录 ACL 只读、闸被别的进程占着）就回 false，
 * 让调用方走「等 + 截止检查」—— 否则 RETRY 会变成没有期限的忙等（#157 审校）。
 *
 * 独占（#444）：接管闸决定谁有资格删这把死锁，闸内复核对象身份决定这份资格还算不算数。
 * 先读 token（或先 rename）再 `rm` 的老写法都缺这一步独占 —— 窗口里别人能删掉刚建好的新锁。
 *
 * ponytail: 闸靠 mtime 自愈，阈值 `GATE_STALE_MS`（2000ms）比闸的真实寿命（毫秒级）宽得多，所以残留闸会被清掉重进。
 * 上限不是「无害」，是「概率被压到可接受」：复核（`sameLockObject`）与 `rmSync` 之间不是原子的 —— 接管方 A 在这两步
 * 之间被挂起、B 复核完才动手，A 删锁并重建后 B 的 `rm` 落在其后，删掉的就是 A 刚建好的活锁 → 两个写者。
 * 这一段只靠「两个删者同时在闸内」需要接管方在闸内被挂起 ≥ `GATE_STALE_MS` 才出现来挡；没有更强的保证。
 * 彻底关死要 OS 级文件锁或带心跳的租约；单机台账场景下一条闸 + 对象复核够用，跨机强互斥再上租约。
 */
function takeOverIfStale(lockPath, staleMs) {
  let stat;
  try {
    stat = fs.statSync(lockPath);
  } catch {
    return true;   // 刚被别人释放：立刻重抢，不用等一轮
  }
  const deadPid = ownerGone(lockPath);
  if (!deadPid && Date.now() - stat.mtimeMs < staleMs) return false;
  const gate = `${lockPath}${GATE_SUFFIX}`;
  if (!enterTakeoverGate(gate)) return false;   // 别人正在接管：等一轮，别跟着删
  try {
    let now;
    try {
      now = fs.statSync(lockPath);
    } catch {
      return true;   // 闸外已被别人接管：锁没了，立刻重抢
    }
    // 判死那次 statSync 才是身份基准：闸外这段里锁可能已经被别人接管并重建（新锁，可能是活锁），不碰。
    if (!sameLockObject(stat, now)) return false;
    try { fs.rmSync(lockPath, { recursive: true, force: true }); } catch { return false; }
  } finally {
    try { fs.rmdirSync(gate); } catch { /* 闸已被残留清理搬走：无需处理 */ }
  }
  console.warn(
    deadPid
      ? `[concerto] 锁的持有人 pid=${deadPid} 已不存在，按无主锁接管：${lockPath}`
      : `[concerto] 锁 stale（${stat.isDirectory() ? '目录锁' : '旧版锁文件'}超过 ${staleMs}ms 未释放），已按超龄接管：${lockPath}`,
  );
  return true;
}

/**
 * 释放：只删**能证明是自己的**那把。
 * `owner.json` 读不到（还没写进 / 已被接管 / 被删）一律按「不是我的」处理 ——
 * 那种窗口里删下去，删掉的是新持有者的锁，互斥当场破掉（#157 审校）；
 * 真·空锁残留由 mtime 超龄兜底，不会被这一行拖死。
 */
function releaseLock(lockPath, token) {
  const owner = lockOwner(lockPath);
  if (!owner || owner.token !== token) {
    if (owner) console.warn(`[concerto] 锁已被 pid=${owner.pid ?? '?'} 接管，本次不删：${lockPath}`);
    else console.warn(`[concerto] 锁里已没有本进程的 owner.json（可能被接管），本次不删：${lockPath}`);
    return;
  }
  try { fs.rmSync(lockPath, { recursive: true, force: true }); } catch { /* 已经没了 */ }
}

/**
 * 单轮抢锁：`mkdirSync` 成功即持锁；`EEXIST` 即被占（唯一判据）。
 * @returns {{release: () => void} | 'wait' | 'retry'}
 */
function tryTake(lockPath, staleMs, contended = false) {
  try {
    mkdirSharingRetry(lockPath);
  } catch (error) {
    if (error?.code === 'EEXIST') return takeOverIfStale(lockPath, staleMs) ? RETRY : WAIT;
    // #296：Win32 上释放锁时 `rmSync` 删除目录的瞬间，等锁方 `mkdirSync` 可能报 EPERM/EACCES/EBUSY
    // （delete-pending），而不是 EEXIST —— 此前撞过占用（刚看到这把锁存在/在释放）就按竞争再等一轮。
    // #352 CI 实证：**第一次** mkdir 也会撞共享冲突（runner 上扫描器/delete-pending，`mkdir` 直接 EPERM），
    // 所以「第一次失败 = 真故障」不成立：`mkdirSharingRetry` 先用小预算重试区分瞬时占用与真故障，
    // 到这里仍是共享冲突才判真写故障（盘满/ACL/路径被占），原样上抛，不把写故障拖成锁超时。
    if (contended && SHARING_VIOLATION.has(error?.code)) return WAIT;
    throw markLockError(error, lockPath);
  }
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  try {
    fs.writeFileSync(join(lockPath, OWNER_FILE), JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token, host: HOST }));
  } catch (error) {
    // 拿到锁却写不进持有人：必须收掉这把空锁，否则后续写入要空等超龄（#151 教训）。
    try { fs.rmSync(lockPath, { recursive: true, force: true }); } catch { /* 删不掉只能等超龄接管 */ }
    throw markLockError(error, lockPath);
  }
  return { release: () => releaseLock(lockPath, token) };
}

function budgetOf(opts) {
  const byOpts = Number(opts.budgetMs);
  if (Number.isFinite(byOpts) && byOpts > 0) return byOpts;
  const byEnv = Number(process.env.DSH_LOCK_BUDGET_MS);
  return Number.isFinite(byEnv) && byEnv > 0 ? byEnv : BUDGET_MS;
}

/**
 * 预算的下限之一是「真试过的次数」（#198）。
 *
 * 只按墙钟算会把**自己被调度饿住**误判成「锁被占着」：全量跑时几十个 node 进程与 git 子进程抢 CPU，
 * 等锁的一侧 2s 里可能只试了 3 次（正常该 100 次）→ 抛 LEDGER_LOCK_TIMEOUT，一次本来能成的写被判失败
 * （#198 实测：两个真进程各写 50 次的用例就是这么红的，回执里持有者 pid 还活着）。
 * 所以「时间到」之外还要「该试的次数已经试过」：被饿住的继续等，真被占住的照旧在预算附近放弃。
 */
function minAttempts(budgetMs) {
  return Math.max(1, Math.ceil(budgetMs / RETRY_MS));
}

function lockTimeout(lockPath, opts, budgetMs) {  const owner = lockOwner(lockPath);
  const error = new Error(
    `锁抢占超时：${lockPath}（预算 ${budgetMs}ms）`
    + `${owner?.pid ? `；持有者 pid=${owner.pid}` : ''}。若确认无进程在写，等锁超龄或手工删该目录。`,
  );
  error.code = opts.code ?? 'LOCK_TIMEOUT';
  error.lockPath = lockPath;
  error.fsLock = true;
  return error;
}

/** 抢锁的公共前缀：先把父目录建出来（锁目录自身由 `mkdirSync` 当互斥点）。 */
function prepare(lockPath) {
  try {
    // 同一族问题（#352 CI）：建父目录也会撞 delete-pending/扫描器，先小预算重试再判真故障。
    mkdirSharingRetry(dirname(lockPath), { recursive: true });
  } catch (error) {
    throw markLockError(error, lockPath);
  }
}

function acquireSync(lockPath, opts) {
  const budget = budgetOf(opts);
  const staleMs = Number.isFinite(Number(opts.staleMs)) && Number(opts.staleMs) > 0 ? Number(opts.staleMs) : STALE_MS;
  const deadline = Date.now() + budget;
  const floor = minAttempts(budget);
  let attempts = 0;
  let contended = false;
  prepare(lockPath);
  for (;;) {
    const taken = tryTake(lockPath, staleMs, contended);
    if (taken !== WAIT && taken !== RETRY) return taken.release;
    contended = true;
    attempts += 1;
    // 截止检查对 RETRY 同样有效：接管清不掉时不许无限空转（#157 审校）。
    // 时间与次数两个下限都到才放弃（#198：只看墙钟会把自己被饿住当成锁被占）。
    if (attempts >= floor && Date.now() >= deadline) throw lockTimeout(lockPath, opts, budget);
    if (taken === WAIT) sleepSync(RETRY_MS);
  }
}

async function acquireAsync(lockPath, opts) {
  const budget = budgetOf(opts);
  const staleMs = Number.isFinite(Number(opts.staleMs)) && Number(opts.staleMs) > 0 ? Number(opts.staleMs) : STALE_MS;
  const deadline = Date.now() + budget;
  const floor = minAttempts(budget);
  // 退避可注入（#245）：调用的**次数**就是「睡没睡一轮」的判据，用例不必再用挂钟耗时猜。
  const backoff = typeof opts.sleep === 'function' ? opts.sleep : sleep;
  let attempts = 0;
  let contended = false;
  prepare(lockPath);
  for (;;) {
    const taken = tryTake(lockPath, staleMs, contended);
    if (taken !== WAIT && taken !== RETRY) return taken.release;
    contended = true;
    attempts += 1;
    if (attempts >= floor && Date.now() >= deadline) throw lockTimeout(lockPath, opts, budget);
    if (taken === WAIT) await backoff(RETRY_MS);
  }
}

/**
 * 持锁跑 `fn`，`finally` 必释放（进程崩溃的残留由「持有人已死（pid 可证明不存在且同主机）或 mtime 超龄」接管：
 * 先拿 `.takeover` 闸独占，闸内复核对象身份，再 `rmSync` 删锁（见 `takeOverIfStale`）；不靠信号处理器）。
 *
 * - 默认（异步）：等锁期间 `await`，不让出的事件循环不会阻塞别的任务 —— 台账的 `fn` 是 async 的，
 *   持锁期本来就会让出，同步阻塞会让同进程里排队的第二个写者永远等不到锁。
 * - `opts.sync === true`：等锁用 `Atomics.wait` 阻塞，`fn` 必须是同步函数。给整条链路同步的调用方。
 *
 * @param {string} lockPath 锁目录路径（不存在则创建；普通文件视为旧版残留，按 mtime 超龄清理）
 * @param {() => any} fn 临界区；返回 Promise 时锁held到它落定
 * @param {{sync?: boolean, budgetMs?: number, staleMs?: number, code?: string, sleep?: (ms: number) => any}} [opts]
 *   `code` 是超时错误的 `error.code`（调用方与测试认它，如 `LEDGER_LOCK_TIMEOUT`）；
 *   `sleep` 只作用于异步路径：注入退避计时器，让用例按「请求了几次退避」判，不按耗时判（#245）。
 */
export function withFileLock(lockPath, fn, opts = {}) {
  if (typeof lockPath !== 'string' || !lockPath) throw new TypeError('withFileLock: lockPath 必填');
  if (typeof fn !== 'function') throw new TypeError('withFileLock: fn 必填');
  if (opts.sync === true) {
    const release = acquireSync(lockPath, opts);
    try { return fn(); } finally { release(); }
  }
  return acquireAsync(lockPath, opts).then(async (release) => {
    try { return await fn(); } finally { release(); }
  });
}

/** 写失败（原子替换 / 读回校验）。调用方按自己的错误码翻译，不要吞。 */
function fsWriteError(reason) {
  const error = new Error(`写文件失败：${reason}`);
  error.code = 'FS_WRITE_FAILED';
  error.reason = reason;
  return error;
}

/** Win32 上「目标正被别人开着句柄」的三种码；都是共享冲突，不是「写不了盘」。 */
const SHARING_VIOLATION = new Set(['EPERM', 'EACCES', 'EBUSY']);
/**
 * 异步重试预算（#352：500 → 2000ms）。共享冲突一般只活到那个句柄关掉（毫秒级），
 * 但 Windows runner 上 Defender/索引器把目标持有 600ms+ 是常态 —— 500ms 预算会把
 * 「暂时被占用」判成写失败（PR #44 CI 单条红就是这么来的）。
 */
const RENAME_BUDGET_MS = 2000;
/** 退避首轮间隔；之后每轮翻倍，封顶 `RENAME_RETRY_MAX_MS`。 */
const RENAME_RETRY_MS = 5;
/** 退避上限：再翻倍已经换不来「句柄关掉」，只是把预算花在长睡上。 */
const RENAME_RETRY_MAX_MS = 200;
/** 异步路径次数硬上限（2000ms 预算在封顶 200ms 下约 20 轮）：注入假 sleep 时别真死循环。 */
const ASYNC_MAX_RETRIES = 24;
/**
 * 同步路径的预算（#274）：比异步小一个量级 —— 这段时间调用方通常持着锁，
 * 把锁占住等读者关句柄会把等锁的一侧推成 `MARKS_LOCK_TIMEOUT`（#274 实测该形态 10/4000）。
 */
const SYNC_RENAME_BUDGET_MS = 120;
/** 同步路径至少试几次退避（#352）：5+10+20 = 35ms，够撞过一个 Defender 级短窗口。 */
const SYNC_MIN_RETRIES = 3;
/** 同步路径次数硬上限：判据是墙钟，但 `sleepFn` 可注入（假睡时墙钟不前进），必须另有有限界。 */
const SYNC_MAX_RETRIES = 8;

const sharingConflict = (error) => SHARING_VIOLATION.has(error?.code) || SHARING_VIOLATION.has(error?.cause?.code);

/**
 * 建目录撞共享冲突时的预算（#352 CI 实证）：比 rename 小一个量级 —— 这里挡的是
 * delete-pending / 扫描器对**目录项**的瞬时占用，不是读者持有文件；而它跑在等锁之前，
 * 预算与当次 `withFileLock` 的等锁预算**不共用**，否则一次瞬时占用会把等锁方推成 `LOCK_TIMEOUT`。
 */
const MKDIR_BUDGET_MS = 400;
/** 建目录至少试几次退避：5+10+20+40 = 75ms，够撞过 delete-pending 级窗口。 */
const MKDIR_MIN_RETRIES = 4;
/** 次数硬上限：`sleepFn` 可注入，假睡时墙钟永不前进 —— 判据之外必须有个有限界（否则死循环）。 */
const MKDIR_MAX_RETRIES = 10;

/**
 * `mkdir` 撞共享冲突就地指数退避重试（#352 CI：windows-latest 上 `mkdir` 锁目录第一次就 EPERM）。
 *
 * Windows 上首次 `mkdir` 也会撞上「另一个进程刚删掉这个名字、目录项还在 delete-pending」或
 * 扫描器短暂持有 —— 所以「第一次 mkdir 失败 = 真故障」不成立，靠一个小预算重试来区分，
 * 耗尽才判真故障（原样抛，`code` 仍是 `EPERM`/`EACCES`/`EBUSY`，不许翻译成锁超时）。
 * `EEXIST` **从不重试**：那是竞争判据，由调用方决定「等一轮」还是「接管超龄锁」，
 * 在这里吞掉就等于把互斥判据变成忙等。
 *
 * @param {string} dir 目录
 * @param {{budgetMs?: number, retryMs?: number, maxMs?: number, recursive?: boolean, sleepFn?: (ms: number) => any}} [options]
 */
function mkdirSharingRetry(dir, { budgetMs = MKDIR_BUDGET_MS, retryMs = RENAME_RETRY_MS, maxMs = RENAME_RETRY_MAX_MS, recursive = false, sleepFn = sleepSync } = {}) {
  const deadline = Date.now() + budgetMs;
  let retries = 0;
  for (;;) {
    try { return fs.mkdirSync(dir, recursive ? { recursive: true } : undefined); }
    catch (error) {
      if (!SHARING_VIOLATION.has(error?.code)) throw error;
      // 次数下限与 rename 同步路径同一口径：小预算下至少真试过几次，再判「预算耗尽」。
      if (retries >= MKDIR_MIN_RETRIES && Date.now() >= deadline) throw error;
      if (retries >= MKDIR_MAX_RETRIES) throw error;
      retries += 1;
      sleepFn(retryDelay(retries, retryMs, maxMs));
    }
  }
}

/**
 * 第 n 轮（n ≥ 1）退避睡多久：指数增长封顶，±25% 抖动打散同刻重试的进程。
 * 抖动之后再夹一次上限 —— 「封顶 200ms」必须字面成立（200×1.25=250 就不是封顶了）。
 */
function retryDelay(n, retryMs, maxMs) {
  const exp = Math.min(maxMs, retryMs * 2 ** (n - 1));
  return Math.min(maxMs, Math.max(1, Math.round(exp * (0.75 + Math.random() * 0.5))));
}

/**
 * 预算耗尽时还是共享冲突 → 可重试错误（#352）。
 * 只覆盖**未提交**的共享冲突：rename 已经成功、只剩读回被挡住是「已落盘未确认」（`committed`），
 * 那不是「没写成」，调用方重试只会重放一件已经做完的事 —— 那条路必须原样抛 `FS_WRITE_FAILED`
 * 并保住结构化标记，不许走到这里（#352 审校①）。
 * 结构化字段（`retryable`/`path`/`budgetMs`）是契约：调用方认字段，别匹配文案。
 * `cause` 保留原始 errno（`EPERM`/`EACCES`/`EBUSY`），供日志与人工排查。
 */
function writeBusyError(file, error, budgetMs) {
  const code = error?.cause?.code ?? error?.code;
  const busy = new Error(`目标文件暂时被占用，共享冲突 ${budgetMs}ms 预算内未解除（可重试）：${file}（${code}）`);
  busy.code = 'WRITE_BUSY';
  busy.retryable = true;
  busy.path = file;
  busy.budgetMs = budgetMs;
  // 只有 rename 阶段能产出 `WRITE_BUSY`（#352 审校①）：回执/文档据此解释「哪一步可重试」。
  busy.stage = 'rename';
  busy.cause = error?.cause ?? error;
  return busy;
}

/**
 * 同步 rename：共享冲突就地指数退避重试（#274 / #352）。预算为 0 时只试一次、原样上抛。
 * 只重试「目标被别人打开」这三个码（`SHARING_VIOLATION`），其它失败（`ENOSPC`/`ENOENT`…）立刻抛，不陪跑预算。
 * `sleepFn` 可注入：用例按「睡了几次、每次多久」断言，不按墙钟，CI 慢也不 flaky。
 */
function renameWithSharingRetry(from, to, {
  budgetMs = SYNC_RENAME_BUDGET_MS,
  retryMs = RENAME_RETRY_MS,
  minRetries = SYNC_MIN_RETRIES,
  maxRetries = SYNC_MAX_RETRIES,
  sleepFn = sleepSync,
} = {}) {
  const deadline = Date.now() + budgetMs;
  let retries = 0;
  for (;;) {
    try { return fs.renameSync(from, to); }
    catch (error) {
      if (!sharingConflict(error)) throw error;
      // 预算到点不算完：前 `minRetries` 次退避必须真试过（#352：120ms 下至少 3 次）。
      if (retries >= minRetries && Date.now() >= deadline) throw error;
      // 次数硬上限：`sleepFn` 可注入，假睡时墙钟不前进，单看时间会真死循环。
      if (retries >= maxRetries) throw error;
      retries += 1;
      const delay = retryDelay(retries, retryMs, RENAME_RETRY_MAX_MS);
      // 与异步侧同形（#352 审校②）：这一轮睡完就超预算 → 不再睡，直接按结果抛。
      // 否则退避加总会超过预算，持锁时间被放大成两倍（实测计划 [5,10,20,49,61] 计 145ms / 预算 120ms）。
      if (Date.now() + delay > deadline) throw error;
      sleepFn(delay);
    }
  }
}

/**
 * 原子替换的异步入口：Win32 上目标文件正被别的句柄打开时，`rename` 报 EPERM/EACCES/EBUSY。
 * 这类冲突会一直持续到那个句柄关掉 —— 同进程里它可能是**别人还没跑完的异步读**，
 * 所以这里必须 `await` 让出事件循环再重试（同步自旋会把事件循环钉住，句柄永远关不掉，
 * 冲突反而变成「等满预算也解不开」，实测比不重试更糟）。
 *
 * 出口分流（#352）：只有 `error.stage === 'rename'` 且预算耗尽仍是共享冲突 → `WRITE_BUSY`
 * （可重试，不是写坏）；其它阶段（`mkdir`/`write`/`verify`）失败与非共享冲突一律立刻抛
 * `FS_WRITE_FAILED`。两者都带 `cause`/`stage`，不吞错。
 * 例外是**提交点之后**的失败（`rename` 已成功、读回抛 EPERM/EBUSY，带 `committed`/`verifyFailed`）：
 * 盘上已经是本次字节，重试是重放已完成的事 —— 一律原样上抛，不并进 `WRITE_BUSY`（#352 审校①）。
 * 内层同步重试显式关掉（`renameBudgetMs: 0`）：预算只由这里的一份说了算，不叠加成 2000+120ms。
 *
 * @param {{budgetMs?: number, retryMs?: number, sleep?: (ms: number) => any}} [options]
 *   `sleep` 注入退避计时器，让用例按「请求了几次退避」判，不按耗时判（#352）。
 */
export async function writeFileAtomicAsync(file, content, { budgetMs = RENAME_BUDGET_MS, retryMs = RENAME_RETRY_MS, sleep: sleepFn = sleep } = {}) {
  const deadline = Date.now() + budgetMs;
  let retries = 0;
  for (;;) {
    try { return writeFileAtomic(file, content, { renameBudgetMs: 0 }); }
    catch (error) {
      // 提交点分类优先于错误性质（#352 审校①）：rename 已成功、只有读回被句柄挡住 = 「已落盘未确认」，
      // 不是「被占用、稍后重试」。归进 WRITE_BUSY 会把 committed/verifyFailed 丢掉，等于让调用方重放
      // 一件已经做完的写（盘上字节已经是新的）—— 原样抛出，标记照旧传出去。
      if (error?.committed) throw error;
      // 只有 rename 阶段可重试（#352 审校①）：`stage` 由 `writeFileAtomic` 按调用点标好，
      // 这里认字段不认 errno。建目录 / 写 tmp 阶段的 EACCES/EPERM 是**权限持久拒绝**
      // （目标文件根本没被碰），重试只会把「永远写不进去」伪装成「稍后重试就行」。
      if (error?.stage !== 'rename' || !sharingConflict(error)) throw error;
      retries += 1;
      // 次数兜底：墙钟判据在注入假 sleep 时不会前进（见 `renameWithSharingRetry` 同款理由）。
      if (retries > ASYNC_MAX_RETRIES) throw writeBusyError(file, error, budgetMs);
      const delay = retryDelay(retries, retryMs, RENAME_RETRY_MAX_MS);
      // 睡醒就超预算：不再空耗一个退避周期，直接交回「可重试」出口。
      if (Date.now() + delay > deadline) throw writeBusyError(file, error, budgetMs);
      await sleepFn(delay);
    }
  }
}

/**
 * 原子替换 + 读回校验（#149 的防线，全仓唯一一处）。
 *
 * tmp 与目标同目录（跨盘 rename 不原子），`renameSync` 后再读一遍比对内容 —— `rename` 返回
 * ≠ 文件已就位（Windows 上句柄被短暂持有、盘满、杀软扫描都会给出半截）。
 * 失败抛 `FS_WRITE_FAILED`（`error.reason` 带原始 errno / 差异），不返回半成品。
 * 其中**已提交但未能确认**（`renameSync` 之后读不回来，或读回来字节不等）额外带
 * `error.verifyFailed = true` —— 结构化标记，调用方据此翻成自己的冲突码。
 * 两种「已提交但没确认」要分开（#170/#179）：读回来**字节不等** = 盘上是别人的字节（真并发写），
 * 额外带 `error.readbackMismatch = true`；读回**自己抛错** = 盘上就是本次字节，只是没法确认，
 * 额外带 `error.committed = true` —— 调用方按「已落盘、未校验」处理，不许当成没写，
 * 也不许当成并发冲突（#179：Win32 上 rename 成功、读回 EPERM/EBUSY 是常态）。
 * 分类键是**阶段 + 提交点**，不是 errno：`mkdir`/`writeFileSync`/`renameSync` 自身失败 = 肯定没写成，
 * 不带 `committed` 标记（按普通写故障处理），但**带 `stage`**；其中只有 `rename` 阶段失败可重试
 * （同一个 `EACCES` 在写 tmp 阶段是权限持久拒绝，在 rename 阶段才可能是占用，见文件头）。
 * rename 一旦成功，盘上已经是本次字节，再读不回来只是「没法确认」。
 *
 * 同步路径撞满共享冲突预算仍抛 `FS_WRITE_FAILED`（不是 `WRITE_BUSY`）：调用方正持着锁，
 * 它没有「稍后重试」的余地，冲突码由上层自己翻（#352，见文件头）。
 *
 * @param {string} file 目标文件
 * @param {string} content 完整内容
 * @param {{renameBudgetMs?: number, retryMs?: number, sleep?: (ms: number) => any}} [options]
 *   `renameBudgetMs`：rename 撞共享冲突时的同步重试预算，默认 `SYNC_RENAME_BUDGET_MS`，0 = 只试一次
 *   （`writeFileAtomicAsync` 用它把预算留给外层 await 重试）；`sleep` 注入退避计时器（用例断言用）。
 */
export function writeFileAtomic(file, content, { renameBudgetMs = SYNC_RENAME_BUDGET_MS, retryMs = RENAME_RETRY_MS, sleep: sleepFn = sleepSync } = {}) {
  const text = String(content ?? '');
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  // 原文件权限要在建 tmp 之前取：tmp 按 umask 建出来，rename 后会把 0600 的配置放宽成 0644（#386 审校③）。
  let mode = null;
  try { mode = fs.statSync(file).mode & 0o777; } catch { /* 新文件：沿用 umask */ }
  // 分类键是**阶段**，不是 errno（#352 审校①）：同一个 `EACCES` 在建目录/写 tmp 阶段是权限持久拒绝
  // （目标文件根本没被碰），在 `rename` 阶段才可能是「目标被别的句柄占着」。只有 rename 阶段可重试，
  // 调用方（异步入口）按 `error.stage` 判，而不是猜 errno 集合。
  let stage = 'mkdir';
  // 提交点：rename 成功 = 盘上已经换成这次写的字节。之后任何「读不回来 / 字节不等」都是
  // 「已提交但没确认」的未知态，不能当成「肯定没写成」静默掉（#159 回归）。
  let committed = false;
  try {
    // 建目录也会撞 delete-pending/扫描器（#352 CI 实证），小预算重试后仍失败就是真写故障。
    mkdirSharingRetry(dirname(file), { recursive: true });
    stage = 'write';
    fs.writeFileSync(tmp, text, 'utf8');
    // 权限保留是尽力而为：取不到/改不动（网络盘、非 POSIX 语义）都只降级成 umask，不阻断写入。
    if (mode !== null) {
      try { fs.chmodSync(tmp, mode); } catch { /* 降级 */ }
    }
    stage = 'rename';
    renameWithSharingRetry(tmp, file, {
      budgetMs: renameBudgetMs,
      retryMs,
      // 预算 0 = 只试一次：至少 N 次的下限只在真给了预算时生效。
      minRetries: renameBudgetMs > 0 ? SYNC_MIN_RETRIES : 0,
      sleepFn,
    });
    committed = true;
    stage = 'verify';
    const back = fs.readFileSync(file, 'utf8');
    if (back !== text) {
      const error = fsWriteError(
        `读回校验失败：盘上内容不是本次写的字节（盘上 ${back.length} 字符${back.trim() ? '' : '，为空'}，`
        + `待写 ${text.length} 字符；${file}）`,
      );
      error.stage = 'verify';
      // 结构化标记：#149 的读回不符 = 「有人在窗口里写了别人的字节」，是并发冲突而不是「盘坏了」。
      // 调用方按这个标记翻成自己的冲突码（marks 侧 `MARKS_WRITE_CONFLICT`），别去匹配 reason 文本。
      error.verifyFailed = true;
      // 与「读回自己抛错」区分开（#170）：字节不等 = 真并发写，重试只会再撞一次。
      error.readbackMismatch = true;
      throw error;
    }
  } catch (error) {
    if (error?.code === 'FS_WRITE_FAILED') throw error;
    const failed = fsWriteError(`${error?.code ?? 'ERROR'}: ${error?.message ?? error}（${file}）`);
    // 原始 errno 留在 cause 上：调用方不能靠匹配 reason 文本认「共享冲突 vs 真故障」（#199）。
    failed.cause = error;
    // 阶段标记：异步入口只对 `stage === 'rename'` 重试（#352 审校①）。
    failed.stage = error?.stage ?? stage;
    // 读回那一步自己抛错（Win32 上 EPERM/EBUSY 是常态）：已提交 = 未知态，打标记让调用方响。
    // #179：`committed` 这个事实必须传出去 —— 盘上大概率就是本次字节，不是并发冲突，不该让人重放。
    if (committed) {
      failed.verifyFailed = true;
      failed.committed = true;
    }
    throw failed;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* tmp 已被 rename 吃掉，或压根没写出来 */ }
  }
}
