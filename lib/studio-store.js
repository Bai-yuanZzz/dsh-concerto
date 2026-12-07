/**
 * dsh-agent-team-autonomy / studio-store —— 工作室落盘数据：issue 台账（含仓库级串行开关）。
 *
 * 只做「读写」，不含任何监听/派单/LLM 逻辑（那些在各自的模块里）。
 * 落位固定为 <repo>/.coordinate/issues.json：
 *   { version, queue?, issues: [...] }  —— queue 是仓库级串行开关（一次只跑一单）。
 *
 * 硬约束：本文件不要加 `export default`（cordis 的 unwrapExports 会取 exports.default）。
 */
import fs from 'node:fs';
import { readFile, rename } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
// 单向依赖：live 只是台账的物化视图，不反向 import 本文件（否则成环）。
import { writeLive } from './studio-live.js';

/** 台账目录（相对仓库根）：统一收在 <repo>/.coordinate 下。 */
export const STUDIO_DIR = '.coordinate';
export const ISSUES_FILE = 'issues.json';
/** 台账写锁（#152）：与 issues.json 同目录，`openSync(..., 'wx')` 独占创建。 */
export const LEDGER_LOCK_FILE = `${ISSUES_FILE}.lock`;

const ISSUES_SCHEMA = 1;
/** 锁重试：50 次 × 20ms（≈1s），超时抛 LEDGER_LOCK_TIMEOUT。 */
// 20ms × 50 = 1s 等待：writeAtomic 复核失败会退避 100ms 再试一次，持锁方可能占这么久。
const LOCK_RETRIES = 50;
const LOCK_RETRY_MS = 20;
/** 锁内时间戳超过 60s 判超龄，允许接管（接管留日志；持锁方可能已崩）。 */
const LOCK_STALE_MS = 60000;

/** issue.progress 保留的最近条数（追加式，超出丢最旧）。 */
export const MAX_PROGRESS = 20;

/**
 * issue 状态集合（工具层校验用，不是写入侧硬闸）。
 *
 * 主链：READY → RUNNING → REVIEW → DONE / FAILED。
 * 规划/审计段（#25）：PLANNING（规划者定范围）→ RUNNING → AUDITING（判据引擎复查）
 * → APPROVING（等审校与合并闸）→ REVIEW → DONE。段可跳过 —— 单机小改可以直接 RUNNING → REVIEW。
 *
 * 现状：插件自己只写 READY/RUNNING/REVIEW/DONE/FAILED；PLANNING/AUDITING/APPROVING 目前无人写入，
 * 留给将来的规划者（plan §S4a）和外部执行器。它们进这个集合是为了两件事：`code_state` 台账视图
 * 按 STATUSES 全量分组（手写进去的单不会从视图里消失），以及外部规划者写这些值时有据可依。
 *
 * upsertIssue / saveIssues 仍**不拦未知状态**：手改台账、外部执行器写进来的值不该让整条流水线抛错。
 */
export const STATUSES = ['READY', 'RUNNING', 'PLANNING', 'AUDITING', 'APPROVING', 'REVIEW', 'DONE', 'FAILED'];

/** 归一化文件夹路径：反斜杠转正斜杠、去结尾斜杠、去开头 ./ */
export function normalizeFolder(value) {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
}

/**
 * 归一化进度流水：`[{ at, text }]`，丢掉空 text，只留最近 MAX_PROGRESS 条。
 * 追加式 —— 这里不合并、不排序，历史顺序就是写入顺序。
 */
export function normalizeProgress(value) {
  const list = Array.isArray(value) ? value : [];
  return list
    .map((item) => ({ at: String(item?.at ?? ''), text: String(item?.text ?? '').trim() }))
    .filter((item) => item.text)
    .slice(-MAX_PROGRESS);
}

function issuesPath(repoRoot) { return join(repoRoot, STUDIO_DIR, ISSUES_FILE); }

/**
 * 台账写失败（#149/#152）：调用方（landMerge 补偿链）只认这个码。
 * mkdir 失败与落盘失败走同一个码 —— 两者都是「台账没写进去」，不该分两条补偿路径。
 */
function ledgerWriteError(reason, extra = {}) {
  const error = new Error(`台账未落地${extra.recoveryPath ? `，待写内容在 ${extra.recoveryPath}` : ''}；原因：${reason}`);
  error.code = 'LEDGER_WRITE_FAILED';
  error.reason = reason;
  error.recoveryPath = extra.recoveryPath ?? '';
  return error;
}

/** 写失败后的重试退避（#149）：Windows 上宿主短暂持有句柄，一次退避多半就好。只重试一次。 */
const LEDGER_RETRY_MS = 100;

/**
 * 复核刚写的台账（#149）：`renameSync` 返回 ≠ 文件已经就位。
 * 三道都过才算落地：文件非空、`JSON.parse` 成功、待写的 id 全在册。
 *
 * 只查「待写 id 是否都在」，不要求集合完全相等：另一条路径并发写了更新的表时，
 * 盘上多出来的行是合法的（等值比对会把并发误判成写失败）。
 */
function verifyLedger(file, ids) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { ok: false, reason: `复核：文件读不到（${error?.code ?? error}）` };
  }
  // 空文件与半截 JSON 都必须判失败 —— 否则复核等于没做。
  if (!text || !text.trim()) return { ok: false, reason: '复核：文件为空' };
  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    return { ok: false, reason: `复核：JSON 不完整（${error?.message ?? error}）` };
  }
  const rows = Array.isArray(parsed) ? parsed : parsed?.issues;
  if (!Array.isArray(rows)) return { ok: false, reason: '复核：没有 issues 数组' };
  const have = new Set(rows.map((row) => String(row?.id ?? '')));
  const missing = ids.map((id) => String(id ?? '')).filter((id) => id && !have.has(id));
  if (missing.length) return { ok: false, reason: `复核：缺 ${missing.join(',')}` };
  return { ok: true };
}

/**
 * 台账落盘（#149）：写 tmp → rename → **复核** → 退避 100ms 重试一次 → 兜底 recovery 文件。
 *
 * 返回 `{ ok:true }` 或 `{ ok:false, recoveryPath, reason }`。调用方绝不许把失败当成功。
 * recovery 是 :86 坏文件留档（`issues.json.bad-<ts>`）的姊妹件：一个是「读到坏的」，
 * 一个是「写不进新的」，两边都把原文留在同目录给人捡。
 */
async function writeAtomic(file, text, ids = []) {
  let reason = '';
  // 只重试一次：无限重试会把合并/结算路径卡死。
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const tmp = `${file}.${process.pid}.${Date.now()}.${attempt}.tmp`;
    try {
      // #152：mkdir 收进 try —— 它在 try 外抛 EPERM 时既不重试也不落 recovery，
      // 而 landMerge 只认 LEDGER_WRITE_FAILED，等于又回到「git 落了、台账没落、无补偿」。
      fs.mkdirSync(dirname(file), { recursive: true });
      fs.writeFileSync(tmp, text, 'utf8');
      fs.renameSync(tmp, file);
      const check = verifyLedger(file, ids);
      if (check.ok) return { ok: true };
      reason = check.reason;
    } catch (error) {
      reason = `${error?.code ?? 'ERROR'}: ${error?.message ?? error}`;
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* tmp 已被 rename 吃掉，或压根没写出来 */ }
    }
    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, LEDGER_RETRY_MS));
  }
  // 兜底：待写内容原样落同目录 recovery 文件（Windows 文件名不允许冒号）。
  const recoveryPath = `${file}.recovery-${new Date().toISOString().replace(/:/g, '-')}`;
  try {
    fs.writeFileSync(recoveryPath, text, 'utf8');
  } catch (error) {
    return { ok: false, reason, recoveryPath: '', recoveryError: String(error?.message ?? error) };
  }
  return { ok: false, reason, recoveryPath };
}

async function readJson(file, fallback) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return fallback;
  }
  try {
    // 去 BOM：PowerShell 的 Set-Content/Out-File 默认写 UTF-8 BOM，JSON.parse 会直接炸。
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    // 坏文件不静默抹掉：先改名留档（issues.json.bad-<ts>），再返回空壳，下次 save 覆盖前留证据。
    try { await rename(file, `${file}.bad-${Date.now()}`); } catch { /* 读侧失败留档不了就算了 */ }
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// issues
// ---------------------------------------------------------------------------

/**
 * 读全部 issue 记录（保持文件顺序）。
 * 返回 { version, queue, issues } —— queue 是仓库级串行开关（默认 false = 并行分叉）。
 * 文件不存在返回空表。
 */
export async function loadIssues(repoRoot) {
  const raw = await readJson(issuesPath(repoRoot), undefined);
  if (raw === undefined) return { version: ISSUES_SCHEMA, queue: false, seq: 0, revision: 0, tombstones: [], issues: [] };
  // 容忍裸数组（手写/早期格式）与 {issues:[]} 两种形状。
  if (Array.isArray(raw)) return { version: ISSUES_SCHEMA, queue: false, seq: 0, revision: 0, tombstones: [], issues: raw };
  const parsedSeq = Number(raw.seq);
  const parsedRev = Number(raw.revision);
  return {
    version: raw.version ?? ISSUES_SCHEMA,
    queue: raw.queue === true,
    seq: Number.isSafeInteger(parsedSeq) && parsedSeq >= 0 ? parsedSeq : 0,
    // #152：老台账没有 revision，按 0 起算；下次 mutateLedger 写盘时补成 1。
    revision: Number.isSafeInteger(parsedRev) && parsedRev >= 0 ? parsedRev : 0,
    tombstones: Array.isArray(raw.tombstones) ? raw.tombstones : [],
    issues: Array.isArray(raw.issues) ? raw.issues : [],
  };
}

/**
 * 写全部 issue 记录（queue 开关随 wrapper 一起落盘）。
 *
 * **状态写入权**：常规状态变更走 `upsertIssue`（#94 终态单调性守卫在那儿）。
 * 本函数只给「整表替换型」写入用 —— 远端导入/墓碑/publish 快照/启动恢复/新单号 seq 落盘。
 * 新增调用点必须先在 `test/save-issues-guard.test.mjs` 的白名单里写明理由，否则测试红。
 */
export async function saveIssues(repoRoot, data) {
  const parsedSeq = Number(data.seq);
  const seq = Number.isSafeInteger(parsedSeq) && parsedSeq >= 0 ? parsedSeq : 0;
  const parsedRev = Number(data.revision);
  const body = {
    version: ISSUES_SCHEMA,
    queue: data.queue === true,
    seq,
    // #152：单调写计数器（每次 mutateLedger 落盘 +1）。键序固定，便于人读与 diff。
    revision: Number.isSafeInteger(parsedRev) && parsedRev >= 0 ? parsedRev : 0,
    tombstones: Array.isArray(data.tombstones) ? data.tombstones : [],
    issues: data.issues ?? [],
  };
  const written = await writeAtomic(
    issuesPath(repoRoot),
    JSON.stringify(body, null, 2),
    body.issues.map((item) => item?.id),
  );
  // #149：台账没落地就是没落地 —— 抛结构化错误，绝不让上游（合并/结算）以为成功。
  // EPERM 吞成成功曾让 #143 的 git 合并与台账分叉，只能手工补 status。
  if (!written.ok) throw ledgerWriteError(written.reason, { recoveryPath: written.recoveryPath });
  // 台账是唯一写口 → 现场视图在这里刷新，派单/结算/失败三处不必各挂一次。
  await writeLive(repoRoot, body);
  return body;
}

/** 读仓库级串行开关（一次只跑一单，对应 GitHub 的 Require branches to be up to date）。 */
export async function loadQueue(repoRoot) {
  return (await loadIssues(repoRoot)).queue === true;
}

/** 写仓库级串行开关。 */
export async function saveQueue(repoRoot, queue) {
  return mutateLedger(repoRoot, (data) => {
    data.queue = queue === true;
    return data.queue;
  });
}

/**
 * 「已落地」的唯一谓词（#146/#152）：status DONE **或** mergeCommit 在册。
 *
 * 三处调用点（本文件的写入守卫、`studio-dispatch-land.js` 的结算、
 * `studio-gates-merge.js` 的 recordGate/rereadMerged）以前各写一份，
 * 谓词一宽一窄就出现「一条路径认已落地、另一条还在写闸码/打回状态」。
 * 现在只此一份，改一处即三处生效。
 */
export function isLanded(issue) {
  return String(issue?.status ?? '').toUpperCase() === 'DONE' || !!String(issue?.mergeCommit ?? '').trim();
}

/**
 * 在已加载的台账快照上就地插入/更新一条 issue（#152）。
 *
 * 只给 `mutateLedger` 的 fn 用：它**不读盘、不落盘**，拿到的是锁内最新快照。
 * 在外层单独调用它等于又造一个语法一致的旧 bug（读-改-写），不要。
 */
export function applyIssuePatch(data, patch, opts = {}) {
  const id = String(patch?.id ?? '').trim();
  if (!id) throw new TypeError('applyIssuePatch: id 必填');
  const body = {
    ...patch,
    ...(Array.isArray(patch?.folders) ? { folders: patch.folders.map(normalizeFolder).filter(Boolean) } : {}),
  };
  const now = new Date().toISOString();
  const index = (data.issues ?? []).findIndex((item) => String(item.id) === id);
  if (index === -1) {
    (data.issues ??= []).push({ ...body, id, createdAt: patch.createdAt ?? now, updatedAt: now });
    return { ok: true, issue: data.issues[data.issues.length - 1] };
  }
  const prev = data.issues[index];
  const prevStatus = String(prev.status ?? '').trim().toUpperCase();
  const want = body.status === undefined ? undefined : String(body.status).trim().toUpperCase();
  // 只拦「真的改动 status」的写：DONE→DONE、REVIEW→REVIEW（合并窗口里的幂等重写）放行。
  if (isLanded(prev) && opts.reopen !== true && want !== undefined && want !== 'DONE' && want !== prevStatus) {
    return { ok: false, code: 'ISSUE_ALREADY_CLOSED', kept: prev.status, issue: prev, refused: { status: body.status } };
  }
  // 远端 reopen：远端说单子回到 open，旧 merge 证据必须作废（否则留下「READY + mergeCommit」的自相矛盾态），
  // 并留痕 remoteReopenAt。只有显式 source:'remote' 才做，本地 reopen 语义不变。
  if (opts.reopen === true && opts.source === 'remote') {
    body.mergeCommit = undefined;
    body.remoteReopenAt = body.remoteReopenAt ?? now;
  }
  data.issues[index] = { ...prev, ...body, id, updatedAt: now };
  return { ok: true, issue: data.issues[index] };
}

/**
 * 在已加载的台账快照上就地追加一条进度（#152）：空 text 忽略，保留最近 MAX_PROGRESS 条。
 * 同 applyIssuePatch —— 只给 mutateLedger 的 fn 用。
 * @returns {object|null} 更新后的 issue；issue 不存在返回 null
 */
export function appendProgressOn(data, id, text) {
  const row = (data.issues ?? []).find((item) => String(item.id) === String(id));
  if (!row) return null;
  const body = String(text ?? '').trim();
  if (!body) return row;
  const prev = Array.isArray(row.progress) ? row.progress : [];
  const now = new Date().toISOString();
  row.progress = normalizeProgress([...prev, { at: now, text: body }]);
  row.updatedAt = now;
  return row;
}

/** 台账「内容视图」快照：剔除 revision，只留 fn 声明之外的字段用来比对。 */
function ledgerSnapshot(data) {
  return {
    meta: JSON.stringify({
      queue: data.queue === true,
      seq: data.seq ?? 0,
      tombstones: data.tombstones ?? [],
    }),
    rows: new Map((data.issues ?? []).map((row) => [String(row?.id ?? ''), JSON.stringify(row)])),
  };
}

const sameSnapshot = (a, b) => a.meta === b.meta
  && a.rows.size === b.rows.size
  && [...a.rows].every(([id, text]) => b.rows.get(id) === text);

/** 现读的台账与 fn 跑之前的快照相比，哪些条目/字段被别的路径动过。 */
function ledgerDrift(latest, pristine) {
  const drift = [];
  const meta = JSON.stringify({
    queue: latest.queue === true,
    seq: latest.seq ?? 0,
    tombstones: latest.tombstones ?? [],
  });
  if (meta !== pristine.meta) drift.push('queue/seq/tombstones');
  const rows = new Map((latest.issues ?? []).map((row) => [String(row?.id ?? ''), JSON.stringify(row)]));
  for (const [id, text] of pristine.rows) if (rows.get(id) !== text) drift.push(id);
  for (const id of rows.keys()) if (!pristine.rows.has(id)) drift.push(id);
  return [...new Set(drift)];
}

function lockPath(repoRoot) { return join(repoRoot, STUDIO_DIR, LEDGER_LOCK_FILE); }

/** 锁超龄？（#152）持锁进程崩掉时锁文件会留在盘上，超过 60s 允许接管并留日志。 */
function lockIsStale(file) {
  let at = NaN;
  try {
    at = Date.parse(String(JSON.parse(fs.readFileSync(file, 'utf8'))?.at ?? ''));
  } catch { /* 坏锁文件：退回 mtime 判龄 */ }
  if (!Number.isFinite(at)) {
    try { at = fs.statSync(file).mtimeMs; } catch { return false; }
  }
  return Number.isFinite(at) && Date.now() - at > LOCK_STALE_MS;
}

/**
 * 拿台账写锁（#152）：`openSync(..., 'wx')` 独占创建，锁内写 `{pid, at, token}`。
 * 50 × 20ms（≈1s）重试，仍拿不到抛 LEDGER_LOCK_TIMEOUT；超 60s 的锁接管并 log。
 * 返回释放函数（只删自己那把 —— 被接管后不能替新持有者解锁）。
 */
async function acquireLedgerLock(repoRoot) {
  const file = lockPath(repoRoot);
  try {
    fs.mkdirSync(dirname(file), { recursive: true });
  } catch (error) {
    throw ledgerWriteError(`台账目录建不出来（${error?.code ?? 'ERROR'}: ${error?.message ?? error}）`);
  }
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const releaseLock = () => {
    try {
      if (JSON.parse(fs.readFileSync(file, 'utf8'))?.token === token) fs.unlinkSync(file);
    } catch { /* 已被接管或已删除：不是自己的锁就不动 */ }
  };
  let confirmPending = false;
  let attempt = 0;
  while (attempt < LOCK_RETRIES) {
    try {
      const fd = fs.openSync(file, 'wx');
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token })); } finally { fs.closeSync(fd); }
      return releaseLock;
    } catch (error) {
      // 判据按**现场**分三段，不按 errno 集合（#155/#156）：openSync(...,'wx') 撞到已存在的
      // 文件在 Win32 上常报 EPERM/EACCES 而非 EEXIST（删除/共享语义差异），按错误码分类会把
      // 真并发误报成写失败；反过来，把「.coordinate 不可写」谎报成「锁被占用」也一样错。
      //   ① stat 到文件 → 别人正拿着（或刚释放/接管），继续重试，超龄则接管（现状保留）；
      //   ② stat 报 ENOENT → 不能立即定性：对方可能刚在 openSync 与 statSync 之间释放了锁
      //      （EEXIST 时尤其常见）。做一次**不等待**的确认（不占普通重试次数）：
      //      真写故障（EROFS/ENOSPC/ACL）是持久的，第二把必同样失败 → LEDGER_WRITE_FAILED；
      //      「别人刚释放」是一次性窗口，第二把必成功 → 回到正常抢锁 #156。
      //      旧实现（#156 第一版）在这里直接判写故障，真并发下会把释放窗口误报成盘坏。
      //   ③ stat 报其它错（目录不可读/不可写）→ 真故障，抛 LEDGER_WRITE_FAILED。
      let stat = null;
      try { stat = fs.statSync(file); } catch (statError) {
        if (String(statError?.code ?? '') !== 'ENOENT') {
          throw ledgerWriteError(`台账锁建不出来（${error?.code ?? 'ERROR'}: ${error?.message ?? error}；路径 ${file}）`);
        }
      }
      if (!stat) {
        if (!confirmPending) { confirmPending = true; continue; } // 立即再试一把：不 sleep、不计轮次
        throw ledgerWriteError(`台账锁建不出来，盘上没有该锁文件（${error?.code ?? 'ERROR'}: ${error?.message ?? error}；路径 ${file}）`);
      }
      // 见到持锁者 → 已回到正常竞争，下一次空窗重新给一次确认（不做成整次调用的终身标记）。
      confirmPending = false;
      if (lockIsStale(file)) {
        console.error(`[code-studio] 台账锁超过 ${LOCK_STALE_MS}ms 未释放，按超龄接管：${file}`);
        try { fs.unlinkSync(file); } catch { /* 别人抢先删了，下一轮继续抢 */ }
      }
    }
    attempt += 1;
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }
  const error = new Error(`台账锁被占用（${file}），${LOCK_RETRIES} 次重试后仍未拿到；若确认无进程在写，等锁超龄或手工删该文件。`);
  error.code = 'LEDGER_LOCK_TIMEOUT';
  error.lockPath = file;
  throw error;
}

/**
 * 台账的唯一写出口（#152）。
 *
 * 收口之前每个写点（upsertIssue / appendProgress / settleIssue / recordGate）各自
 * 「load 全表 → 改一行 → 整表回写」，并发时后写的整表覆盖前写的（#149 自己撞到过一次），
 * 且 recordGate 的「已 DONE 就不写闸码」判断在锁外读快照，窗口里另一路落地仍会把闸码写进已完成的单。
 *
 * 现在的顺序：拿进程间文件锁 → **锁内重读**（不用调用方手里的快照）→ `fn(data)` 就地改 →
 * 写前一刻再读、按 `fn` 未声明的条目复核版本（被别路改过就抛 LEDGER_WRITE_CONFLICT）→
 * `revision + 1` → 原子写。
 *
 * 冲突**不重放 fn**：fn 有副作用（追加 progress / 写 recovery / 改内存对象），重放会重复追加。
 *
 * @param {string} repoRoot 仓库根
 * @param {(data: {issues: object[], queue?: boolean, seq?: number, tombstones?: object[]}) => any} fn 就地修改 data
 * @param {{ids?: string[]}} [opts] ids = 本次声明要改的条目（用于冲突回执与人工核对）
 * @returns {Promise<any>} fn 的返回值
 */
export async function mutateLedger(repoRoot, fn, opts = {}) {
  if (typeof fn !== 'function') throw new TypeError('mutateLedger: fn 必填');
  const declared = (Array.isArray(opts.ids) ? opts.ids : []).map((id) => String(id));
  const release = await acquireLedgerLock(repoRoot);
  try {
    const data = await loadIssues(repoRoot);
    const pristine = ledgerSnapshot(data);
    const value = await fn(data);
    // 什么都没改（例如守卫拒绝的写）→ 不落盘、不 bump revision：拒绝就是「一个字都没落盘」。
    if (sameSnapshot(ledgerSnapshot(data), pristine)) return value;
    // 写前一刻重读：绕过本锁的写者（saveIssues 的其他调用点）可能在这条窗口里插队。
    const latest = await loadIssues(repoRoot);
    const drift = ledgerDrift(latest, pristine);
    if (drift.length) {
      const error = new Error(
        `台账在写入前被另一条路径改过（${drift.join('、')}），本次不写、也不重放 fn；请重读后重试。`
        + `（本次声明写 ${declared.length ? declared.join('、') : '空'}）`,
      );
      error.code = 'LEDGER_WRITE_CONFLICT';
      error.ids = drift;
      error.declaredIds = declared.filter((id) => drift.includes(id));
      throw error;
    }
    data.revision = (Number.isSafeInteger(latest.revision) ? latest.revision : 0) + 1;
    await saveIssues(repoRoot, data);
    return value;
  } finally {
    release();
  }
}

/**
 * 插入或按 id 更新一条 issue（id 用源码里的 issue 编号字符串，如 "12"/"gh-12"）。
 * 已存在的记录做浅合并：调用方只传要改的字段即可（状态、report、tags…）。
 *
 * #94 单调性守卫：单子一旦终态（status DONE，或已记 mergeCommit —— 合并落地与
 * settleIssue 写 DONE 之间有个 mergeCommit 在册但 status 还是 REVIEW 的窗口），
 * 普通写入不许再把 status 打回非终态；DONE→DONE 幂等重写（改报告正文等）放行。
 * 确要重开走运维入口：`upsertIssue(dir, patch, { reopen: true })`。
 * 命中守卫返回 `{ ok:false, code:'ISSUE_ALREADY_CLOSED', kept, issue, refused }`，
 * 调用方不得静默吞 —— 要写进日志/回执。
 */
export async function upsertIssue(repoRoot, patch, opts = {}) {
  const id = String(patch?.id ?? '').trim();
  if (!id) throw new TypeError('upsertIssue: id 必填');
  const res = await mutateLedger(repoRoot, (data) => applyIssuePatch(data, patch, opts), { ids: [id] });
  return res?.ok === false ? res : res?.issue;
}

export async function getIssue(repoRoot, id) {
  const data = await loadIssues(repoRoot);
  return data.issues.find((item) => String(item.id) === String(id));
}

/**
 * 追加一条进度（`issue.progress = [{ at, text }]`，保留最近 MAX_PROGRESS 条）。
 *
 * 只写 progress 一个字段：其它字段（report/status/review/childId…）原样不动 ——
 * 这正是它与 `set` 别的字段的区别。空 text 直接忽略，不写盘。
 * @returns {Promise<object|null>} 更新后的 issue；issue 不存在返回 null
 */
export async function appendProgress(repoRoot, id, text) {
  return mutateLedger(repoRoot, (data) => appendProgressOn(data, id, text), { ids: [String(id)] });
}

// ---------------------------------------------------------------------------
// 自检：node lib/studio-store.js  （ponytail：一个能跑的最小检查，坏逻辑即失败）
// ---------------------------------------------------------------------------
async function demo() {
  const assert = (cond, msg) => { if (!cond) throw new Error(`demo failed: ${msg}`); };

  // IO：写到临时仓库根，读写一致
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'studio-store-'));
  try {
    await upsertIssue(root, { id: '12', title: '修登录', repo: 'o/n', body: '...', folders: ['src\\auth', 'src/api/'] });
    await upsertIssue(root, { id: '12', status: 'DONE', report: '改好了' });
    const one = await getIssue(root, '12');
    assert(one.status === 'DONE' && one.report === '改好了' && one.title === '修登录', 'issue merge keeps fields');
    assert(one.folders.join(',') === 'src/auth,src/api', 'folders normalized on write');
    assert((await loadIssues(root)).issues.length === 1, 'no duplicate issue');
    // queue 开关：默认关，开了随 wrapper 落盘，写 issue 不丢。
    assert((await loadQueue(root)) === false, 'queue default off');
    await saveQueue(root, true);
    assert((await loadQueue(root)) === true, 'queue persisted');
    await upsertIssue(root, { id: '13', title: '再加一单' });
    assert((await loadQueue(root)) === true, 'queue survives upsertIssue');
    const all = await loadIssues(root);
    assert(all.queue === true && all.issues.length === 2, 'wrapper roundtrip');
    // 状态集合：新段在册，未知状态不拦（宽松写入是刻意的）。
    assert(['PLANNING', 'AUDITING', 'APPROVING'].every((s) => STATUSES.includes(s)), 'need-planning statuses listed');
    await upsertIssue(root, { id: '14', status: 'NOT_A_STATUS' });
    assert((await getIssue(root, '14')).status === 'NOT_A_STATUS', 'unknown status still writable');
    // progress：只追加、不动别的字段；超 20 条丢最旧；空 text 忽略。
    await upsertIssue(root, { id: '15', status: 'RUNNING', report: '原报告' });
    for (let i = 1; i <= 21; i += 1) await appendProgress(root, '15', `第 ${i} 步`);
    const pg = await getIssue(root, '15');
    assert(Array.isArray(pg.progress) && pg.progress.length === MAX_PROGRESS, `progress capped at ${MAX_PROGRESS}, got ${pg.progress?.length}`);
    assert(pg.progress[0].text === '第 2 步' && pg.progress.at(-1).text === '第 21 步', 'oldest progress dropped');
    assert(pg.status === 'RUNNING' && pg.report === '原报告', 'appendProgress leaves other fields untouched');
    await appendProgress(root, '15', '   ');
    assert((await getIssue(root, '15')).progress.length === MAX_PROGRESS, 'blank progress ignored');
    assert((await appendProgress(root, 'nope', 'x')) === null, 'appendProgress returns null for unknown issue');
    // #94 单调性守卫：终态单不许被普通写打回非终态；其它字段照常可写；显式 reopen 才放行。
    const late = await upsertIssue(root, { id: '12', status: 'REVIEW', report: '迟到的结算' });
    assert(late.ok === false && late.code === 'ISSUE_ALREADY_CLOSED' && late.kept === 'DONE', 'DONE 不许被打回 REVIEW（结构化拒绝）');
    assert((await getIssue(root, '12')).status === 'DONE' && (await getIssue(root, '12')).report === '改好了', '拒绝的写入一个字都没落盘');
    await upsertIssue(root, { id: '12', status: 'DONE', report: '补的报告' });
    assert((await getIssue(root, '12')).report === '补的报告', 'DONE→DONE 幂等重写放行');
    await upsertIssue(root, { id: '12', tags: ['x'] });
    assert((await getIssue(root, '12')).tags?.[0] === 'x' && (await getIssue(root, '12')).status === 'DONE', '不带 status 的写照常');
    // mergeCommit 在册但 status 还是 REVIEW（合并落地 → landMerge 写 DONE 之间的窗口）：不许打回别的态。
    await upsertIssue(root, { id: '16', status: 'REVIEW', mergeCommit: 'abc123' });
    await upsertIssue(root, { id: '16', status: 'REVIEW' });
    assert((await getIssue(root, '16')).status === 'REVIEW', '合并窗口里的同态幂等写放行');
    assert((await upsertIssue(root, { id: '16', status: 'RUNNING' })).code === 'ISSUE_ALREADY_CLOSED', '已记 mergeCommit 的单不许回 RUNNING');
    await upsertIssue(root, { id: '16', status: 'DONE' });
    assert((await getIssue(root, '16')).status === 'DONE', '合并落地写 DONE 放行');
    await upsertIssue(root, { id: '16', status: 'RUNNING' }, { reopen: true });
    assert((await getIssue(root, '16')).status === 'RUNNING', 'reopen:true 是唯一的重开入口');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  console.log('studio-store: demo OK');
}

// 仅在直接执行时跑 demo（被 import 时不跑）。
if (process.argv[1] && normalize(process.argv[1]).endsWith('studio-store.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
