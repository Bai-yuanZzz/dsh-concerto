/**
 * concerto / concerto-store —— Concerto落盘数据：issue 台账（含仓库级串行开关）。
 *
 * 只做「读写」，不含任何监听/派单/LLM 逻辑（那些在各自的模块里）。
 *
 * 落位（#163 一实体一文件）：
 *   <repo>/.Concerto/issues/_meta.json    —— { version, queue, prMode, seq, revision, tombstones }          
 *   <repo>/.Concerto/issues/<实体>.json   —— 一条 issue 对象本身
 *   老的 <repo>/.Concerto/issues.json     —— 只读回退（读路径不迁移）；首次写路径会把它
 *                                              整体迁进 issues/ 并改名 issues.json.migrated-<ts> 保留，永不删除。
 * 锁文件继续叫 .Concerto/issues.json.lock（不改名 —— 换名会丢掉在飞的锁语义）。
 *
 * #163 的动机：整表文件让 mutateLedger 每改一个字段都重写全表（生产 1.5MB），
 * 不同单的写抢同一个字节。一实体一文件后改哪条落哪条，整表覆盖在物理上不可能。
 *
 * 硬约束：本文件不要加 `export default`（cordis 的 unwrapExports 会取 exports.default）。
 */
import fs from 'node:fs';
import { readFile, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { basename, dirname, join, normalize } from 'node:path';
// 单向依赖：live 只是台账的物化视图，不反向 import 本文件（否则成环）。
import { writeLive } from './concerto-live.js';
// #157：跨进程互斥与原子替换只有一份实现，本文件不再自带 errno 猜测层。
import { withFileLock, writeFileAtomicAsync } from './fs-lock.js';
// #191：childId 是身份键，登记是它的唯一凭据 —— 唯一写入口要能查到登记（session-roles 只依赖 node 内建，不成环）。
import { markOf, opsAuditPath } from './session-roles.js';
import { reviewIdentityOf, writeScopeIdentityOf } from './concerto-review-identity.js';
// #400：冻结态清单只有一份（lib/concerto-state.js），别再在本文件抄字面量。
import { isFrozenStatus } from './concerto-state.js';
// #166：台账只落主工作树 —— 副本（git linked worktree）里写一份就是假台账。
import { assertLedgerAtRoot } from './concerto-ledger-root.js';
// #489：台账只有持租者能写（角色层 state.md 第二行的会话就是租约）。
import { assertLeaseHolder } from './concerto-roles.js';

/** 台账目录（相对仓库根）：统一收在 <repo>/.Concerto 下。 */
export const CONCERTO_DIR = '.Concerto';
/** 老整表文件名（#163 后只是迁移源/只读回退 + 锁名来源）。 */
export const ISSUES_FILE = 'issues.json';
/** #163：一实体一文件的目录名与 meta 文件名。 */
export const ISSUES_DIR = 'issues';
const ISSUES_META = '_meta.json';
/** 台账写锁（#152/#157）：与台账同目录，**锁目录**（`mkdirSync` 原子创建，`EEXIST` = 被占）。 */
export const LEDGER_LOCK_FILE = `${ISSUES_FILE}.lock`;

const ISSUES_SCHEMA = 1;

/** A2 写侧 redo 日志目录（相对仓库根；不进版本库、不进 issues/）。 */
export const APPLIED_DIR = '.Concerto/runtime/applied';
/** applied 记录的默认保留时长（GC 参数 —— 键是请求 id，TTL 无语义副作用）。 */
export const APPLIED_TTL_MS = 60 * 60 * 1000;
/** result 落盘上限（字节）：超限只存 digest，重放回执显式弱化。 */
const RESULT_INLINE_LIMIT = 8 * 1024;

/** issue.progress 保留的最近条数（追加式，超出丢最旧）。 */
export const MAX_PROGRESS = 20;

/** issue.writeScopeAudit 保留的最近条数（同 progress：追加式，超出丢最旧）。 */
export const MAX_WRITE_SCOPE_AUDIT = 20;

/**
 * issue 状态集合（工具层校验用，不是写入侧硬闸）：主链 READY → RUNNING → REVIEW → DONE / FAILED，
 * APPROVING 是合并闸放行前的中停；「为什么结束」由 `issue.closedReason` 记（merged / abandoned /
 * superseded / blocked / failed，见 lib/concerto-outcome.js）—— 状态答「到哪一步」，理由答「怎么结束的」。
 *
 * 现状：插件自己只写 READY / RUNNING / REVIEW / TRIAGING / PARKED / DONE / FAILED；PLANNING / AUDITING 无人写入
 * （#256 核对时为零），APPROVING 则由合并闸判人工级高危时写入（lib/concerto-gates-merge.js:635）。
 * 保留零写点的值是纯公告性的：`code_state` 只渲染有单的状态（lib/tools-basic.js:133），不影响视图。
 * 「无人写」是事实不是禁令 —— 要收敛就删写点，不要删词表（#261）。
 *
 * 写入侧仍**不拦未知状态**：手改台账、外部执行器写进来的值不该让整条流水线抛错。
 */
export const STATUSES = ['READY', 'RUNNING', 'PLANNING', 'AUDITING', 'APPROVING', 'REVIEW', 'TRIAGING', 'PARKED', 'DONE', 'FAILED'];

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

/**
 * #431：依赖边归一化 —— 去前导 `#`、去空白、去重。
 *
 * 依赖边只回答「我在等谁」，**不新增状态**：`blocked` 在本仓是 closedReason（`lib/concerto-outcome.js`）
 * 与 triage 档位（`lib/tools-concerto-set.js`）的词，造一个 `BLOCKED` 状态会打坏 GitHub 标签同步。
 * 「在等前置」这件事用现成的 `PARKED` 装，等的原因写在 `waitingOn` 里（见 `applyDependsWake`）。
 */
export function normalizeDependsOn(value) {
  const list = Array.isArray(value) ? value : [];
  return [...new Set(list.map((v) => String(v ?? '').trim().replace(/^#/, '')).filter(Boolean))];
}

/**
 * 根级/顶层文件：其中几个被别的闸强制随 `lib/` 同步（判据条数、能力清单），
 * `folders` 派生覆盖不到 —— 改 `lib/` 的单不改它们必被判据闸 FAIL（#135/#162/#163 三次复现）。
 * 只收「确有闸或惯例强制同步」的路径，别把 `*.md` / `**` 整个并进来（写域一放大，越界判定形同虚设）。
 * `CHANGELOG.md` 故意不在内：`changelog-fragment-only` 判据禁止直改它（只许写 `changelog.d/<单号>.md`）。
 */
export const ROOT_SYNCED_WITH_LIB = Object.freeze(['README.md', 'ARCHITECTURE.md', 'skills/**']);

/**
 * 一条 issue 声明的写域（派生口径只有这一份，`writeScopeGate` 与 `concerto-dispatch-decide`
 * 的 re-export 都走它 —— 两处各派生一遍就是「判据范围」两套口径）。
 *
 * 显式 `write_scope` 优先，否则由显式 `folders` 派生 `<folder>/**`；folders 含 `lib` 时并入
 * {@link ROOT_SYNCED_WITH_LIB}（#168：判据闸要求条数文档随 `lib/` 同步，派生写域却禁改那几个文件）。
 * 正文里抽出的路径、semanticRoute 猜的目录（foldersHint）都不进写域 —— 转录/猜测不是证据，#124。
 * 派生结果为空就留空，不编兜底写域。
 *
 * #396 三审：**显式空数组也是显式**。`write_scope: []` 不是「没给」，它是「这单没有写域」。
 * 以前它回落 `folders` 派生，于是同一个 `[]` 在两个读者眼里成了两个范围：写域闸按派生值判「没改」
 * （`from==to`，整条闸跳过），合并闸按 `[]` 跳过整条 `outside-write-scope` —— 子会话一次
 * `set write_scope=[]` 就能把判据关掉且不留痕。现在 `[]` 只表示「没有写域」，两个读者看同一个值。
 *
 * @param {object} issue
 * @param {string[]} folders 已归一化的 folders
 * @returns {string[]}
 */
export function deriveWriteScope(issue, folders) {
  const norm = (s) => String(s ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (Array.isArray(issue?.write_scope)) {
    return [...new Set(issue.write_scope.map(norm).filter(Boolean))];
  }
  const list = (Array.isArray(folders) ? folders : []).map(normalizeFolder).filter(Boolean);
  const derived = list.map((f) => `${f}/**`);
  // 大小写不敏感（与 scopeCovers 的全小写比对口径一致）：`Lib/` 也要并入，别让写域判定与派生判定用两套口径。
  if (list.some((f) => f.toLowerCase() === 'lib')) derived.push(...ROOT_SYNCED_WITH_LIB);
  return [...new Set(derived)];
}

/**
 * 合并闸判「越界」**真正消费**的那份写域（#396 三审）。
 *
 * 合并闸读的就是台账行的 `write_scope` 原值（`lib/concerto-gates-merge.js` 把它交给判据子进程），
 * 没有派生、没有回落。写域闸的 `from`/`to` 与回执摘要以前比的是 `deriveWriteScope` 的派生值 ——
 * 「改没改判据范围」与「合并闸会看到的范围变没变」于是成了两个不同的值（`[]` + `folders` 时
 * 派生值相等、合并闸却从有域变成无域）。这里只留一份口径：谁要判「合并闸会看到什么」，调它。
 *
 * @param {object} issue
 * @returns {string[]}
 */
export function consumedWriteScope(issue) {
  return Array.isArray(issue?.write_scope) ? issue.write_scope : [];
}

/**
 * 判据输入清单（#398）：**判据引擎会读、且只从台账行里读**的 issue 字段。
 *
 * 为什么要有这张表：判据输入曾经散成几份白名单 —— `write_scope` 只认主 Agent 改，而
 * `declaredDeletes`（「删了没声明」那条 FAIL 的开关，合并闸拿它放行写域外的删除）谁都能改。
 * 少写一个键就是一个洞，而且漏了没人报错。所以 `test/write-scope-identity.test.mjs` 里有一条
 * 反查用例：从 `lib/constraint-engine.js` 的入参构造处（`opts?.X`）把键抄回来，与本表对账，
 * 少一个键、多一个键都红。
 *
 * `folders` 占清单里的一格，但**不单独占一个入参键**：合并闸只读 `write_scope` 原值，
 * {@link consumedWriteScope} 不拿 `folders` 兜底（#396 三审定的），`judgeInputsOf` 里那支只是
 * 与 `write_scope` 同源再取一次。它留在表里是为了「改 `folders` 也算改判据输入」——
 * 老单的写域由它派生，改它等于改判据范围。
 */
export const JUDGE_INPUT_FIELDS = Object.freeze(['write_scope', 'folders', 'declaredDeletes']);

/**
 * 台账行 → 判据引擎入参（#398 唯一构造处）：合并闸与 `code_constraints check` 都从这儿取，
 * 免得「一处按 `write_scope` 判、另一处还在用派生值」再分叉一次。
 *
 * @param {object} issue
 * @returns {{scope: string[], declaredDeletes?: string[]}}
 */
export function judgeInputsOf(issue) {
  const inputs = {};
  for (const field of JUDGE_INPUT_FIELDS) {
    // scope 只取 `write_scope` 原值（不拿 folders 兜底，见 consumedWriteScope）：两个字段同源，取一次就够。
    if (field === 'write_scope' || field === 'folders') inputs.scope = consumedWriteScope(issue);
    else inputs[field] = issue?.[field];
  }
  return inputs;
}

function issuesPath(repoRoot) { return join(repoRoot, CONCERTO_DIR, ISSUES_FILE); }
function issuesDirPath(repoRoot) { return join(repoRoot, CONCERTO_DIR, ISSUES_DIR); }
function metaPath(repoRoot) { return join(issuesDirPath(repoRoot), ISSUES_META); }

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

/**
 * 台账落盘原语（#149 / #203）：`writeFileAtomicAsync`（tmp → rename → **读回校验** + 共享冲突重试，
 * 全仓唯一一份，见 `lib/fs-lock.js`）→ 超预算仍在冲突才兜底 recovery 文件。
 *
 * #203：并发读台账的句柄会让裸 rename 报 EPERM。原来这里只退避 100ms 重试一次，
 * 现在交给原语的预算内重试（让出事件循环，句柄关掉就能换），预算内解不开才走 recovery。
 *
 * #352：**「被占用」和「写不进去」是两个出口**。原语预算耗尽仍是共享冲突 → `WRITE_BUSY`
 * （`retryable: true`），这里原样上抛：不落 recovery、不翻成 `LEDGER_WRITE_FAILED`。
 * recovery 是坏文件留档的姊妹件（给「写不进去」留证据），不是瞬时冲突的垃圾桶 ——
 * 把可重试的占用记成坏写，会让合并/结算侧去人肉捡一个其实重试就成的文件。
 * 只有非共享冲突（`ENOSPC`/`ENOENT`/读回校验不过/ACL 持久拒绝）才落 recovery。
 *
 * 返回 `{ ok:true }` 或 `{ ok:false, recoveryPath, reason }`。调用方绝不许把失败当成功。
 * recovery 是坏文件留档（`*.bad-<ts>`）的姊妹件：一个是「读到坏的」，一个是「写不进新的」，
 * 两边都把原文留在同目录给人捡。
 */
async function writeAtomic(file, text) {
  let reason = '';
  try {
    await writeFileAtomicAsync(file, text);
    return { ok: true };
  } catch (error) {
    // #352：可重试的共享冲突不落 recovery，原样抛给调用方（mutateLedger 不翻译、不包装）。
    if (error?.code === 'WRITE_BUSY') throw error;
    reason = `${error?.code ?? 'ERROR'}: ${error?.message ?? error}`;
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
    // 坏文件不静默抹掉：先改名留档（*.bad-<ts>），再返回 fallback，下次 save 覆盖前留证据。
    try { await rename(file, `${file}.bad-${Date.now()}`); } catch { /* 读侧失败留档不了就算了 */ }
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// 实体文件名（#163）
// ---------------------------------------------------------------------------

/** Windows 保留设备名（大小写不敏感；`con.json` 的主名也算）。 */
const RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

/**
 * 实体文件主名（不含 .json）：纯函数、确定性。
 * `[^A-Za-z0-9._-]` → `_`；Windows 保留名（或净化后为空）→ 前缀 `_`。
 */
function baseEntityName(id) {
  const name = String(id ?? '').replace(/[^A-Za-z0-9._-]/g, '_');
  if (!name || RESERVED_NAMES.has(name.split('.')[0].toUpperCase())) return `_${name}`;
  return name;
}

const sha8 = (id) => createHash('sha256').update(String(id)).digest('hex').slice(0, 8);

/**
 * **实体文件名解析的唯一入口**（迁移与运行时共用，别复制第二份）。
 *
 * 纯函数：给定 id 与「同一批里的其它 id」，净化后撞名（`a/b` 与 `a_b` 同归 `a_b`）时
 * 全部追加 `~<sha256(id) 前 8 位>` —— 两个 id 落进同一个文件就是后者覆盖前者 = 静默丢单。
 * 撞名兜底必须长在所有解析入口上：只在迁移里做，运行时的第二个撞名 id 会写到别人的文件里。
 */
function resolveEntityName(id, siblings) {
  const idStr = String(id);
  const base = baseEntityName(idStr);
  const clashing = Array.from(siblings ?? [], (other) => String(other))
    .some((other) => other !== idStr && baseEntityName(other) === base);
  return clashing ? `${base}~${sha8(idStr)}` : base;
}

/** 一批 id → 实体文件名（迁移用；运行时用 resolveEntityName 单点解析）。 */
function entityNamesForIds(ids) {
  const list = ids.map((id) => String(id));
  const names = new Map();
  for (const id of list) names.set(id, resolveEntityName(id, list));
  return names;
}

/** 安静版单文件读：任何失败都返回 undefined，不改名不留档（探测用）。 */
async function readJsonQuiet(file) {
  try {
    return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
}

/**
 * 某个 id 现在落在哪个实体文件：候选 `base.json` → `base~hash8.json`，
 * 前者被**另一个 id** 占用时（读 body.id 判定）落到后者；都没命中再全目录兜底扫一遍；
 * 全都没有（新 id）→ 走 `resolveEntityName`（与迁移同一个纯函数）算名字，
 * 同 base 已被别的 id 占着就带 `~hash8` 后缀 —— 不许退回 base 去覆盖别人的文件。
 */
async function entityFileFor(repoRoot, id) {
  const idStr = String(id);
  const dir = issuesDirPath(repoRoot);
  const base = baseEntityName(idStr);
  const candidates = [`${base}.json`, `${base}~${sha8(idStr)}.json`];
  const owners = new Map(); // 文件名 → body.id，顺带收集「同目录里还有哪些 id」
  for (const name of candidates) {
    const row = await readJsonQuiet(join(dir, name));
    if (!row) continue;
    const owner = String(row.id ?? '');
    owners.set(name, owner);
    if (owner === idStr) return join(dir, name);
  }
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json') || name === ISSUES_META) continue;
      if (owners.has(name)) continue;
      const row = await readJsonQuiet(join(dir, name));
      if (!row) continue;
      const owner = String(row.id ?? '');
      owners.set(name, owner);
      if (owner === idStr) return join(dir, name);
    }
  } catch { /* 目录读不了就按解析器落 */ }
  // 新 id：与迁移共用解析器（撞名兜底长在解析入口，不在这里另写一份判断）。
  const siblings = [...owners.values(), idStr];
  return join(dir, `${resolveEntityName(idStr, siblings)}.json`);
}

/** 读某 id 的实体文件并返回**规范化**文本（JSON.stringify 一层）；缺失/坏文件返回 ''。 */
async function readEntityCanonical(repoRoot, id) {
  const row = await readJsonQuiet(await entityFileFor(repoRoot, id));
  return row === undefined ? '' : JSON.stringify(row);
}

// ---------------------------------------------------------------------------
// 读：loadIssues
// ---------------------------------------------------------------------------

/** id 自然序（数字段按数值比）：`#2` 排在 `#10` 前。 */
function naturalCompare(a, b) {
  const chunk = (s) => String(s ?? '').split(/(\d+)/).map((p) => (/^\d+$/.test(p) ? { n: Number(p) } : { t: p }));
  const A = chunk(a);
  const B = chunk(b);
  for (let i = 0; i < Math.max(A.length, B.length); i += 1) {
    const x = A[i];
    const y = B[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x.n !== undefined && y.n !== undefined) { if (x.n !== y.n) return x.n - y.n; }
    else if (x.n !== undefined) return -1;
    else if (y.n !== undefined) return 1;
    else if (x.t !== y.t) return x.t < y.t ? -1 : 1;
  }
  return 0;
}

/** wrapper/meta 的公共归一化（裸数组也在这层容忍）。 */
function normalizeRaw(raw) {
  if (Array.isArray(raw)) return { version: ISSUES_SCHEMA, queue: false, prMode: false, seq: 0, revision: 0, tombstones: [], issues: raw };
  const parsedSeq = Number(raw.seq);
  const parsedRev = Number(raw.revision);
  return {
    version: raw.version ?? ISSUES_SCHEMA,
    queue: raw.queue === true,
    prMode: raw.prMode === true,
    seq: Number.isSafeInteger(parsedSeq) && parsedSeq >= 0 ? parsedSeq : 0,
    // #152：老台账没有 revision，按 0 起算；下次 mutateLedger 写盘时补成 1。
    revision: Number.isSafeInteger(parsedRev) && parsedRev >= 0 ? parsedRev : 0,
    tombstones: Array.isArray(raw.tombstones) ? raw.tombstones : [],
    issues: Array.isArray(raw.issues) ? raw.issues : [],
  };
}

/** 每个实体文件的基本事实（mtime+size），drift 定向复核的基线；只 stat 不读正文。 */
function collectFileFacts(dir) {
  const facts = new Map();
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return facts;
  }
  for (const name of names) {
    if (!name.endsWith('.json') || name === ISSUES_META) continue;
    try {
      const stat = fs.statSync(join(dir, name));
      facts.set(name, { id: '', mtimeMs: stat.mtimeMs, size: stat.size });
    } catch { /* 刚被人删了就不进基线 */ }
  }
  return facts;
}

/**
 * 读全部 issue 记录（#163：一实体一文件布局）。
 *
 * 行序按 `createdAt` 升序、相同按 id 自然序 —— 这是唯一可见行为变更
 * （老整表是文件插入顺序；一实体一文件没有「插入顺序」可言）。
 *
 * 优先级：`issues/` 存在 → 目录布局；否则 `issues.json` 存在 → **只读回退**（不迁移不建目录不写盘）；
 * 都没有 → 空表。坏实体文件改名 `.bad-<ts>` 留档 + console.warn（不许静默跳过），其它条目照常。
 *
 * 返回 { version, queue, prMode, seq, revision, tombstones, issues }；另挂一个不可枚举的
 * `fileFacts`（文件名 → {id, mtimeMs, size}），仅供 mutateLedger 的 drift 定向复核当基线。
 */
export async function loadIssues(repoRoot) {
  const dir = issuesDirPath(repoRoot);
  if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
    const meta = normalizeRaw((await readJson(join(dir, ISSUES_META), undefined)) ?? {});
    const issues = [];
    // #414 三审：降级要能被调用方看见。坏行被改名留档之后就从 issues 数组里"消失"了，
    // 只看数组分不出「这单不存在」与「这单的行读不出来」—— 后者会让派单把已经推送的成果
    // 演成一张全新单（空分支 + 审校审空 diff）。记下每次降级，由判据方自行决定 fail-closed。
    const readErrors = [];
    const facts = collectFileFacts(dir);
    for (const [name, fact] of facts) {
      const file = join(dir, name);
      let row;
      try {
        row = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
      } catch {
        // 坏实体文件：改名留档 + warn，其它条目照常。绝不静默跳过。
        readErrors.push({ file, reason: '解析失败（已改名 .bad-<ts> 留档）' });
        try { await rename(file, `${file}.bad-${Date.now()}`); } catch { /* 留档不了也照常继续 */ }
        console.warn(`[concerto-store] 台账实体文件解析失败，已留档：${file}`);
        continue;
      }
      if (!row || typeof row !== 'object' || !String(row.id ?? '').trim()) {
        readErrors.push({ file, reason: '缺少 id' });
        console.warn(`[concerto-store] 台账实体文件缺少 id，已跳过：${file}`);
        continue;
      }
      fact.id = String(row.id);
      issues.push(row);
    }
    // 坏行被改名留档（`.json.bad-<ts>`）之后就不在扫描口径里了（只认 `.json`）—— 「这一行读不出来」
    // 这件事必须留下**跨次可判**的痕迹，否则下一次读盘会把它当「这单不存在」，判据又退回 fail-open（#414 三审）。
    try {
      for (const name of fs.readdirSync(dir)) {
        if (/\.json\.bad-\d+$/.test(name)) {
          readErrors.push({ file: join(dir, name), reason: '坏行留档（.bad）：这一行读不出来' });
        }
      }
    } catch { /* 目录读不了：上面 collectFileFacts 已经是空表，这里不再叠加 */ }
    issues.sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || naturalCompare(a.id, b.id));
    const data = { ...meta, issues };
    Object.defineProperty(data, 'fileFacts', { value: facts, enumerable: false });
    Object.defineProperty(data, 'readErrors', { value: readErrors, enumerable: false });
    return data;
  }
  const legacyFile = issuesPath(repoRoot);
  const hadLegacy = fs.existsSync(legacyFile);
  const raw = await readJson(legacyFile, undefined);
  if (raw === undefined) {
    const empty = { version: ISSUES_SCHEMA, queue: false, prMode: false, seq: 0, revision: 0, tombstones: [], issues: [] };
    // 文件在、却读不出内容 = 坏台账（readJson 已改名留档）；别把它当成「空台账」（同 #414 三审）。
    if (hadLegacy) {
      Object.defineProperty(empty, 'readErrors', {
        value: [{ file: legacyFile, reason: '读不出/解析失败（已改名 .bad-<ts> 留档）' }],
        enumerable: false,
      });
    }
    return empty;
  }
  return normalizeRaw(raw); // 老布局只读回退：容忍裸数组 / {issues:[]}，不迁移、不建目录、不写盘。
}

/**
 * #163 布局迁移：**只在写路径、锁内**（mutateLedger 的 ensureLayout）。
 *
 * 无 `issues/` 且有 `issues.json` → 写 `.Concerto/issues.migrating-<ts>/`（残留下次直接删掉重建）
 * → rename 成 `issues/` → 老 `issues.json` 改名 `issues.json.migrated-<ts>` 保留，永不删除。
 * `issues/` 与 `issues.json` 并存 → 以 `issues/` 为准 + console.warn 一次（老文件是死数据）。
 */
let warnedLegacyCoexist = false;
async function ensureLayout(repoRoot) {
  const dir = issuesDirPath(repoRoot);
  const legacy = issuesPath(repoRoot);
  if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
    if (fs.existsSync(legacy) && !warnedLegacyCoexist) {
      warnedLegacyCoexist = true;
      console.warn(`[concerto-store] issues/ 与老 issues.json 并存，以 issues/ 为准；老文件不会删除：${legacy}`);
    }
    return;
  }
  const raw = await readJson(legacy, undefined);
  if (raw === undefined) return; // 全新仓库：首次写直接建目录。
  const concerto = join(repoRoot, CONCERTO_DIR);
  try {
    // 清掉上次迁移崩在半路的残留（staging 目录从来没被人引用过，删了重建是安全的）。
    for (const name of fs.readdirSync(concerto)) {
      if (name.startsWith('issues.migrating-')) fs.rmSync(join(concerto, name), { recursive: true, force: true });
    }
    const data = normalizeRaw(raw);
    const staging = join(concerto, `issues.migrating-${Date.now()}`);
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(join(staging, ISSUES_META), JSON.stringify({
      version: ISSUES_SCHEMA, queue: data.queue, prMode: data.prMode === true, seq: data.seq, revision: data.revision, tombstones: data.tombstones,
    }, null, 2), 'utf8');
    const names = entityNamesForIds(data.issues.map((row) => String(row?.id ?? '')));
    for (const row of data.issues) {
      fs.writeFileSync(join(staging, `${names.get(String(row?.id ?? ''))}.json`), JSON.stringify(row, null, 2), 'utf8');
    }
    fs.renameSync(staging, dir);
    fs.renameSync(legacy, `${legacy}.migrated-${Date.now()}`);
  } catch (error) {
    throw ledgerWriteError(`台账布局迁移失败（${error?.code ?? 'ERROR'}: ${error?.message ?? error}）`);
  }
}

/** 读仓库级串行开关（一次只跑一单，对应 GitHub 的 Require branches to be up to date）。 */
export async function loadQueue(repoRoot) {
  return (await loadIssues(repoRoot)).queue === true;
}

/**
 * 写仓库级串行开关。 */
export async function saveQueue(repoRoot, queue) {
  return mutateLedger(repoRoot, (data) => {
    data.queue = queue === true;
    return data.queue;
  });
}

/** 读仓库级 PR 模式开关（默认关：本地 code_merge 直接合）。 */
export async function loadPrMode(repoRoot) {
  return (await loadIssues(repoRoot)).prMode === true;
}

/** 写仓库级 PR 模式开关。 */
export async function savePrMode(repoRoot, prMode) {
  return mutateLedger(repoRoot, (data) => {
    data.prMode = prMode === true;
    return data.prMode;
  });
}

/**
 * 「已落地」的唯一谓词（#146/#152）：status DONE **或** mergeCommit 在册。
 *
 * 这是**语义判定**（这单的改动进主干了吗）的唯一出处：`concerto-gates-merge.js` 的
 * recordGate/rereadMerged、「其实已合并」提示都读它。
 * 「这单还能不能被改」是另一件事，读下面的 `isClosed`（#258）—— 两者曾经是同一个函数，
 * #256 把 cancel 改成 `DONE + closedReason='abandoned'` 之后，中止单就一并丢了写入保护。
 *
 * #257：`DONE + closedReason='abandoned'`（#256 把 cancel 改成这么关单）**不是**落地 ——
 * 没有合并提交可追溯，合并闸拿它当「已合」会拒掉一张其实还没合的单。只排除 abandoned 这一种：
 * 存量 `DONE_UNEXPLAINED`（无理由无 sha）照旧算落地，否则会把上百张历史单翻成「未落地」。
 */
export function isLanded(issue) {
  const status = String(issue?.status ?? '').trim().toUpperCase();
  const abandoned = String(issue?.closedReason ?? '').trim() === 'abandoned';
  return (status === 'DONE' && !abandoned) || !!String(issue?.mergeCommit ?? '').trim();
}

/**
 * 「这单已经结束」的唯一谓词（#258）：status DONE **或** FAILED，或 mergeCommit 已登记。
 *
 * 只用于**写入保护**：`applyIssuePatch` 的状态守卫、结算的 keep / 关单理由改写。
 * 与 `isLanded` 分开是因为两者问的不是一件事：
 *   · 进没进主干：`DONE + abandoned` 没进 → isLanded 假、isClosed 真；
 *   · 还能不能改：中止（abandoned）与跑挂（FAILED）都是结束，迟到结算与迟到派单不许再把状态翻回去。
 * mergeCommit 在册（status 还是 REVIEW 的合并窗口）也算结束：landMerge 写完 sha 到写 DONE 之间
 * 迟到的结算不许插进来改状态（#94/#152）。
 */
export function isClosed(issue) {
  const status = String(issue?.status ?? '').trim().toUpperCase();
  return status === 'DONE' || status === 'FAILED' || !!String(issue?.mergeCommit ?? '').trim();
}

/**
 * FAILED = 「跑挂了、可以重做」，不是「做完了」。重做入口（派单落账 / `markRunning` /
 * `set childId`）据此给 `upsertIssue` 传 `{ reopen: true }`；DONE 不走这条 —— 那是关单，
 * 要人显式重开（#257 中止单 / #258 FAILED）。
 */
export function isRedoable(issue) {
  return String(issue?.status ?? '').trim().toUpperCase() === 'FAILED';
}

/** #191：入口闸的两条例外，按 `opts.origin` 查表。`trail` 是台账留痕字段名，不是放行开关。 */
const MARK_EXEMPTIONS = {
  remote: { trail: 'childIdUnverified', reason: 'remote-replay', predecessorOnly: false },
  rollback: { trail: 'childIdRestored', reason: 'rollback', predecessorOnly: true },
};

/**
 * #191：`childId` 是身份键 —— 台账唯一写入口只收「解析得出登记」的值。
 *
 * 事故现场（#182）：`set`/`rebind` 把会话**名字**（`res182`、`w182fix`）当 childId 落进台账，
 * 同一条会话在台账里长成三个键；墓碑按 childId 记，于是给还活着的会话立了墓碑，
 * 而 rebind 写进去的新登记又让写闸（`!hit?.mark && isTombstoned(sid)`）提前短路 ——
 * 名字把「墓碑优先」这条规则整条绕开了。根因不在写闸，在这个写入口：任何字符串都能成为 childId。
 *
 * 判定顺序（顺序本身是判据）：归一 → 比较 → 才落盘。
 *   1. 归一：`childId` 一律去首尾空白落盘 —— 空白差异不许造出第二个键；
 *   2. 空串 = 撤登记，放行（清空不是新身份）；
 *   3. 与台账现有的 childId 相同 = 同一身份重写，放行（历史数据不追溯，只拦**新**身份）；
 *   4. 其余必须能查到登记（`markOf`；被墓碑掉的键查不到 —— 退休的会话 id 不许复活）。
 *   5. 查到的登记若带归属（`mark.issue`）且不是本单 → `CHILD_ID_FOREIGN`（#197：登记不是归属）。
 * 查不到就抛 `CHILD_ID_UNRESOLVED`：出口只有一个 —— 先建登记（派单会建；`bindExisting` 先登记再写）。
 *
 * 例外只有两条，都钉在**来源**（`opts.origin`）上，不是开关（不给 issue 字段、不给环境变量），
 * 各自写一个留痕字段 —— 留痕是事后对账用的记录，不是放行开关：
 *   · `'remote'`：远端台账重放（`lib/remote-store.js` 的 `bindRemoteIssue` / `importRemoteIssues`）——
 *     别的机器上的 childId 本机可能没有那条登记，跳过解析并写 `childIdUnverified`。
 *   · `'rollback'`：领取失败按快照整体退回（`lib/concerto-writer.js`）—— 写回的是**方才台账里那个值**、
 *     不是新身份，所以除了来源还要求**值**是那个前任（`predecessorOnly`：必须等于 `prev.rebind.from`）。
 *     只钉来源 = 谁都能自称回滚；只钉值 = 读到台账就能退回任意前任。两个条件同时成立才放行，
 *     写 `childIdRestored` 留痕。老写者的登记可能早被清理清掉（清理只认「过期 + 结算墓碑」，
 *     见 `session-roles.js` 的 `sweepSettledMarks`）、或 #191 之前就没登记过
 *     （#191 审校 FAIL）：不放行的话整笔回滚不落盘，台账停在「没建出来的新 childId + RUNNING」，
 *     比留着旧值更糟。
 *
 * @param {object|null} prev 台账里现有的那条（没有就是新建行）
 * @param {object} body 即将落盘的字段（本函数会就地归一 `childId` / `rebind.to`）
 * @param {object} opts `{ origin }`
 * @returns {boolean} 是否因为上述例外而跳过了查登记
 */
export function assertChildIdResolvable(prev, body, opts = {}) {
  const origin = String(opts?.origin ?? '').trim();
  const exemption = MARK_EXEMPTIONS[origin] ?? null;
  const predecessor = String(prev?.rebind?.from ?? '').trim();
  const selfId = String(body?.id ?? prev?.id ?? '').trim();
  let skipped = false;
  const keys = [];
  if (body?.childId !== undefined && body?.childId !== null) keys.push(['childId']);
  if (body?.rebind && typeof body.rebind === 'object' && body.rebind.to !== undefined) keys.push(['rebind', 'to']);
  for (const path of keys) {
    const holder = path.length === 1 ? body : body[path[0]];
    const raw = holder[path[path.length - 1]];
    const key = String(raw ?? '').trim();
    holder[path[path.length - 1]] = key;
    if (!key) continue;
    if (path.length === 1 && String(prev?.childId ?? '').trim() === key) continue;
    const mark = markOf(key);
    if (mark) {
      // #197：解析得出登记**还不够** —— 以前只验「键能查到一条登记」，不验归属：别的单已登记的
      // 会话 id 可以被写进当前单。工具入口（`set` 的 markNameTaken、`bindExisting`）本来就拦，
      // 只有模块内直接调 upsertIssue 的路径走不到。归属为空的历史登记照旧放行 —— 顺手把无名登记
      // 判死会打掉一批老台账（#191 之前的登记没有 issue 字段）。
      const owner = String(mark.issue ?? '').trim();
      if (owner && owner !== selfId) {
        const foreign = new Error(`issue #${selfId || '?'} 的 childId 没写入：${key} 是 issue #${owner} `
          + '已登记的会话（CHILD_ID_FOREIGN）。会话键按单归属 —— 用这张单自己的会话 id，'
          + '或先让派单给这张单起会话。');
        foreign.code = 'CHILD_ID_FOREIGN';
        foreign.childId = key;
        foreign.owner = owner;
        throw foreign;
      }
      // 记名不是验证（#191 lead 拍板 ②）：`set adopt=true` 采纳的外部会话只有名字，插件没起它。
      // 这一笔是台账留痕（childIdProvenance），不是放行开关 —— 放行仍只靠「有登记」。
      if (mark.provenance === 'typed') {
        body.childIdProvenance = { kind: 'typed', at: new Date().toISOString(), childId: key };
      }
      continue;
    }
    // #191 审校 FAIL：回滚走的是同一道闸，但退回的是旧值 —— 来源与值两个条件都要满足才放行。
    if (exemption && (!exemption.predecessorOnly || (path.length === 1 && key === predecessor))) {
      skipped = true;
      body[exemption.trail] = { at: new Date().toISOString(), reason: exemption.reason, childId: key };
      continue;
    }
    const error = new Error(`issue #${String(body?.id ?? prev?.id ?? '').trim()} 的 childId 没写入：`
      + `${key} 解析不出会话登记（CHILD_ID_UNRESOLVED）。名字不是身份 —— 先建登记（派单会说清用哪个会话 id），`
      + '别把会话名当 childId 写进台账。');
    error.code = 'CHILD_ID_UNRESOLVED';
    error.childId = key;
    throw error;
  }
  return skipped;
}

/**
 * 每条实体落盘必带的字段与默认值（#166 并入的判据）：
 * 缺一个就是一条「读侧靠猜」的行 —— 生产里真出现过 `.Concerto/issues/188.json`
 * 只有 id/title/body/folders/write_scope/createdAt/updatedAt/progress、**没有 status**
 * （读侧默认成 READY 才没炸）。默认值在写入侧一次补齐，读侧不必再兜。
 *
 * #240：默认值写成**工厂**，每次取新实例。原来是一个模块级 `Object.freeze({…tags:[],…})`，
 * 只冻结外层 —— 内层数组全行共用，谁写 `row.progress.push(...)` 就串到所有缺省行。
 * 不改成 `Object.freeze` 套数组：冻结只让越界写抛错，工厂才让 bug 写不出来。
 */
const rowDefaults = () => ({ status: 'READY', tags: [], folders: [], progress: [] });

/** 读数归一到正整数缺省 1（与 remote-sync/forge-watch 的 attemptOf 同口径）。 */
function positiveAttempt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 1;
}

/**
 * 远端动作的观察身份 vs 锁内最新记录（#317 审校）：返回首个失配字段，空串表示匹配。
 * 仅校验调用方实际给出的字段（旧 action 不带 expected 时直接放行，兼容既有写回）。
 */
function staleExpectedField(prev, expected) {
  if (!prev || !expected || typeof expected !== 'object') return '';
  if (expected.attempt !== undefined && positiveAttempt(prev.attempt) !== Number(expected.attempt)) return 'attempt';
  if (expected.prAttempt !== undefined && positiveAttempt(prev.prAttempt) !== Number(expected.prAttempt)) return 'prAttempt';
  if (expected.prNumber !== undefined && String(prev.prNumber ?? '') !== String(expected.prNumber)) return 'prNumber';
  if (expected.prUrl !== undefined && String(prev.prUrl ?? '') !== String(expected.prUrl)) return 'prUrl';
  return '';
}

/**
 * 写域闸（#396，二审高危的修法）：`write_scope` 是越界判据的**判据范围**，它只能由主管改。
 *
 * 为什么在这里而不是在 `code_op` 的某一扇门上：判据输入的写入口曾经有三处（`set` / `submit` /
 * `dispatch` 的 prepare 与 recordLedger）。上一轮只给 `set` 加闸，同一攻击链换 `submit` 原样活着
 * （实测：子会话 `submit write_scope=['lib/**','lib/evil.js']` 备单成功、台账真写进去、无留痕）。
 * 所以闸下沉到**唯一落盘入口** —— 谁将来再加一条写入路径，都自动过这道闸。
 *
 * 「改没改」按**盘上字段值**判（`write_scope` / `folders` 各自比），留痕里的 `from`/`to`
 * 记**合并闸判越界真正消费的那份** `write_scope`（{@link consumedWriteScope}，两张纸要对得上）。
 * 别再拿派生值比：`write_scope: []` + `folders` 时派生值与合并闸看到的值相反，
 * `set write_scope=[]` 因此曾能一次调用关掉整条判据、还被记成「没改」。
 * 闸按 {@link JUDGE_INPUT_FIELDS} 逐字段判「改没改」—— 判据引擎会读的字段一个都不能漏
 * （#398：`declaredDeletes` 曾经不在这条闸里，子会话一笔就能给「删了没声明」开闸）。
 *
 * 唯一的例外是「本来没有判据范围 → 写上了一份」，且这一笔**只**动了 `write_scope`
 * （`from` 空、`to` 非空）：空写域时 `outside-write-scope` 整条跳过，填上只会**收紧**，
 * 拿不到原本没有的权限 —— 那是正常备单，不是自证合规（备单/落账本来就把 folders 变成写域，
 * 见 `prepareIssue` / `recordLedger`）。同一笔顺手加 `declaredDeletes` 就不算收紧。
 * 收紧放行不需要身份，留痕记 `system:tighten`（以前记 `by:'unknown'`，读起来像「判不出的来路」）。
 * 同值改写不记（`code_op set` 常态重写整批字段，记一遍就是纯噪声）；
 * 只有显式给了 `scopeReason` 才允许「不改值、只补一条留痕」（存量单补记用的就是这条路）——
 * 但留痕本身也是判据输入（审计摘要读它，见 `tools-concerto-bind` / `tools-merge`），
 * 所以补记同样只认主 Agent：子会话塞一句 reason 就能往证据里写一条 `role:'unknown'` 的假改动。
 *
 * 「首次赋值」与「改口径」是两件事，这条分界是本闸的全部要害：
 * 盘上三个判据输入归一后全空/缺席 → 这一笔只是首次把它写上，改之前**没有判据范围可改**，
 * 所以任何调用方都能写（intake / prepare / dispatch / 非根会话的程序化派单都从这儿落账）。
 * 要求主管会把正常派单整条拦死：`prepareIssue` 落的行本来就 `folders: []`、无 `write_scope`，
 * `dispatchIssue` 落账时才带上 `folders`+`write_scope`，于是「首次登记」被当成「扩域」拒掉
 * （#398 CI：`#244-5 … WRITE_SCOPE_IDENTITY_UNKNOWN`、`dispatch role=reviewer` 连带红）。
 * 首次赋值里**判得出来路且不是主管**的那一笔记 `kind:'initial'`（谁第一次把范围写上，日后要查得到）；
 * 主管自己的首次登记、以及判不出身份的老入口（CLI / HTTP / 测试桩）不记 —— 前者本来就是留痕方，
 * 后者没有名字可留，而且每张干净新单都带一条 trail 会让合并闸（`lib/tools-merge.js`）把
 * 「判据输入在合并前被改过 N 次」念给所有人听。消费者一律按 `kind === 'initial'` 过滤掉这类痕。
 *
 * @param {object|null} prev 盘上现值（null = 新行，首次声明判据输入）
 * @param {object} body 本次要写的字段
 * @param {{agent?: object, scopeReason?: string}} opts
 * @param {string} now ISO 时间
 * @returns {null | {refusal?: {code: string, reason?: string, field?: string}, audit?: object[]}}
 */
function writeScopeGate(prev, body, opts, now) {
  const normList = (list) => JSON.stringify((Array.isArray(list) ? list : []).map((s) => String(s ?? '').trim()).filter(Boolean));
  const valueOf = (src, field) => (field === 'write_scope' ? consumedWriteScope(src ?? {}) : src?.[field]);
  const merged = { ...(prev ?? {}), ...body };
  // 判据：**这份清单里任一字段**变了（写域按合并闸真正消费的那份原值比，见 consumedWriteScope）。
  // 只写「与原值等价」的显式 write_scope（派单落账每轮都会这么写一遍）不算改。
  const changed = JUDGE_INPUT_FIELDS
    .filter((field) => body[field] !== undefined
      && normList(valueOf(prev, field)) !== normList(valueOf(merged, field)));
  const from = consumedWriteScope(prev ?? {});
  const to = consumedWriteScope(merged);
  // 收紧只认「本来没有判据范围 → 填上写域」这一笔，且这一笔不许顺手动别的判据输入。
  const tightening = normList(from) === '[]' && normList(to) !== '[]';
  const onlyScope = changed.length === 1 && changed[0] === 'write_scope';
  const reason = String(opts?.scopeReason ?? '').trim();
  if (!changed.length && !reason) return null;
  // 身份只认插件自己知道的事实（会话标记 + 宿主会话头），不认调用方传参。
  const who = writeScopeIdentityOf(opts?.agent);
  const trail = Array.isArray(prev?.writeScopeAudit) ? prev.writeScopeAudit : [];
  const entry = {
    // `fields` 说清这一笔记了哪些判据输入；`from`/`to` 仍记合并闸消费的那份 write_scope。
    fields: changed.length ? changed : ['write_scope'],
    at: now, from, to,
    ...(changed.includes('declaredDeletes')
      ? {
        declaredDeletes: {
          from: Array.isArray(prev?.declaredDeletes) ? prev.declaredDeletes : [],
          to: Array.isArray(body.declaredDeletes) ? body.declaredDeletes : [],
        },
      }
      : {}),
    ...(reason ? { reason } : {}),
  };
  // 首次赋值：三个判据输入归一后全空/缺席 —— 改之前没有判据范围，谁写都行（见上方注释）。
  const initial = JUDGE_INPUT_FIELDS.every((field) => normList(valueOf(prev ?? {}, field)) === '[]');
  if (initial) {
    // 主管自己的首次登记不留痕（它本来就是留痕方）；判不出身份的老入口也没有名字可留。
    if (who.ok || who.role === 'unknown') return null;
    return { audit: [...trail, { kind: 'initial', ...entry, by: who.id, role: who.role }].slice(-MAX_WRITE_SCOPE_AUDIT) };
  }
  // 补记（不改值、只写 reason）也要主 Agent 身份：它不是改判据范围，但它**改证据**。
  const needsMain = changed.length ? !(tightening && onlyScope) : true;
  if (needsMain && !who.ok) {
    return { refusal: { ...who, field: changed[0] ?? 'write_scope' } };
  }
  return {
    audit: [...trail, {
      ...entry,
      // 能走到这里的无身份之笔只有一种：已有行的「空 → 非空」收紧（`system:tighten`）。
      by: who.ok ? who.id : 'system:tighten',
      role: who.ok ? who.role : 'system',
    }].slice(-MAX_WRITE_SCOPE_AUDIT),
  };
}

/**
 * #431：依赖边成环检测（含自引用）。返回环上的 id 序列（首尾同一个），无环返回 null。
 *
 * 放在 `applyIssuePatch` 锁内而不是 submit/set：`upsertIssue` / 远端重放 / 收件 / 回滚全从这一处落盘，
 * 在入口各拦一遍总会漏一条（#182/#191 的老教训）。成环的边永远等不到唤醒 —— 写进去就是把单钉死在 PARKED。
 */
function findDependsCycle(issues, id, dependsOn) {
  const graph = new Map();
  for (const row of Array.isArray(issues) ? issues : []) {
    const key = String(row?.id ?? '').trim();
    if (key) graph.set(key, normalizeDependsOn(row?.dependsOn));
  }
  graph.set(id, normalizeDependsOn(dependsOn));
  const onPath = [];
  const settled = new Set();
  const visit = (node) => {
    const at = onPath.indexOf(node);
    if (at !== -1) return [...onPath.slice(at), node];
    if (settled.has(node)) return null;
    onPath.push(node);
    for (const next of graph.get(node) ?? []) {
      const hit = visit(next);
      if (hit) return hit;
    }
    onPath.pop();
    settled.add(node);
    return null;
  };
  return visit(id);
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
    // #431：依赖边在写口归一（去 #/去空/去重），台账里只存一种形状 —— 五个来源各归一一次必然分叉。
    ...(patch?.dependsOn !== undefined ? { dependsOn: normalizeDependsOn(patch.dependsOn) } : {}),
  };
  const now = new Date().toISOString();
  const index = (data.issues ?? []).findIndex((item) => String(item.id) === id);
  // #191：身份边界闸放在这里 —— `set` / `dispatch` / `rebind` / 回滚 / 远端重放全从这一处落盘，
  // 闸加在入口才拦得住「换一条路径再来一次」（三处各修一遍正是 #182 的教训）。
  const prev = index === -1 ? null : data.issues[index];
  // #396：写域闸与留痕都在这一层 —— set / submit(prepare) / dispatch(recordLedger) / 远端重放全从这儿过。
  const scopeGate = writeScopeGate(prev, body, opts, now);
  if (scopeGate?.refusal) {
    return {
      ok: false, code: scopeGate.refusal.code, kept: prev?.status, issue: prev,
      refused: { field: scopeGate.refusal.field ?? 'write_scope', reason: scopeGate.refusal.reason },
    };
  }
  if (scopeGate?.audit) body.writeScopeAudit = scopeGate.audit;
  assertChildIdResolvable(prev, body, opts);
  // #317 审校：远端动作带观察时的 attempt/pr 身份，锁内比对最新记录；跨 await 陈旧写直接拒绝、不落盘。
  const staleField = staleExpectedField(prev, opts.expected);
  if (staleField) {
    return { ok: false, code: 'STALE_REMOTE_WRITE', kept: prev.status, issue: prev, refused: { field: staleField, expected: opts.expected } };
  }
  // #431：依赖边成环当场拒（含自引用 A→A）。新单也要判：自引用只在插入这一侧能成环。
  if (Array.isArray(body.dependsOn)) {
    const cycle = findDependsCycle(data.issues, id, body.dependsOn);
    if (cycle) {
      return { ok: false, code: 'DEPENDS_CYCLE', cycle, kept: prev?.status ?? '', issue: prev };
    }
  }
  if (index === -1) {
    (data.issues ??= []).push({ ...rowDefaults(), ...body, id, createdAt: patch.createdAt ?? now, updatedAt: now });
    return { ok: true, issue: data.issues[data.issues.length - 1] };
  }
  const prevStatus = String(prev.status ?? '').trim().toUpperCase();
  const want = body.status === undefined ? undefined : String(body.status).trim().toUpperCase();
  // #326 审计：PARKED/TRIAGING 是冻结态，所有出边（不只 →READY，也包括 →REVIEW/RUNNING/DONE…）
  // 只认主 Agent（根会话）；否则非根会话换一个目标态就能绕开冻结。身份从 opts.agent 的宿主会话头判。
  const governanceExit = isFrozenStatus(prevStatus) && want !== undefined && want !== prevStatus;
  // #431：依赖唤醒是**机器**发起的合法出边，走 store 内部专用口 `applyDependsWake`（锁内 CAS 过三条判据）。
  // 这里只认该口自己传的 `opts.dependsWake`；OPS 参数表里没有这个字段，调用方填不出来。
  if (governanceExit && opts.dependsWake !== true) {
    // #330：普通调用方（含任何 opts 字段）不能传旁路；冻结态出边只认主 Agent（根会话）。
    // 自动搁置不走这里：autoParkTriageIssue 在锁内先判当前状态为 REVIEW，再走 REVIEW→PARKED。
    if (reviewIdentityOf(opts.agent).role !== 'main') {
      return { ok: false, code: 'REOPEN_APPROVAL_REQUIRED', kept: prev.status, issue: prev, refused: { status: body.status } };
    }
  }
  // #326：从 PARKED 人工重开（写恢复条件后 status=READY）必须清零返工轮次与审校 triage 次数
  // （保留 history），否则恢复后的第一次 FAIL 直接命中 attempts>=TRIAGE_MAX 被再次自动搁置。
  // #431：依赖唤醒不是「人工重开」—— 它是事先说好的自动放行，返工轮次与分诊次数照旧保留
  // （`opts.keepReviewRounds`，只有 applyDependsWake 传）。
  if (prevStatus === 'PARKED' && want === 'READY') {
    if (opts.keepReviewRounds !== true) {
      body.reviewRounds = 0;
      if (prev?.reviewTriage && typeof prev.reviewTriage === 'object') {
        body.reviewTriage = { ...prev.reviewTriage, attempts: 0 };
      }
    }
  }
  // 只拦「真的改动 status」的写：DONE→DONE、REVIEW→REVIEW（合并窗口里的幂等重写）放行。
  // #258：判据是 isClosed（DONE / FAILED / mergeCommit 在册），不是 isLanded —— 中止单与跑挂单
  // 同样是「结束」，迟到结算不许把它们翻成 REVIEW/READY。
  // #258 七审：`opts.reopen` 只是调用方的**请求**，不是权限 —— 锁内必须按 prev 再判一次「真能重开」。
  // 调用方是拿快照算的 reopen（如 concerto-dispatch-bind 读快照 → gitGate/ensureWorktree 子进程 → 才落锁），
  // 快照说 FAILED、锁内已被合并写成 DONE 时，单凭布尔就把已结束单翻回 READY、清掉理由，
  // 还留下 READY + mergeCommit（本地 reopen 不摘合并证据），之后一直判「已结束」。
  // 可重开 = 真能重做：FAILED、中止单（abandoned）、远端权威（source:'remote'）、领取回滚（origin:'rollback'）。
  const mayReopen = opts.reopen === true && (isRedoable(prev)
    || String(prev?.closedReason ?? '').trim() === 'abandoned'
    || opts.source === 'remote' || opts.origin === 'rollback');
  if (isClosed(prev) && !mayReopen && want !== undefined && want !== 'DONE' && want !== prevStatus) {
    return { ok: false, code: 'ISSUE_ALREADY_CLOSED', kept: prev.status, issue: prev, refused: { status: body.status } };
  }
  // #228：未落地行的状态单调性 —— RUNNING 不许被普通写打回 READY。
  // 事故（#188 首单先立行再领位）：并发首派里后到者那条 `upsertIssue({ status:'READY' })`
  // 把先到者刚领到的 RUNNING 覆盖回 READY 还返回 ok，留下「READY + childId」的错位。
  // 出口：显式 reopen/force（运维重开）、origin:'rollback'（领取失败按快照回滚，见 concerto-writer.js）、
  // source:'remote'（远端 PR 被关掉未合入时的重新开跑，是远端权威结论，不是本地陈旧写）。
  if (prevStatus === 'RUNNING' && want === 'READY'
    && opts.reopen !== true && opts.force !== true
    && String(opts.origin ?? '') !== 'rollback' && String(opts.source ?? '') !== 'remote') {
    return { ok: false, code: 'ISSUE_STATUS_REGRESSION', kept: prev.status, issue: prev, refused: { status: body.status } };
  }
  // 远端 reopen：远端说单子回到 open，旧 merge 证据必须作废（否则留下「READY + mergeCommit」的自相矛盾态），
  // 并留痕 remoteReopenAt。只有显式 source:'remote' 才做，本地 reopen 语义不变。
  if (opts.reopen === true && opts.source === 'remote') {
    body.mergeCommit = undefined;
    body.remoteReopenAt = body.remoteReopenAt ?? now;
  }
  // #258：重开落一个非终态 = 这单重新开工，旧关单理由必须在同一笔里清掉。
  // 否则留下「READY + closedReason=abandoned」——状态说在跑、理由说已关（#257 在工具层清过一次，
  // 只覆盖中止单；这里是唯一机制：中止 / failed 家族 / 远端重开都走这一处）。
  if (opts.reopen === true && want !== undefined && want !== 'DONE' && want !== 'FAILED') {
    Object.assign(body, { closedReason: '', closedReasonBy: '', closedReasonAt: '', reason: '' });
  }
  // 更新也补默认值：老行（#166 之前写的）缺 status/tags/progress 时，改它一次就补一次。
  // #431 审校：唤醒标记（`wokeAt`/`wokeFor`/`waitingOn`）只描述「上一次唤醒这一跳」，状态真的变了就作废。
  // 不清的话，被唤醒的单派单 → 跑挂 → 重开之后永远显示「前置已合，等你派单」，并从「待开工」里永久消失。
  // 唤醒自己那一笔（`applyDependsWake`）同批带了这几个字段，不受影响；`block` 不改 status，也不受影响。
  const nextRow = { ...rowDefaults(), ...prev, ...body, id, updatedAt: now };
  if (want !== undefined && want !== prevStatus) {
    // #433：`wokeDeps` 与唤醒标记同命 —— 它描述的是「上一次唤醒凭哪几个提交」，状态一变就作废。
    // 留着它会让重开的单永远拿一份过时的前置集合去判副本基座（拒绝派单，理由却早已不成立）。
    for (const key of ['wokeAt', 'wokeFor', 'waitingOn', 'wokeDeps']) if (body[key] === undefined) delete nextRow[key];
  }
  data.issues[index] = nextRow;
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
      prMode: data.prMode === true,
      seq: data.seq ?? 0,
      tombstones: data.tombstones ?? [],
    }),
    rows: new Map((data.issues ?? []).map((row) => [String(row?.id ?? ''), JSON.stringify(row)])),
  };
}

const sameSnapshot = (a, b) => a.meta === b.meta
  && a.rows.size === b.rows.size
  && [...a.rows].every(([id, text]) => b.rows.get(id) === text);

/**
 * #163 drift 定向复核：**不再整表重读**。
 *
 * ① stat 扫目录（不读正文）：谁新增/消失/mtime+size 变了，谁的 id 进候选集 ——
 *    绕过本锁的旁路写（改了 fn 没碰的实体文件）就靠这层抓；
 * ② 只对「候选集 ∪ fn 改动的 id」重读正文，逐条比 `JSON.stringify`；
 * ③ `_meta.json` 单独重读复核（并顺手拿最新 revision）。
 *
 * ponytail: mtime+size 相同字节的重写会漏报 —— 写等值内容是良性写，不追。
 */
async function ledgerDrift(repoRoot, pristine, changedIds, removedIds, pristineFacts) {
  const dir = issuesDirPath(repoRoot);
  const drift = [];
  // ③ meta
  const latestMeta = (await readJson(metaPath(repoRoot), undefined)) ?? {};
  if (JSON.stringify({
    queue: latestMeta.queue === true,
    prMode: latestMeta.prMode === true,
    seq: latestMeta.seq ?? 0,
    tombstones: latestMeta.tombstones ?? [],
  }) !== pristine.meta) drift.push('queue/prMode/seq/tombstones');
  // ① stat 扫目录 → 候选 id
  const candidates = new Set([...changedIds, ...removedIds]);
  let nowNames = new Set();
  try {
    nowNames = new Set(fs.readdirSync(dir).filter((name) => name.endsWith('.json') && name !== ISSUES_META));
  } catch { /* 目录没了按全空算，下面的逐 id 复核会兜住 */ }
  for (const name of nowNames) {
    const base = pristineFacts.get(name);
    if (!base) {
      const row = await readJsonQuiet(join(dir, name));
      candidates.add(String(row?.id ?? name)); // 旁路新塞的文件：按它的 body.id 算
      continue;
    }
    let stat;
    try { stat = fs.statSync(join(dir, name)); } catch { continue; }
    if (stat.mtimeMs !== base.mtimeMs || stat.size !== base.size) candidates.add(base.id);
  }
  for (const [name, base] of pristineFacts) {
    if (!nowNames.has(name)) candidates.add(base.id || name);
  }
  // ② 候选 id 逐条正文复核
  for (const id of candidates) {
    const text = await readEntityCanonical(repoRoot, id);
    if (text !== (pristine.rows.get(id) ?? '')) drift.push(id);
  }
  return { drift: [...new Set(drift)], latestRevision: Number(latestMeta.revision) };
}

function lockPath(repoRoot) { return join(repoRoot, CONCERTO_DIR, LEDGER_LOCK_FILE); }

/**
 * 拿台账写锁（#152/#157）：`withFileLock` 在 `lockPath` 处建**目录**当互斥点，
 * `EEXIST` 即被别人持锁，超时抛 `LEDGER_LOCK_TIMEOUT`（带 `lockPath`）。
 * 接管由原语判定并留日志：持有人已死（pid 可证明不存在）立刻接管，否则等 mtime 超龄（默认 60s）
 * —— 本文件不再自带 errno 猜测与二次确认。
 */
async function withLedgerLock(repoRoot, fn, lockOpts = {}) {
  const file = lockPath(repoRoot);
  try {
    return await withFileLock(file, fn, { code: 'LEDGER_LOCK_TIMEOUT', ...lockOpts });
  } catch (error) {
    // 只有**拿锁阶段**的故障才翻译成写失败（ACL/只读盘/满盘 = 「台账没写进去」）；
    // fn 自己抛的（冲突 / 写失败）必须原样上抛，包一层会把 LEDGER_WRITE_CONFLICT 静默降级。
    if (error?.fsLock !== true || error.code === 'LEDGER_LOCK_TIMEOUT') throw error;
    throw ledgerWriteError(`台账锁建不出来（${error?.code ?? 'ERROR'}: ${error?.message ?? error}；路径 ${file}）`);
  }
}

// ---------------------------------------------------------------------------
// A2（#472）写侧 redo 日志：请求级幂等键 + 锁内 pending → applied
// ---------------------------------------------------------------------------

function appliedDirPath(repoRoot) { return join(repoRoot, APPLIED_DIR); }
function appliedPath(repoRoot, key) {
  const raw = String(key);
  const safe = raw.replace(/[^A-Za-z0-9._#-]/g, '_');
  // 清洗可能撞名（`a/b` 与 `a_b` 都成 a_b）：清洗过的键加源串哈希后缀，原样键保持可读。
  const name = safe === raw ? safe : `${safe}-${digestText(raw).slice(0, 8)}`;
  return join(appliedDirPath(repoRoot), `${name}.json`);
}
function digestText(text) { return createHash('sha256').update(String(text)).digest('hex'); }
async function readRawQuiet(file) {
  try { return await readFile(file, 'utf8'); } catch { return null; }
}

// ---------------------------------------------------------------------------
// A2b（#473）请求级写事务上下文 + owner 接缝（引擎转发；D1 前只留注入位）
// ---------------------------------------------------------------------------

/** 当前台账布局标识；A3 引擎握手必须带同一串，不符即拒写（design §三 7）。 */
export const LEDGER_LAYOUT = 'issues-dir@1';

// 请求内写事务上下文：ops.run 生成一次 ledgerTxn，mutateLedger 每次落盘拿 `${key}#${++n}` 当幂等键，
// 并把审计字段（revisionBefore/revisionAfter/writer/idempotencyKey/replayed）回填到同一个对象上。
const ledgerTxnStore = new AsyncLocalStorage();

/** 在请求级事务上下文里执行 fn（ops.run 用）：回调里的 mutateLedger 自动拿 phase 键并回填审计。 */
export function withLedgerTxn(txn, fn) {
  return ledgerTxnStore.run(txn ?? {}, fn);
}

/** #493：调用者身份随异步调用链透传（工具/op 入口设一次）。progress / set / dependsWake 等写入口
 * 不必各自带 agent —— mutateLedger 缺省拿这里的身份去过持租者闸（assertLeaseHolder）。 */
const ledgerAgentStore = new AsyncLocalStorage();

export function withLedgerAgent(agent, fn) {
  return ledgerAgentStore.run(agent ?? null, fn);
}

/** 当前请求的台账写审计；读 op 或无台账写时 null。set 写回执用它透出 writer。 */
export function currentLedgerAudit() {
  const txn = ledgerTxnStore.getStore();
  if (!txn) return null;
  if (txn.revisionBefore == null && txn.revisionAfter == null && !txn.writer) return null;
  return {
    revisionBefore: txn.revisionBefore ?? null,
    revisionAfter: txn.revisionAfter ?? null,
    writer: txn.writer ?? null,
    idempotencyKey: txn.idempotencyKey ?? null,
    replayed: txn.replayed === true,
    writes: Number.isSafeInteger(txn.writes) ? txn.writes : 0,
    revisionUnknown: txn.revisionUnknown === true,
  };
}

function noteTxnAudit(txn, {
  before = null, after = null, writer = null, key = null, replayed = false, wrote = false, revisionUnknown = false,
} = {}) {
  if (!txn) return;
  if (before !== null && txn.revisionBefore == null) txn.revisionBefore = before;
  if (after !== null) txn.revisionAfter = after;
  else if (before !== null && txn.revisionAfter == null) txn.revisionAfter = before;
  if (writer && !txn.writer) txn.writer = writer;
  if (key && !txn.idempotencyKey) txn.idempotencyKey = key;
  if (replayed) txn.replayed = true;
  if (wrote) txn.writes = (Number.isSafeInteger(txn.writes) ? txn.writes : 0) + 1;
  if (revisionUnknown) txn.revisionUnknown = true;
}

// A3 引擎接缝（D1 前无真实 daemon）：测试/未来 daemon 注入适配器。
// 契约：{ layout: 'issues-dir@1', forward(payload) -> Promise<{ ok, result?, revision? }> }。
let ledgerEngineAdapter = null;
export function setLedgerEngine(adapter) {
  ledgerEngineAdapter = adapter && typeof adapter === 'object' ? adapter : null;
}

/**
 * A2 owner 声明：引擎（daemon）尚未存在（D1），今天唯一的写者是本地锁内写。
 * 结论只在此处给，调用方不自己判断。服务面现查、不走 A1 memo（design §2.8）。
 */
export function ledgerWriteOwner() {
  if (!ledgerEngineAdapter) {
    return { owner: 'local', reason: '台账引擎未接入（D1）：本地锁内单写者落盘' };
  }
  const layout = String(ledgerEngineAdapter.layout ?? '');
  if (layout !== LEDGER_LAYOUT) {
    return { owner: 'engine', reason: `台账引擎声明 layout=${layout || '(缺)'}，与当前 ${LEDGER_LAYOUT} 不符：写请求将被拒（LEDGER_LAYOUT_MISMATCH）` };
  }
  return { owner: 'engine', reason: `台账引擎在场（layout=${LEDGER_LAYOUT}）：写转发引擎，失败有界重试后降级本地写（local-fallback）` };
}

function layoutMismatchError(layout) {
  const error = new Error(`台账引擎声明 layout=${String(layout ?? '') || '(缺)'}，当前台账是 ${LEDGER_LAYOUT}：拒绝写入（LEDGER_LAYOUT_MISMATCH）。`);
  error.code = 'LEDGER_LAYOUT_MISMATCH';
  return error;
}

async function forwardToEngine(engine, payload, sleep) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      if (typeof engine.forward !== 'function') throw new Error('引擎适配器缺少 forward');
      const out = await engine.forward(payload);
      if (!out || out.ok === false) throw new Error(out?.reason || out?.code || '引擎拒绝写入');
      const revision = Number.isSafeInteger(Number(out.revision)) ? Number(out.revision) : null;
      return { ok: true, result: out.result ?? out, revision };
    } catch (error) {
      lastError = error;
      if (attempt < 2) await sleep(10 * 2 ** attempt);
    }
  }
  return { ok: false, error: lastError };
}

async function currentRevisionQuiet(repoRoot) {
  const raw = await readRawQuiet(metaPath(repoRoot));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return Number.isSafeInteger(parsed?.revision) && parsed.revision >= 0 ? parsed.revision : null;
  } catch { return null; }
}

/** 降级本地写后留一条 watermark（最后本地 revision），引擎回来后可据此判过期（design §三 3）。 */
async function writeFallbackWatermark(repoRoot, info) {
  const file = join(repoRoot, CONCERTO_DIR, 'runtime', 'ledger-fallback.json');
  try {
    fs.mkdirSync(dirname(file), { recursive: true });
    const written = await writeAtomic(file, JSON.stringify(info, null, 2));
    if (!written.ok) process.stderr.write(`[#473] 降级写 watermark 未落盘（${written.reason ?? 'unknown'}）\n`);
  } catch (error) {
    process.stderr.write(`[#473] 降级写 watermark 未落盘（${error?.message ?? error}）\n`);
  }
}

function keyOf(opts) {
  const raw = opts.idempotencyKey;
  const key = typeof raw === 'string' ? raw.trim() : '';
  return key || null;
}

/** 规范化 JSON：对象键排序后 stringify，同语义参数不同键序得到同一摘要。 */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** 请求参数摘要：给了 argsDigest 用给的，给了 args 算摘要；都没给就 null（不做键冲突判定）。 */
function argsDigestOf(opts) {
  if (typeof opts.argsDigest === 'string' && opts.argsDigest.trim()) return opts.argsDigest.trim();
  if (opts.args !== undefined) return digestText(canonicalJson(opts.args));
  return null;
}

function encodeResult(result) {
  const json = result === undefined ? 'null' : JSON.stringify(result);
  if (typeof json !== 'string') return { result: null, resultDigest: digestText('null') };
  const digest = digestText(json);
  if (Buffer.byteLength(json, 'utf8') > RESULT_INLINE_LIMIT) return { resultOmitted: true, resultDigest: digest };
  return { result: JSON.parse(json), resultDigest: digest };
}

function replayReceipt(record, kind) {
  const marker = kind === 'replayed' ? { replayed: true } : { completed: true };
  const revision = Number(record.revision ?? record.revIntent ?? 0);
  if (record.resultOmitted) {
    return { ok: true, ...marker, revision, resultDigest: record.resultDigest ?? '', resultOmitted: true };
  }
  const result = record.result === undefined ? null : record.result;
  // result 自带的 ok 原样保留（记录里的真实回执），标记层不覆盖它。
  if (result && typeof result === 'object' && !Array.isArray(result)) return { ok: true, ...result, ...marker, revision };
  return { ok: true, ...marker, revision, result };
}

function ledgerConflictError(problems, key, note = '') {
  const ids = problems.map((item) => item.id);
  const error = new Error(
    `台账写入冲突（${ids.join('、') || 'unknown'}）：pending 记录 ${key ?? ''} 与磁盘字节不符，疑似外部改脏${note ? `（${note}）` : ''}；请重读后重试。`,
  );
  error.code = 'LEDGER_WRITE_CONFLICT';
  error.ids = ids;
  error.declaredIds = [];
  error.problems = problems;
  if (key) error.key = String(key);
  return error;
}

/** pending 记录的每行当前字节摘要 ∈ { digest(bytes), prevDigest（含 'absent'）} 才算一致。 */
async function pendingProblems(repoRoot, rec) {
  const dir = issuesDirPath(repoRoot);
  const problems = [];
  for (const row of Array.isArray(rec.rows) ? rec.rows : []) {
    if (!row || row.id === undefined || row.id === null) continue;
    const id = String(row.id);
    const file = row.file ? join(dir, String(row.file)) : await entityFileFor(repoRoot, id);
    const raw = await readRawQuiet(file);
    const found = raw === null ? 'absent' : digestText(raw);
    const finalDigest = row.bytes === null || row.bytes === undefined ? 'absent' : digestText(row.bytes);
    const allowed = [finalDigest, row.prevDigest ?? 'absent'];
    if (!allowed.includes(found)) problems.push({ id, found, expected: allowed });
  }
  return problems;
}

/** runtime/ops ① 记一笔 WAL 自愈（归属原 key）：append-only，失败不挡愈合。 */
function appendHealAudit(rec, extra = {}) {
  try {
    const file = opsAuditPath();
    fs.mkdirSync(dirname(file), { recursive: true });
    const entry = {
      ts: new Date().toISOString(),
      op: 'ledger-heal',
      actor: 'concerto-store',
      work: String(extra.work ?? ''),
      ok: extra.healed !== false,
      code: extra.code ?? null,
      target: String(rec?.key ?? '') || null,
      healed: extra.healed !== false,
      key: String(rec?.key ?? ''),
      revision: Number(extra.revision ?? rec?.revIntent ?? 0),
    };
    if (extra.problems) entry.problems = extra.problems;
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch { /* 审计流水失败不挡愈合结果 */ }
}

async function writePendingRecord(repoRoot, key, record) {
  try { fs.mkdirSync(appliedDirPath(repoRoot), { recursive: true }); } catch (error) {
    throw ledgerWriteError(`applied 目录建不出来（${error?.code ?? 'ERROR'}: ${error?.message ?? error}）`);
  }
  const written = await writeAtomic(appliedPath(repoRoot, key), JSON.stringify(record, null, 2));
  if (!written.ok) throw ledgerWriteError(written.reason, { recoveryPath: written.recoveryPath });
  return record;
}

async function flipApplied(repoRoot, key, record) {
  const written = await writeAtomic(appliedPath(repoRoot, key), JSON.stringify(record, null, 2));
  if (!written.ok) throw ledgerWriteError(written.reason, { recoveryPath: written.recoveryPath });
  return record;
}

/**
 * §2.4 判定表的写动作：把 pending 按记录原样补完到 revIntent 并翻 applied。
 * 只按记录重写字节 —— 不调 fn（所以 progress 只追加一次）。调用方须已持锁。
 */
async function completePending(repoRoot, rec) {
  const dir = issuesDirPath(repoRoot);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (error) {
    throw ledgerWriteError(`台账目录建不出来（${error?.code ?? 'ERROR'}: ${error?.message ?? error}）`);
  }
  const rows = Array.isArray(rec.rows) ? rec.rows : [];
  const seen = new Set();
  for (const row of rows) {
    const id = String(row.id);
    seen.add(id);
    const file = row.file ? join(dir, String(row.file)) : await entityFileFor(repoRoot, id);
    if (row.bytes === null || row.bytes === undefined) {
      try { fs.rmSync(file, { force: true }); } catch (error) {
        throw ledgerWriteError(`删除实体文件失败（${error?.code ?? 'ERROR'}: ${error?.message ?? error}）`);
      }
      continue;
    }
    const written = await writeAtomic(file, String(row.bytes));
    if (!written.ok) throw ledgerWriteError(written.reason, { recoveryPath: written.recoveryPath });
  }
  for (const rawId of Array.isArray(rec.removed) ? rec.removed : []) {
    const id = String(rawId);
    if (seen.has(id)) continue;
    try { fs.rmSync(await entityFileFor(repoRoot, id), { force: true }); } catch (error) {
      throw ledgerWriteError(`删除实体文件失败（${error?.code ?? 'ERROR'}: ${error?.message ?? error}）`);
    }
  }
  const metaText = typeof rec.metaBytes === 'string' && rec.metaBytes ? rec.metaBytes : '';
  let metaParsed = {};
  try { metaParsed = JSON.parse(metaText) ?? {}; } catch { metaParsed = {}; }
  const revIntent = Number.isSafeInteger(Number(rec.revIntent)) ? Number(rec.revIntent) : Number(metaParsed.revision ?? 0);
  const metaWritten = await writeAtomic(metaPath(repoRoot), metaText || JSON.stringify({
    version: ISSUES_SCHEMA,
    queue: metaParsed.queue === true,
    prMode: metaParsed.prMode === true,
    seq: Number.isSafeInteger(Number(metaParsed.seq)) && Number(metaParsed.seq) >= 0 ? Number(metaParsed.seq) : 0,
    revision: revIntent,
    tombstones: Array.isArray(metaParsed.tombstones) ? metaParsed.tombstones : [],
  }, null, 2));
  if (!metaWritten.ok) throw ledgerWriteError(metaWritten.reason, { recoveryPath: metaWritten.recoveryPath });
  const loaded = await loadIssues(repoRoot);
  await writeLive(repoRoot, {
    version: ISSUES_SCHEMA,
    queue: metaParsed.queue === true,
    prMode: metaParsed.prMode === true,
    seq: Number.isSafeInteger(Number(metaParsed.seq)) && Number(metaParsed.seq) >= 0 ? Number(metaParsed.seq) : 0,
    revision: revIntent,
    tombstones: Array.isArray(metaParsed.tombstones) ? metaParsed.tombstones : [],
    issues: loaded.issues ?? [],
  });
  const applied = {
    key: String(rec.key),
    op: String(rec.op ?? ''),
    argsDigest: String(rec.argsDigest ?? ''),
    status: 'applied',
    baseRevision: rec.baseRevision,
    revIntent,
    revision: revIntent,
    at: rec.at,
    appliedAt: new Date().toISOString(),
    ...(rec.resultOmitted
      ? { resultOmitted: true, resultDigest: rec.resultDigest }
      : { result: rec.result === undefined ? null : rec.result }),
  };
  return flipApplied(repoRoot, rec.key, applied);
}

/**
 * §2.4 判定表（纯判定 + 一个写动作）。命中记录就返回回执，没记录返回 null（交给既有 drift 检测）。
 * `replayed:true` 只在 status==='applied' 时出现；pending 走 pending-complete 回执带 `completed:true`。
 */
export async function replayOrComplete(repoRoot, key, opts = {}) {
  const rec = await readJsonQuiet(appliedPath(repoRoot, key));
  if (!rec || typeof rec !== 'object') return null;
  const argsDigest = typeof opts.argsDigest === 'string' && opts.argsDigest ? opts.argsDigest : null;
  if (argsDigest && rec.argsDigest && String(rec.argsDigest) !== argsDigest) {
    const error = new Error(`幂等键复用于不同参数：${key}（IDEMPOTENCY_KEY_CONFLICT）`);
    error.code = 'IDEMPOTENCY_KEY_CONFLICT';
    error.key = String(key);
    error.expectedArgsDigest = String(rec.argsDigest);
    error.argsDigest = argsDigest;
    throw error;
  }
  if (rec.status === 'applied') {
    const meta = (await readJsonQuiet(metaPath(repoRoot))) ?? {};
    const current = Number(meta.revision ?? 0);
    const recorded = Number(rec.revision ?? rec.revIntent ?? 0);
    if (Number.isFinite(current) && current < recorded) {
      const error = new Error(`台账 revision 回退：记录 ${recorded}，当前 ${current}（LEDGER_REVISION_REGRESSED）`);
      error.code = 'LEDGER_REVISION_REGRESSED';
      error.key = String(key);
      error.expectedRevision = recorded;
      error.currentRevision = current;
      throw error;
    }
    return replayReceipt(rec, 'replayed');
  }
  if (rec.status === 'pending') {
    const problems = await pendingProblems(repoRoot, rec);
    if (problems.length) {
      // #472 审校遗留（A2b 补）：同 key 的过期脏 pending 也走 GC 分支，否则这个 key 的重试永远冲突；
      // 删记录后返回 null（本次按全新写继续），台账不被愈合改动。
      const ttlMs = appliedTtlMsOf(opts);
      const age = appliedAgeMs(appliedPath(repoRoot, key), rec);
      if (age !== null && age > ttlMs) {
        appendHealAudit(rec, { healed: false, code: 'LEDGER_WRITE_CONFLICT', problems, work: repoRoot });
        try { fs.rmSync(appliedPath(repoRoot, key), { force: true }); } catch { /* 删不掉下次再来 */ }
        return null;
      }
      throw ledgerConflictError(problems, key);
    }
    const applied = await completePending(repoRoot, rec);
    return replayReceipt(applied, 'completed');
  }
  throw ledgerConflictError([{ id: String(rec.key ?? key), found: `status=${rec.status}`, expected: ['applied', 'pending'] }], key, 'status 未知');
}

/**
 * §2.4.1 WAL 自愈（锁内、fn 之前）：把上一笔遗留的 pending 先愈合，再轮到本请求。
 * 字节一致 → 补完 + 翻 applied + runtime/ops 记 healed:true；改脏 → 抛 LEDGER_WRITE_CONFLICT 带出问题 id，
 * 但超过 GC TTL 的脏 pending 不再锁死整仓：走 GC 分支（runtime/ops 记 healed:false 后删记录，不改台账）。
 */
export async function healPending(repoRoot, skipKey, opts = {}) {
  let names;
  try { names = fs.readdirSync(appliedDirPath(repoRoot)); } catch { return; }
  const ttlMs = appliedTtlMsOf(opts);
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = join(appliedDirPath(repoRoot), name);
    const rec = await readJsonQuiet(file);
    if (!rec || rec.status !== 'pending') continue;
    if (skipKey && String(rec.key ?? '') === String(skipKey)) continue;
    const problems = await pendingProblems(repoRoot, rec);
    if (problems.length) {
      const age = appliedAgeMs(file, rec);
      if (age !== null && age > ttlMs) {
        appendHealAudit(rec, { healed: false, code: 'LEDGER_WRITE_CONFLICT', problems, work: repoRoot });
        try { fs.rmSync(file, { force: true }); } catch { /* 删不掉下次再来 */ }
        continue;
      }
      throw ledgerConflictError(problems, rec.key);
    }
    await completePending(repoRoot, rec);
    appendHealAudit(rec, { healed: true, revision: rec.revIntent, work: repoRoot });
  }
}

function appliedTtlMsOf(opts = {}) {
  const ttl = Number(opts?.ttlMs ?? opts?.appliedTtlMs);
  return Number.isFinite(ttl) && ttl >= 0 ? ttl : APPLIED_TTL_MS;
}

/** 记录的落盘年龄（毫秒）；at 不可解析时按文件 mtime，都读不到返回 null。 */
function appliedAgeMs(file, rec) {
  let at = Date.parse(rec?.at ?? '');
  if (!Number.isFinite(at)) {
    try { at = fs.statSync(file).mtimeMs; } catch { return null; }
  }
  return Date.now() - at;
}

/**
 * §三.4 GC（锁内跑）：applied/ 里的过期记录清掉；过期的 pending 按判定表处理
 * （一致 → 补完成；不一致 → runtime/ops 记告警再删记录，不改台账）。TTL 可配，默认 1h。
 */
export async function reapApplied(repoRoot, opts = {}) {
  let names;
  try { names = fs.readdirSync(appliedDirPath(repoRoot)); } catch { return []; }
  const ttlMs = appliedTtlMsOf(opts);
  const removed = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = join(appliedDirPath(repoRoot), name);
    const rec = await readJsonQuiet(file);
    const age = appliedAgeMs(file, rec);
    if (age === null || age <= ttlMs) continue;
    if (rec && rec.status === 'pending') {
      const problems = await pendingProblems(repoRoot, rec);
      if (problems.length) {
        appendHealAudit(rec, { healed: false, code: 'LEDGER_WRITE_CONFLICT', problems, work: repoRoot });
        try { fs.rmSync(file, { force: true }); } catch { /* 删不掉下次再来 */ }
        removed.push(String(rec.key ?? name));
        continue;
      }
      try { await completePending(repoRoot, rec); } catch { continue; }
      appendHealAudit(rec, { healed: true, revision: rec.revIntent, work: repoRoot });
      try { fs.rmSync(file, { force: true }); } catch { /* 删不掉下次再来 */ }
      removed.push(String(rec.key ?? name));
      continue;
    }
    try { fs.rmSync(file, { force: true }); removed.push(String(rec?.key ?? name)); } catch { /* 删不掉下次再来 */ }
  }
  return removed;
}

/**
 * 台账的唯一写出口（#152，#163 换落盘粒度；#472 A2 redo 日志 + 请求级幂等键）。
 *
 * 顺序：拿进程间文件锁 → 布局迁移 → **healPending()** → 有 key 先 replayOrComplete()
 * → GC 过期 applied（reapApplied）→ **锁内重读** → `fn(data)` 就地改 →
 * 写前复核 → 写 pending 记录 → 写实体/删 removed → 写 `_meta.json(revision)` → writeLive
 * → 原子翻 applied。
 *
 * 冲突**不重放 fn**；崩溃恢复只做 redo（按 pending 记录重写字节），任何路径都不重跑 fn。
 * 无 key 时行为等价 #163（不落 redo 记录）。
 *
 * @param {string} repoRoot 仓库根
 * @param {(data: {issues: object[], queue?: boolean, prMode?: boolean, seq?: number, tombstones?: object[]}) => any} fn 就地修改 data
 * @param {{ids?: string[], sleep?: (ms: number) => any, idempotencyKey?: string, writer?: 'local'|'engine'|'local-fallback',
 *   op?: string, args?: any, argsDigest?: string, appliedTtlMs?: number}} [opts]
 *   ids = 本次声明要改的条目（用于冲突回执与人工核对）；`sleep` 透传给等锁退避，只给用例注入（#245）；
 *   `idempotencyKey` = 请求级幂等键（同 key 重试命中重放）；`writer:'engine'` 必须带 key；
 *   `op`/`args`/`argsDigest` 用于记录与键冲突判定；`appliedTtlMs` 是 GC 参数。
 * @returns {Promise<any>} fn 的返回值（重放/补完成时是记录的回执）
 */
export async function mutateLedger(repoRoot, fn, opts = {}) {
  if (typeof fn !== 'function') throw new TypeError('mutateLedger: fn 必填');
  const declared = (Array.isArray(opts.ids) ? opts.ids : []).map((id) => String(id));
  const txn = ledgerTxnStore.getStore() ?? null;
  const explicitKey = keyOf(opts);
  // §2.3：请求级幂等键由 ops.run 生成一次（ledgerTxn.key），这里每次落盘取 `${key}#${++n}` 当 phase 键；
  // 显式给的 idempotencyKey 照旧优先（A2a 单测与直接调用）。
  const key = explicitKey ?? (txn ? `${txn.key}#${++txn.n}` : null);
  const requestedWriter = String(opts.writer ?? '').trim();
  const engine = ledgerEngineAdapter;
  // 布局不符 fail-closed：在拿锁之前拒，台账一个字不动（design §三 7）。
  if (engine && String(engine.layout ?? '') !== LEDGER_LAYOUT) throw layoutMismatchError(engine.layout);
  // owner 只由 ledgerWriteOwner 现查（适配器在场即 engine）：不放大小写第二份判断。
  let writer = requestedWriter || ledgerWriteOwner().owner;
  // fail-closed 覆盖推断出来的 writer='engine'（不只显式 opts.writer）。
  if (writer === 'engine' && !key) {
    const error = new Error('writer=engine 必须带 idempotencyKey（IDEMPOTENCY_KEY_REQUIRED）');
    error.code = 'IDEMPOTENCY_KEY_REQUIRED';
    throw error;
  }
  const opName = String(opts.op ?? txn?.op ?? '');
  const argsDigest = argsDigestOf(opts)
    ?? (txn && txn.args !== undefined ? digestText(canonicalJson(txn.args)) : null);
  // #166 台账根闸：写之前先确认落点是主工作树。必须排在 withLedgerLock **之前** ——
  // 拿锁会 mkdir `.Concerto`，被拒的副本里就会凭空多出一个空台账目录。
  assertLedgerAtRoot(repoRoot);
  // #489 持租者闸：同根闸一样排在拿锁之前（不建目录、不动盘）。无身份（opts.agent 缺会话 id）放行。
  assertLeaseHolder(repoRoot, opts.agent ?? ledgerAgentStore.getStore() ?? undefined);
  try {
    return await withLedgerLock(repoRoot, async () => {
    await ensureLayout(repoRoot); // #163：布局迁移只在写路径、锁内做。
    // §2.6：引擎在场先转发；有界重试仍失败则降级本地写（正确性由锁保证，不依赖引擎在场）。
    if (writer === 'engine') {
      const sleep = typeof opts.sleep === 'function' ? opts.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const beforeRevision = await currentRevisionQuiet(repoRoot);
      const forwarded = await forwardToEngine(engine, {
        op: opName, repoRoot, idempotencyKey: key, argsDigest, args: txn?.args ?? null,
      }, sleep);
      if (forwarded.ok) {
        const afterRevision = forwarded.revision;
        noteTxnAudit(txn, {
          before: beforeRevision, after: afterRevision, writer: 'engine', key, wrote: true,
          revisionUnknown: beforeRevision === null || afterRevision === null,
        });
        return forwarded.result;
      }
      writer = 'local-fallback';
    }
    // §2.4.1：先愈合别人遗留的 pending（本请求自己的记录留给 replayOrComplete 按判定表处理）。
    // 过期脏 pending 走 GC 分支（healed:false 告警后删记录），不把整仓锁死。
    await healPending(repoRoot, key, { ttlMs: opts.appliedTtlMs });
    if (key) {
      const replayed = await replayOrComplete(repoRoot, key, { argsDigest, ttlMs: opts.appliedTtlMs });
      if (replayed) {
        const rev = Number(replayed.revision ?? 0);
        // replayed = 同一次请求的重试（增量为 0）；completed = 崩溃补完成（那一笔确实把 revision 推高了 1）。
        if (replayed.replayed) {
          noteTxnAudit(txn, {
            before: txn && txn.revisionBefore == null ? rev : null,
            after: txn && txn.revisionAfter == null ? rev : null, writer, key, replayed: true,
          });
        } else {
          noteTxnAudit(txn, { before: Math.max(0, rev - 1), after: rev, writer, key, wrote: true });
        }
        return replayed;
      }
    }
    await reapApplied(repoRoot, { ttlMs: opts.appliedTtlMs });
    const data = await loadIssues(repoRoot);
    const pristine = ledgerSnapshot(data);
    const pristineFacts = data.fileFacts ?? new Map();
    const value = await fn(data);
    // 什么都没改（例如守卫拒绝的写）→ 不落盘、不 bump revision：拒绝就是「一个字都没落盘」。
    const after = ledgerSnapshot(data);
    if (sameSnapshot(after, pristine)) {
      const rev = Number(data.revision ?? 0);
      noteTxnAudit(txn, { before: rev, after: rev, writer, key });
      return value;
    }
    // fn 的差集：只落被改动的条目。
    const changedIds = [...after.rows].filter(([id, text]) => pristine.rows.get(id) !== text).map(([id]) => id);
    const removedIds = [...pristine.rows.keys()].filter((id) => !after.rows.has(id));
    // 写前一刻定向复核：绕过本锁的写者可能在这条窗口里插队。
    const { drift, latestRevision } = await ledgerDrift(repoRoot, pristine, changedIds, removedIds, pristineFacts);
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
    // 落盘：实体先行（每条一次原子写）、meta 收尾。崩中间 = 实体已写、revision 未涨，幂等可重放。
    const baseRevision = Number.isSafeInteger(latestRevision) && latestRevision >= 0 ? latestRevision : 0;
    data.revision = baseRevision + 1;
    const revIntent = data.revision;
    const dir = issuesDirPath(repoRoot);
    try { fs.mkdirSync(dir, { recursive: true }); } catch (error) {
      throw ledgerWriteError(`台账目录建不出来（${error?.code ?? 'ERROR'}: ${error?.message ?? error}）`);
    }
    // §2.4：先把每行要写的字节与改动前摘要算好 —— pending 记录与落盘用同一份。
    const rows = [];
    for (const id of changedIds) {
      const row = data.issues.find((item) => String(item?.id ?? '') === id);
      const file = await entityFileFor(repoRoot, id);
      const prevRaw = await readRawQuiet(file);
      rows.push({
        id,
        file: basename(file),
        bytes: JSON.stringify(row, null, 2),
        prevDigest: prevRaw === null ? 'absent' : digestText(prevRaw),
      });
    }
    for (const id of removedIds) {
      const file = await entityFileFor(repoRoot, id);
      const prevRaw = await readRawQuiet(file);
      rows.push({
        id,
        file: basename(file),
        bytes: null,
        prevDigest: prevRaw === null ? 'absent' : digestText(prevRaw),
      });
    }
    const metaBytes = JSON.stringify({
      version: ISSUES_SCHEMA,
      queue: data.queue === true,
      prMode: data.prMode === true,
      seq: Number.isSafeInteger(Number(data.seq)) && Number(data.seq) >= 0 ? Number(data.seq) : 0,
      revision: data.revision,
      tombstones: Array.isArray(data.tombstones) ? data.tombstones : [],
    }, null, 2);
    const resultBits = encodeResult(value);
    // 2 写 pending 记录（先于任何实体）：崩溃现场可判定、重试只重放不重跑 fn。
    let pending = null;
    if (key) {
      pending = {
        key,
        op: opName,
        argsDigest: argsDigest ?? '',
        status: 'pending',
        baseRevision,
        revIntent,
        at: new Date().toISOString(),
        writer,
        rows,
        removed: removedIds,
        metaBytes,
        ...resultBits,
      };
      await writePendingRecord(repoRoot, key, pending);
    }
    // 3 逐条写实体（bytes 原样）、删 removed、写 _meta.json(revIntent)、writeLive。
    for (const row of rows) {
      const file = join(dir, row.file);
      if (row.bytes === null) {
        // 只删本次差集，不扫目录删「不在表里的文件」。
        try { fs.rmSync(file, { force: true }); } catch (error) {
          throw ledgerWriteError(`删除实体文件失败（${error?.code ?? 'ERROR'}: ${error?.message ?? error}）`);
        }
        continue;
      }
      const written = await writeAtomic(file, row.bytes);
      // #149：台账没落地就是没落地 —— 抛结构化错误，绝不让上游（合并/结算）以为成功。
      // #352：`WRITE_BUSY`（占用未解除、可重试）由 writeAtomic 直接抛出，**不走这一行** ——
      // 它没有 recoveryPath，也不该被翻成 LEDGER_WRITE_FAILED（那会把「稍后重试就行」说成硬失败）。
      if (!written.ok) throw ledgerWriteError(written.reason, { recoveryPath: written.recoveryPath });
    }
    const metaWritten = await writeAtomic(metaPath(repoRoot), metaBytes);
    if (!metaWritten.ok) throw ledgerWriteError(metaWritten.reason, { recoveryPath: metaWritten.recoveryPath });
    // 台账是唯一写口 → 现场视图在这里刷新，派单/结算/失败三处不必各挂一次。
    await writeLive(repoRoot, {
      version: ISSUES_SCHEMA,
      queue: data.queue === true,
      prMode: data.prMode === true,
      seq: data.seq ?? 0,
      revision: data.revision,
      tombstones: Array.isArray(data.tombstones) ? data.tombstones : [],
      issues: data.issues ?? [],
    });
    // 4 原子翻 applied（清掉 rows/metaBytes，只留回执）。
    if (pending) {
      await flipApplied(repoRoot, key, {
        key,
        op: pending.op,
        argsDigest: pending.argsDigest,
        status: 'applied',
        baseRevision,
        revIntent,
        revision: revIntent,
        at: pending.at,
        appliedAt: new Date().toISOString(),
        writer,
        ...resultBits,
      });
    }
    if (writer === 'local-fallback') {
      await writeFallbackWatermark(repoRoot, { revision: revIntent, at: new Date().toISOString(), op: opName, key });
    }
    // 落盘确认后才记这一笔写（写失败走 catch，writes 不计，对账按 0 增量）。
    noteTxnAudit(txn, { before: baseRevision, after: revIntent, writer, key, wrote: true });
    return value;
    }, { sleep: opts.sleep });
  } catch (error) {
    if (txn) {
      if (txn.revisionBefore == null) {
        const rev = await currentRevisionQuiet(repoRoot);
        if (rev !== null) {
          txn.revisionBefore = rev;
          txn.revisionAfter = rev;
        } else {
          txn.revisionUnknown = true;
        }
      }
      if (!txn.writer) txn.writer = writer;
      if (!txn.idempotencyKey) txn.idempotencyKey = key;
    }
    throw error;
  }
}

/**
 * 插入或按 id 更新一条 issue（id 用源码里的 issue 编号字符串，如 "12"/"gh-12"）。
 * 已存在的记录做浅合并：调用方只传要改的字段即可（状态、report、tags…）。
 *
 * #94/#258 单调性守卫：单子一旦结束（`isClosed`：status DONE 或 FAILED，或已记 mergeCommit ——
 * 合并落地与 settleIssue 写 DONE 之间有个 mergeCommit 在册但 status 还是 REVIEW 的窗口），
 * 普通写入不许再把 status 改成别的非终态；同态幂等重写（改报告正文等）放行。
 * 确要重开走重开入口：`upsertIssue(dir, patch, { reopen: true })` —— 它会**同时**清掉
 * closedReason/closedReasonBy/closedReasonAt/reason（重开成非终态时），不留下「READY + 已关理由」。
 * 派单/set 这些正经重做路径在这里传 reopen，不各自手清字段。
 * 命中守卫返回 `{ ok:false, code:'ISSUE_ALREADY_CLOSED', kept, issue, refused }`，
 * 调用方不得静默吞 —— 要写进日志/回执。
 *
 * #228 单调性守卫（未落地行）：`RUNNING → READY` 同样被拒（`code:'ISSUE_STATUS_REGRESSION'`），
 * 只放过 `opts.reopen` / `opts.force` / `opts.origin === 'rollback'` / `opts.source === 'remote'`。理由是并发首派里
 * 「先读后立行」的窗口 —— 见 applyIssuePatch 里的注释。
 */
export async function upsertIssue(repoRoot, patch, opts = {}) {
  const id = String(patch?.id ?? '').trim();
  if (!id) throw new TypeError('upsertIssue: id 必填');
  const res = await mutateLedger(repoRoot, (data) => applyIssuePatch(data, patch, opts), { ids: [id], agent: opts.agent });
  const saved = res?.ok === false ? res : res?.issue;
  // #323 审校：升格生命周期挂在台账统一写入边界（set/远端/结算都路由到这里）；动态 import 避开 store↔audit 静态环。
  const status = String(saved?.status ?? '').trim().toUpperCase();
  // #327 审校：只有动到升格相关字段的终态写入才触发同步；标题/标签/评论快照（updateSnapshot）
  // 这类只碰快照字段的写入不得刷新重试簿记，否则限频失效、快照更新就能把待验证条目退休。
  const promotionRelevantKeys = ['status', 'closedReason', 'mergeCommit', 'report', 'remoteMerged', 'headSha', 'baseSha', 'baseBranch', 'prNumber'];
  const touchesPromotion = promotionRelevantKeys.some((key) => Object.prototype.hasOwnProperty.call(patch ?? {}, key));
  if ((status === 'DONE' || status === 'FAILED') && touchesPromotion) {
    try {
      const { syncPromotionForIssue } = await import('./concerto-knowledge-audit.js');
      await syncPromotionForIssue(repoRoot, id, saved);
    } catch { /* 升格生命周期失败不影响已落账的写入回执；retryPendingPromotions 会按终态自愈无原因的活跃升格（#327 审校） */ }
  }
  return saved;
}

/**
 * #330：审校分诊用尽后的自动搁置（REVIEW→PARKED）。
 * 普通 upsert/applyIssuePatch 不接受 system 旁路；这里在锁内按当前状态判定合法迁移
 * （只许 REVIEW→PARKED）。迟到的重复事件（已 PARKED/REVIEW 等）返回 ok:false。
 */
export async function autoParkTriageIssue(repoRoot, patch = {}, opts = {}) {
  const id = String(patch?.id ?? '').trim();
  if (!id) throw new TypeError('autoParkTriageIssue: id 必填');
  const res = await mutateLedger(repoRoot, (data) => {
    const row = (data.issues ?? []).find((item) => String(item?.id ?? '') === id);
    if (String(row?.status ?? '').trim().toUpperCase() !== 'REVIEW') {
      return { ok: false, code: 'TRIAGE_STATE_INVALID', kept: row?.status, issue: row };
    }
    return applyIssuePatch(data, { ...patch, id, status: 'PARKED' }, opts);
  }, { ids: [id] });
  return res?.ok === false ? res : res?.issue;
}

/**
 * #431：依赖唤醒的唯一写口（仿 `autoParkTriageIssue` 的 store 内部专用口）。
 *
 * 为什么不能让调用方直接 `upsertIssue({ status:'READY' })`：
 *   - 冻结态出边只认主 Agent（observer 是后台轮询，不是人），会一律 `REOPEN_APPROVAL_REQUIRED`；
 *   - 而 `PARKED→READY` 会顺手清零 `reviewRounds` / `reviewTriage.attempts`（那是**人工重开**的口径，
 *     唤醒不该替实现者抹掉返工历史）。
 * 所以这里在锁内先 CAS 三条（还是 PARKED、依赖集没变、不是分诊搁置），再用 `dependsWake` +
 * `keepReviewRounds` 走 applyIssuePatch —— 状态守卫、终态守卫、写域闸照常生效。
 *
 * #431 复审（必修）：唤醒的那一笔**把 `dependsOn` 清成 `[]`**。边留着不只是隐患，是死锁：
 * `dispatch` 看到 `dependsOn` 非空就按备单处理（`lib/tools-concerto-dispatch.js` 的 `parkedFirst`），
 * `prepareIssue` 又按「有边」把它写回 `PARKED`（`lib/concerto-dispatch-bind.js` 的 `nextStatus`），
 * 而 `PARKED→READY` 的状态迁移会把 `wokeAt`/`wokeFor`/`waitingOn` 当过期标记清掉 ——
 * 下一 tick 重新判「边满足」再唤醒，无限空转。唤醒就是「这条边已经落地」这个事实本身：
 * 事实落在 `wokeAt`/`wokeFor` 里留痕，边在唤醒那一刻消失，于是判据仍只需看「有没有边」，
 * 不必在派单路径再跑一次 git 判祖先。
 *
 * @param {string} repoRoot
 * @param {string} id
 * @param {{action:'wake'|'block', why?:string, wokeFor?:string, depsFingerprint?:string, agent?:object}} transition
 *   depsFingerprint：锁外算的那份依赖集（`#a,#b` 归一后 join(',')），与锁内不一致就放弃本轮（WAKE_STALE）。
 * @returns {Promise<{ok:boolean, code?:string, issue?:object}>}
 */
export async function applyDependsWake(repoRoot, id, transition = {}) {
  const want = String(transition?.action ?? '').trim();
  if (want !== 'wake' && want !== 'block') return { ok: false, code: 'WAKE_ACTION_INVALID' };
  const issueId = String(id ?? '').trim();
  if (!issueId) return { ok: false, code: 'NO_ISSUE_ID' };
  const res = await mutateLedger(repoRoot, (data) => {
    const row = (data.issues ?? []).find((item) => String(item?.id ?? '').trim() === issueId);
    if (!row) return { ok: false, code: 'NO_ISSUE' };
    if (String(row.status ?? '').trim().toUpperCase() !== 'PARKED') {
      return { ok: false, code: 'WAKE_STATE_CHANGED', status: row.status, issue: row };
    }
    // 分诊搁置（#326）与依赖搁置共用 PARKED：前者永远不归依赖唤醒管。
    if (String(row?.reviewTriage?.parkedReason ?? '').trim()) return { ok: false, code: 'WAKE_TRIAGE_PARKED', issue: row };
    const deps = normalizeDependsOn(row.dependsOn);
    if (!deps.length) return { ok: false, code: 'WAKE_NO_DEPS', issue: row };
    if (transition.depsFingerprint && transition.depsFingerprint !== deps.join(',')) {
      return { ok: false, code: 'WAKE_STALE', issue: row };
    }
    const now = new Date().toISOString();
    // #433：唤醒那一笔把「凭哪几个前置的哪个提交被唤醒」落成**可读**记录。
    // `wokeFor` 是 sha256 指纹（同一批前置只唤醒一次用），事后读不出「#1@<sha>」；
    // 而派单复用副本时要按这份事实判基座（`lib/concerto-worktree.js` 的 `reuseBaseCheck`）——
    // 唤醒即清边，这份事实不能跟着 `dependsOn` 一起消失，否则子会话又站在前置合并之前的树上开工。
    const byId = new Map((data.issues ?? []).map((it) => [String(it?.id ?? '').trim(), it]));
    const wokeDeps = deps.map((dep) => ({ id: dep, mergeCommit: String(byId.get(dep)?.mergeCommit ?? '').trim() }));
    const patch = want === 'wake'
      ? {
        id: issueId,
        status: 'READY',
        // 唤醒即清边（见函数头）：留着它 dispatch 会被压回 PARKED，唤醒标记随之作废 → 每 tick 空转。
        dependsOn: [],
        wokeAt: now,
        wokeDeps,
        // 幂等指纹：这一批前置的落地形态。前置被重开又合一次时指纹会变，看得出是第几次唤醒。
        wokeFor: String(transition.wokeFor ?? ''),
        waitingOn: { state: 'woken', why: '', at: now },
      }
      : {
        id: issueId,
        waitingOn: {
          state: 'blocked',
          why: String(transition.why ?? '').trim(),
          // 前置「真死路」与「台账数据不全」在 live 上要说不同的话（前者等人处理，后者是脏数据）。
          ...(String(transition.blockedKind ?? '').trim() ? { blockedKind: String(transition.blockedKind).trim() } : {}),
          at: now,
        },
      };
    return applyIssuePatch(data, patch, {
      dependsWake: true, keepReviewRounds: true, agent: transition.agent,
    });
  }, { ids: [issueId], agent: transition.agent });
  return res?.ok === false ? res : { ok: true, issue: res?.issue };
}

/**
 * 删掉一条「裸行」：本轮刚立起、还没人认领、也没人写进内容的 READY 行（#228）。
 *
 * 裸 = `status=READY` + `childId` 为空 + 没有 title/body/tags。三条同时满足才删：
 * - 并发首派时后到者也立过同一行，先到者可能已经把它领成 RUNNING+childId（删了就是删别人的现场）；
 * - `startNew` 读到无行 → 本轮立行 → 同一窗口里 submit 把 title/body 写进同一行 → 领取失败：
 *   内容字段一非空就不是裸行，自动不删（窄窗由这条判据自己堵住，不需要额外指纹）。
 * 判据按锁内最新快照算，返回的 `reason` 说明为什么没删。
 * @returns {Promise<{deleted:boolean, reason:string}>}
 */
export async function deleteBareIssue(repoRoot, id) {
  const key = String(id ?? '').trim();
  if (!key) throw new TypeError('deleteBareIssue: id 必填');
  return mutateLedger(repoRoot, (data) => {
    const list = data.issues ?? [];
    const index = list.findIndex((item) => String(item?.id) === key);
    if (index === -1) return { deleted: false, reason: 'missing' };
    const row = list[index];
    const bare = !String(row?.childId ?? '').trim()
      && String(row?.status ?? '').trim().toUpperCase() === 'READY'
      && !String(row?.title ?? '').trim()
      && !String(row?.body ?? '').trim()
      && !(Array.isArray(row?.tags) && row.tags.length);
    if (!bare) return { deleted: false, reason: 'not-bare' };
    list.splice(index, 1);
    return { deleted: true, reason: 'deleted' };
  }, { ids: [key] });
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
export async function appendProgress(repoRoot, id, text, opts = {}) {
  return mutateLedger(repoRoot, (data) => appendProgressOn(data, id, text), { ids: [String(id)], agent: opts.agent });
}

// ---------------------------------------------------------------------------
// 自检：node lib/concerto-store.js  （ponytail：一个能跑的最小检查，坏逻辑即失败）
// ---------------------------------------------------------------------------
async function demo() {
  const assert = (cond, msg) => { if (!cond) throw new Error(`demo failed: ${msg}`); };

  // IO：写到临时仓库根，读写一致
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'concerto-store-'));
  try {
    await upsertIssue(root, { id: '12', title: '修登录', repo: 'o/n', body: '...', folders: ['src\\auth', 'src/api/'] });
    await upsertIssue(root, { id: '12', status: 'DONE', report: '改好了' });
    const one = await getIssue(root, '12');
    assert(one.status === 'DONE' && one.report === '改好了' && one.title === '修登录', 'issue merge keeps fields');
    assert(one.folders.join(',') === 'src/auth,src/api', 'folders normalized on write');
    assert((await loadIssues(root)).issues.length === 1, 'no duplicate issue');
    // #163：两条 issue 各自成文件，meta 单独落盘。
    const entityDir = join(root, CONCERTO_DIR, ISSUES_DIR);
    assert(fs.existsSync(join(entityDir, ISSUES_META)), 'meta 单独落盘');
    await upsertIssue(root, { id: '13', title: '第二单' });
    assert(fs.existsSync(join(entityDir, '12.json')) && fs.existsSync(join(entityDir, '13.json')), '两条 issue 各自成文件');
    // queue 开关：默认关，开了随 meta 落盘，写 issue 不丢。
    assert((await loadQueue(root)) === false, 'queue default off');
    await saveQueue(root, true);
    assert((await loadQueue(root)) === true, 'queue persisted');
    await upsertIssue(root, { id: '14', title: '再加一单' });
    assert((await loadQueue(root)) === true, 'queue survives upsertIssue');
    const all = await loadIssues(root);
    assert(all.queue === true && all.issues.length === 3, 'wrapper roundtrip');
    // PR 模式：默认关，开了随 meta 落盘，写 issue 不丢。
    assert((await loadPrMode(root)) === false, 'prMode default off');
    await savePrMode(root, true);
    assert((await loadPrMode(root)) === true, 'prMode persisted');
    await upsertIssue(root, { id: '14b', title: '再来一单' });
    assert((await loadPrMode(root)) === true, 'prMode survives upsertIssue');
    assert((await loadIssues(root)).prMode === true, 'prMode wrapper roundtrip');
    // 状态集合：主链五态 + APPROVING + PLANNING/AUDITING 在册（#261 还原 8 值），未知状态仍不拦（宽松写入是刻意的）。
    assert(['READY', 'RUNNING', 'APPROVING', 'REVIEW', 'DONE', 'FAILED'].every((s) => STATUSES.includes(s)), 'core statuses listed');
    assert(['PLANNING', 'AUDITING', 'APPROVING'].every((s) => STATUSES.includes(s)), 'need-planning statuses listed');
    await upsertIssue(root, { id: '15', status: 'NOT_A_STATUS' });
    assert((await getIssue(root, '15')).status === 'NOT_A_STATUS', 'unknown status still writable');
    // progress：只追加、不动别的字段；超 20 条丢最旧；空 text 忽略。
    await upsertIssue(root, { id: '16', status: 'RUNNING', report: '原报告' });
    for (let i = 1; i <= 21; i += 1) await appendProgress(root, '16', `第 ${i} 步`);
    const pg = await getIssue(root, '16');
    assert(Array.isArray(pg.progress) && pg.progress.length === MAX_PROGRESS, `progress capped at ${MAX_PROGRESS}, got ${pg.progress?.length}`);
    assert(pg.progress[0].text === '第 2 步' && pg.progress.at(-1).text === '第 21 步', 'oldest progress dropped');
    assert(pg.status === 'RUNNING' && pg.report === '原报告', 'appendProgress leaves other fields untouched');
    await appendProgress(root, '16', '   ');
    assert((await getIssue(root, '16')).progress.length === MAX_PROGRESS, 'blank progress ignored');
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
    await upsertIssue(root, { id: '17', status: 'REVIEW', mergeCommit: 'abc123' });
    await upsertIssue(root, { id: '17', status: 'REVIEW' });
    assert((await getIssue(root, '17')).status === 'REVIEW', '合并窗口里的同态幂等写放行');
    assert((await upsertIssue(root, { id: '17', status: 'RUNNING' })).code === 'ISSUE_ALREADY_CLOSED', '已记 mergeCommit 的单不许回 RUNNING');
    await upsertIssue(root, { id: '17', status: 'DONE' });
    assert((await getIssue(root, '17')).status === 'DONE', '合并落地写 DONE 放行');
    // #258 七审：reopen 只是请求，锁内 prev 已结束且不可重做时照旧拒 ——
    // 快照说 FAILED（可重做）、锁内已被合并写成 DONE+mergeCommit，正是这条要挡的现场。
    const staleReopen = await upsertIssue(root, { id: '17', status: 'RUNNING' }, { reopen: true });
    assert(staleReopen.ok === false && staleReopen.code === 'ISSUE_ALREADY_CLOSED' && staleReopen.kept === 'DONE',
      '锁内已是 DONE+merged：reopen:true 也不再是越狱钥匙');
    const stillMerged = await getIssue(root, '17');
    assert(stillMerged.status === 'DONE' && stillMerged.mergeCommit === 'abc123', '被拒的那笔：状态与合并证据一字不动');
    // #258：中止单（DONE+abandoned）是「结束但未落地」—— 写入守卫认它、合并语义不认。
    await upsertIssue(root, { id: '18', status: 'DONE', closedReason: 'abandoned', closedReasonBy: 'lead', reason: '叫停' });
    const ab = await getIssue(root, '18');
    assert(isClosed(ab) === true && isLanded(ab) === false, '中止单：已结束、未落地');
    assert((await upsertIssue(root, { id: '18', status: 'REVIEW' })).code === 'ISSUE_ALREADY_CLOSED', '中止单不许被普通写翻成 REVIEW');
    await upsertIssue(root, { id: '18', status: 'READY' }, { reopen: true });
    const reopened = await getIssue(root, '18');
    assert(reopened.status === 'READY' && !reopened.closedReason && !reopened.reason, 'reopen 一笔清掉关单理由（不许留 READY+abandoned）');
    // FAILED 同样是结束：普通写翻不回来，重做入口显式 reopen。
    await upsertIssue(root, { id: '19', status: 'FAILED', closedReason: 'failed', reason: '测试没跑过' });
    assert((await upsertIssue(root, { id: '19', status: 'RUNNING' })).code === 'ISSUE_ALREADY_CLOSED', 'FAILED 不许被普通写翻成 RUNNING');
    await upsertIssue(root, { id: '19', status: 'RUNNING' }, { reopen: true });
    const redone = await getIssue(root, '19');
    assert(redone.status === 'RUNNING' && !redone.closedReason && !redone.reason, '重做入口 reopen 一并清掉 failed 理由');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  console.log('concerto-store: demo OK');
}

// 仅在直接执行时跑 demo（被 import 时不跑）。
if (process.argv[1] && normalize(process.argv[1]).endsWith('concerto-store.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
