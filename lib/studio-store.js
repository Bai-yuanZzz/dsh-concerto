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

const ISSUES_SCHEMA = 1;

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
  fs.mkdirSync(dirname(file), { recursive: true });
  let reason = '';
  // 只重试一次：无限重试会把合并/结算路径卡死。
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const tmp = `${file}.${process.pid}.${Date.now()}.${attempt}.tmp`;
    try {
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
  if (raw === undefined) return { version: ISSUES_SCHEMA, queue: false, seq: 0, tombstones: [], issues: [] };
  // 容忍裸数组（手写/早期格式）与 {issues:[]} 两种形状。
  if (Array.isArray(raw)) return { version: ISSUES_SCHEMA, queue: false, seq: 0, tombstones: [], issues: raw };
  const parsedSeq = Number(raw.seq);
  return {
    version: raw.version ?? ISSUES_SCHEMA,
    queue: raw.queue === true,
    seq: Number.isSafeInteger(parsedSeq) && parsedSeq >= 0 ? parsedSeq : 0,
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
  const body = {
    version: ISSUES_SCHEMA,
    queue: data.queue === true,
    seq,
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
  if (!written.ok) {
    const where = written.recoveryPath || '（recovery 文件也写不进去，见 error.recoveryError）';
    const error = new Error(`台账未落地，待写内容在 ${where}；原因：${written.reason}`);
    error.code = 'LEDGER_WRITE_FAILED';
    error.recoveryPath = written.recoveryPath;
    error.reason = written.reason;
    throw error;
  }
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
  const data = await loadIssues(repoRoot);
  data.queue = queue === true;
  await saveIssues(repoRoot, data);
  return data.queue;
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
  const body = {
    ...patch,
    ...(Array.isArray(patch?.folders) ? { folders: patch.folders.map(normalizeFolder).filter(Boolean) } : {}),
  };
  const data = await loadIssues(repoRoot);
  const now = new Date().toISOString();
  const index = data.issues.findIndex((item) => String(item.id) === id);
  if (index === -1) {
    data.issues.push({ ...body, id, createdAt: patch.createdAt ?? now, updatedAt: now });
  } else {
    const prev = data.issues[index];
    const prevStatus = String(prev.status ?? '').trim().toUpperCase();
    const closed = prevStatus === 'DONE' || !!prev.mergeCommit;
    const want = body.status === undefined ? undefined : String(body.status).trim().toUpperCase();
    // 只拦「真的改动 status」的写：DONE→DONE、REVIEW→REVIEW（合并窗口里的幂等重写）放行。
    if (closed && opts.reopen !== true && want !== undefined && want !== 'DONE' && want !== prevStatus) {
      return { ok: false, code: 'ISSUE_ALREADY_CLOSED', kept: prev.status, issue: prev, refused: { status: body.status } };
    }
    // 远端 reopen：远端说单子回到 open，旧 merge 证据必须作废（否则留下「READY + mergeCommit」的自相矛盾态），
    // 并留痕 remoteReopenAt。只有显式 source:'remote' 才做，本地 reopen 语义不变。
    if (opts.reopen === true && opts.source === 'remote') {
      body.mergeCommit = undefined;
      body.remoteReopenAt = body.remoteReopenAt ?? now;
    }
    data.issues[index] = { ...prev, ...body, id, updatedAt: now };
  }
  await saveIssues(repoRoot, data);
  return data.issues.find((item) => String(item.id) === id);
}

export async function getIssue(repoRoot, id) {
  const data = await loadIssues(repoRoot);
  return data.issues.find((item) => String(item.id) === String(id));
}

/**
 * 追加一条进度（`issue.progress = [{ at, text }]`，保留最近 MAX_PROGRESS 条）。
 *
 * 只写 progress 一个字段：upsertIssue 是浅合并，其它字段（report/status/review/childId…）
 * 原样不动 —— 这正是它与 `set` 别的字段的区别。空 text 直接忽略，不写盘。
 * @returns {Promise<object|null>} 更新后的 issue；issue 不存在返回 null
 */
// ponytail: 读-改-写，同一 issue 并发 set progress 会丢更新（窗口=loadIssues 到 saveIssues）。
// 当前上报是单会话串行，够用；多执行器并发写同一单时换成进程内互斥队列或追加式 jsonl。
export async function appendProgress(repoRoot, id, text) {
  const body = String(text ?? '').trim();
  const issue = await getIssue(repoRoot, id);
  if (!issue) return null;
  if (!body) return issue;
  const prev = Array.isArray(issue.progress) ? issue.progress : [];
  const progress = normalizeProgress([...prev, { at: new Date().toISOString(), text: body }]);
  return upsertIssue(repoRoot, { id: String(issue.id), progress });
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
