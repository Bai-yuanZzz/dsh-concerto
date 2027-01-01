/**
 * 子会话身份登记表 + `write_scope` 硬化（Concerto版）。
 *
 * 两件事共用一个模块，因为它们服务同一个问题：**「这次工具调用是谁在打、他有权写哪里」**。
 *
 * ## 为什么要 `write_scope` 硬化
 *
 * `write_scope` 在改造前是**装饰性的** —— 只在 `novel_task` 的参数说明、任务的字段、
 * 以及给人看的回执里出现，全库没有任何一处**检查**它。于是三个并行的写作 Agent 各自
 * 「允许写 `正文/第05章.md`」时，谁后写谁赢，而账本上三笔都显示成功：并行出多版本会
 * 静默互相覆盖。
 *
 * 硬化用**登记表**而不是 `tools.restrict()`：`restrict` 只能按**工具名**过滤
 * （`dsh-tools/lib/index.js:2895`），不能按参数里的**路径**过滤；而且它只过滤该作用域
 * 继承来的工具，本层注册的不在其列。所以只能在 `guard` 里按「这次调用的目标路径」判。
 *
 * ## 为什么登记表按 sessionId 存
 *
 * guard 拿到的是 `exec.agent`，从它能稳定取到的是 `agent.session.header.id`。
 * 登记表把「派单时决定的 write_scope」与「运行期的写入目标」连起来，结算时清掉。
 *
 * ## 共享的前提（改错会静默失效）
 *
 * `lib/index.js`（主插件，写登记表）与 `lib/editor-guard.js`（预设子插件，读登记表）
 * 必须 `import` **同一个** `./session-roles.js`。ESM 按解析后的绝对路径缓存模块实例，
 * 同一 Node 进程内两边拿到的是**同一个 Map**；把实现复制一份、或改其中一边的路径，
 * 硬化就会静默失效（写入不再被拦，但也没有任何报错）。
 *
 * 硬约束：本文件不要加 `export default`（cordis 的 `unwrapExports` 会取 `exports.default`）。
 */

import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
// #157：跨进程互斥与原子替换只有一份实现（本模块不再自带 errno 猜测与锁重试预算）。
import { withFileLock, writeFileAtomic } from './fs-lock.js';
// #233：用户级落盘根 `~/.dsh/coordinate` 只由 `lib/coordinate-home.js` 唯一解析（`coordinateHome()` 每次调用求值）；本模块不再自己算路径。
import { assertNotTestProductionWrite, coordinateFile, coordinateHome, isProductionCoordinateDir, isTestProcess } from './coordinate-home.js';
// #360：路径归属/相对路径一律走 `path-canonical` —— 台账里 C: 形态的副本与会话 cwd 的 D: 形态是同一份。
import { canonicalKey, relativeUnder } from './path-canonical.js';
// 子进程探针只拿得到本模块（`test/marks-path-guard.test.mjs`），出口转一手方便断言落点。
export { coordinateHome } from './coordinate-home.js';

/** 会写文件、且目标路径能静态取到的工具 → 从参数里取路径的键。 */
const PATH_TOOLS = Object.freeze({
  write: 'file_path',
  edit: 'file_path',
});

/** 记忆白名单的前缀（记忆文件是主编唯一被允许自己写的东西）。仅 demo 自测用，生产未引用。 */
export const EDITOR_MEMORY_DIR = '/.Concerto/editor/';

/** sessionId → { role, writeScope, taskId, label, parentId, at }。进程内快表；落盘副本见 marksFile()。 */
const MARKS = new Map();

/**
 * 登记表的**落盘副本**。放在用户级目录而不是工作区里，因为读侧（writeScopeReason / markOf）
 * 只拿得到 sessionId，拿不到工作区根；childId 本身全局唯一（`cs-<issue>-<时间戳>`），
 * 一份文件够用。不落盘的话 DSH 重启后 MARKS 为空 → 子 Agent 的 role 全丢，
 * 按角色过滤的规则（concerto-rules）与 writeScopeReason 的身份判断会静默失效。
 */
/**
 * 落盘副本的路径。**每次调用求值**（#233）：过去这里是模块顶层的
 * `process.env.DSH_COORDINATE_DIR || join(homedir(), …)`，一旦库模块先于测试 helper
 * 求值，env 覆盖就永远不生效，写点直接落到真实 `~/.dsh`。
 *
 * 路径解析集中在 `lib/coordinate-home.js`；测试用 `DSH_COORDINATE_DIR` 把它挪进临时目录。
 */
function marksFile() {
  return coordinateFile('marks.json');
}

/** 拒绝写生产路径的错误码（调用方的 catch 只放行普通 IO 失败，见 persistMark）。 */
const PRODUCTION_WRITE_REFUSED = 'PRODUCTION_WRITE_REFUSED';

/**
 * 整表写不进去（写/换名失败，重试一次仍失败）。
 *
 * 过去这类失败被 `warnDropped` 吞成「成功」，于是子会话已经建出、盘上却一条登记都没有，
 * 日志里也只有一行告警（#175 I3）。现在它是真错误：调用方要么转结构化回执（markChild），
 * 要么如实上抛（结算墓碑连 append 都失败）。
 *
 * 文案不许断言「本次没落盘」：Win32 上 rename 报 EPERM 时目标可能已经被替换（设计 §10.5），
 * 只能说是「大概率」。
 */
const MARKS_PERSIST_FAILED = 'MARKS_PERSIST_FAILED';

/**
 * 结算墓碑 / 未完成登记的 append-only 通道（#175，设计 §5 E3′）。
 *
 * `runtime/settled-<executor>.jsonl` 与 `runtime/incomplete-<executor>.jsonl`：
 * 单行 JSON append，不进整表读改写、不共用 `marks.json` 的目录锁，所以「整表写不了」时
 * 它仍可能写得进去。墓碑只增不减、无删除接口：`settled:true` 作为覆盖层压在 marks 之上，
 * 命中即拒绝复用（复用的判据在别处，这里只负责读得出来）。
 *
 * 压缩器不在本单：将来只允许手动脚本 `scripts/settled-compact.mjs`，代码/心跳/CI 里
 * 不得出现任何自动调用路径。
 */
export const EXECUTOR_LABEL = String(process.env.CS_EXECUTOR ?? '').trim() || 'dsh';

/** 落盘通道目录（不建在 marks 的锁里，见上）。 */
export function runtimeDir() {
  return join(coordinateHome(), 'runtime');
}

function channelName(prefix, executor) {
  const label = String(executor ?? EXECUTOR_LABEL).trim().replace(/[^A-Za-z0-9_.-]/g, '_') || 'dsh';
  return join(runtimeDir(), `${prefix}-${label}.jsonl`);
}

/** 该执行器的结算墓碑文件（`settled:true` 记录）。 */
export function settledTombstonePath(executor) {
  return channelName('settled', executor);
}

/** 该执行器的「登记未落」最小登记文件（`registration:"incomplete"` 记录）。 */
export function incompleteRegistrationPath(executor) {
  return channelName('incomplete', executor);
}

/** #218：adopt 接管无主登记的审计流水（`runtime/adopted-<executor>.jsonl`）。 */
export function unmarkAdoptionPath(executor) {
  return channelName('adopted', executor);
}

/**
 * 记一条「adopt 接管并删除无主登记」（#218）：键、时间、调用方会话。
 *
 * `adopt` 是唯一能删「自身判不出归属」的键的通道（`assertMarkOwnership` 的 UNKNOWN 分支），
 * 所以每一笔都得留痕；走 append-only 通道，不进 `marks.json` 的目录锁。
 */
export function appendUnmarkAdoption(record = {}) {
  const key = String(record.key ?? '').trim();
  if (!key) throw new Error('adopt 审计流水缺少 key');
  const entry = {
    key,
    by: String(record.by ?? '').trim(),
    issue: String(record.issue ?? '').trim(),
    at: String(record.at ?? '').trim() || new Date().toISOString(),
  };
  appendRuntimeLine(unmarkAdoptionPath(record.executor), entry);
  return entry;
}

function appendRuntimeLine(file, record) {
  // #236：runtime 通道同样落在用户级目录，裸 `node --test` 会写到真实 ~/.dsh（marks 的闸不管它）。
  assertNotTestProductionWrite(file);
  mkdirSync(runtimeDir(), { recursive: true });
  appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
}

/**
 * #423：外部宿主（hub 的 OPS 面）每次调 op 的审计流水（`runtime/ops-<YYYY-MM-DD>.jsonl`，按日切）。
 *
 * 为什么单独一条流水、而不是往台账字段里塞：台账的留痕点普遍带
 * `role === 'unknown' → 不记` 的守卫（`writeScopeIdentityOf` 见 `lib/concerto-review-identity.js:131-139`），
 * 只给 name 的调用方会被静默丢掉 —— 传进上下文不等于留痕。流水点只此一处（`recordOpsCall`
 * 见 `lib/mcp.js`，由 hub 的 OPS wrapper 出口 `lib/concerto-hub.js` 调；**不在 `createHeadlessRun` 里**，
 * 前置拒绝走不到 run），且不参与任何判定闸。
 */
export function opsAuditPath(day) {
  const given = String(day ?? '').trim();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(given) ? given : new Date().toISOString().slice(0, 10);
  return join(runtimeDir(), `ops-${date}.jsonl`);
}

/** 记一条外部宿主的 OPS 调用。字段由本函数写死（调用方不能覆盖或追加）；没有 actor 不记。 */
export function appendOpsAudit(record = {}) {
  const actor = String(record.actor ?? '').trim();
  if (!actor) throw new Error('OPS 审计流水缺少 actor');
  const ts = String(record.ts ?? '').trim() || new Date().toISOString();
  const entry = {
    ts,
    op: String(record.op ?? '').trim(),
    actor,
    work: String(record.work ?? '').trim(),
    ok: record.ok !== false,
    code: String(record.code ?? '').trim() || null,
    // 目标单／条目标识（set/cancel/unmark/regress…）。没有目标的 op 恒为 null 而不是省掉键：
    // 字段集稳定才 grep 得动「这个主体动过哪些单」。
    target: String(record.target ?? '').trim() || null,
    // #473 A2b：与台账对账的写审计字段（读 op 或无台账活动时为 null）。
    revisionBefore: Number.isSafeInteger(record.revisionBefore) ? record.revisionBefore : null,
    revisionAfter: Number.isSafeInteger(record.revisionAfter) ? record.revisionAfter : null,
    writer: String(record.writer ?? '').trim() || null,
    idempotencyKey: String(record.idempotencyKey ?? '').trim() || null,
    replayed: record.replayed === true,
    // #473 复审：这一笔实际落盘次数（每次 mutateLedger 计数），对账用它当 expected。
    writes: Number.isSafeInteger(record.writes) && record.writes >= 0 ? record.writes : null,
    revisionUnknown: record.revisionUnknown === true,
  };
  appendRuntimeLine(opsAuditPath(entry.ts.slice(0, 10)), entry);
  return entry;
}

/**
 * #473 §三 8：OPS 审计流水与台账的对账（design §三 8 口径 v2）。
 * - 只对「写 op」（带 revisionBefore/revisionAfter 且 writer 非空）检查；
 * - `revisionUnknown` 或取不到 revision 的条目跳过（判不了不等于对得上，也不硬算 0）；
 * - 增量 === entry.writes（这一笔实际落盘次数，多段写/引擎转发/重放都按真实计数）；
 * - 不符的逐条报出具体 op（「日志有、台账没有」就是这里抓到）。
 */
export function reconcileOpsAudit(entries = []) {
  const problems = [];
  let checked = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || !entry.writer) continue;
    if (entry.revisionUnknown === true) continue;
    if (!Number.isSafeInteger(entry.revisionBefore) || !Number.isSafeInteger(entry.revisionAfter)) continue;
    if (!Number.isSafeInteger(entry.writes)) continue;
    checked += 1;
    const delta = entry.revisionAfter - entry.revisionBefore;
    const expected = entry.writes;
    if (delta !== expected) {
      problems.push({
        op: String(entry.op ?? ''),
        ts: entry.ts ?? null,
        actor: entry.actor ?? null,
        target: entry.target ?? null,
        revisionBefore: entry.revisionBefore,
        revisionAfter: entry.revisionAfter,
        delta,
        expected,
        writer: entry.writer,
        replayed: entry.replayed === true,
      });
    }
  }
  return { ok: problems.length === 0, checked, problems };
}

/**
 * 写一条结算墓碑。**不许降级成「尽力而为」**：抹除失败本来就已经是一次存储层异常，
 * 覆盖层再写不进去就等于什么都没留下 —— 按 `MARKS_PERSIST_FAILED` 上抛，让调用方
 * 把它摆到回执与观测日志里。
 */
export function appendSettledTombstone(childId, info = {}) {
  const id = String(childId ?? '').trim();
  if (!id) throw new Error('结算墓碑缺少 childId');
  const file = settledTombstonePath(info.executor);
  // #490：换代墓碑还要带 kind/rotatedTo/rotationId/role/watermark/objectives/operator —— 基础字段由这里定，
  // 其余扩展字段原样随记录落盘（读侧只认 childId+settled，多字段不影响语义）。
  const extra = Object.fromEntries(
    Object.entries(info ?? {}).filter(([key]) => !['executor', 'childId', 'settled', 'issue', 'at', 'forced'].includes(key)),
  );
  const record = {
    childId: id,
    settled: true,
    issue: String(info.issue ?? '').trim(),
    at: typeof info.at === 'string' && info.at ? info.at : new Date().toISOString(),
    // #174：强制接管（rebind:true）时留这一位 —— 读侧只认 childId+settled，多一个字段不影响语义。
    ...(info.forced === true ? { forced: true } : {}),
    ...extra,
  };
  try {
    appendRuntimeLine(file, record);
  } catch (error) {
    const failed = new Error(`结算墓碑写入失败（${file}）：${error?.message ?? error}。连 append 通道都写不了 = 存储层全局失效，`
      + '这次结算的会话键只能等人工核对。');
    failed.code = MARKS_PERSIST_FAILED;
    failed.reason = String(error?.code ?? '');
    throw failed;
  }
  tombCache.signature = null;   // 本进程立刻读得到（跨进程靠 size/mtime 变化）
  return record;
}

/** 墓碑读取缓存：append 只增，按「文件列表 + size/mtime」判有没有变，避免每次 markOf 都重读全量。 */
const tombCache = { signature: null, ids: new Set() };

function tombstoneFiles() {
  try {
    return readdirSync(runtimeDir())
      .filter((name) => /^settled-.*\.jsonl$/.test(name))
      .map((name) => join(runtimeDir(), name));
  } catch {
    return [];   // 目录还没建 = 没有墓碑
  }
}

/** 合并所有执行器的墓碑（设计：读取侧合并 marks + tombstones）。 */
export function readTombstones() {
  const files = tombstoneFiles();
  const signature = files.map((file) => {
    try {
      const s = statSync(file);
      return `${file}:${s.size}:${s.mtimeMs}`;
    } catch {
      return `${file}:?`;
    }
  }).join('|');
  if (tombCache.signature === signature) return new Set(tombCache.ids);
  const ids = new Set();
  for (const file of files) {
    let text = '';
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (record?.settled === true && record?.childId) ids.add(String(record.childId));
      } catch {
        /* 半行（并发 append 撕裂）/ 手工改坏：跳过，不让墓碑文件把读路径弄挂 */
      }
    }
  }
  tombCache.signature = signature;
  tombCache.ids = ids;
  return new Set(ids);
}

/** 这个会话键是否已经结算（墓碑命中 ⇒ 覆盖层优先，调用方必须拒绝复用）。 */
export function isTombstoned(childId) {
  const id = String(childId ?? '').trim();
  return Boolean(id) && readTombstones().has(id);
}

function incompleteFiles() {
  try {
    return readdirSync(runtimeDir())
      .filter((name) => /^incomplete-.*\.jsonl$/.test(name))
      .map((name) => join(runtimeDir(), name));
  } catch {
    return [];
  }
}

/**
 * 读「登记未落」的最小登记气泡（#175 I3）：marks.json 写不动时 markChild 只留下这些行。
 * 复用/对账要把它们当**孤儿**看：那个 childId 后面真有一个已建出的会话，只是整表里没有它。
 */
export function readIncompleteRegistrations() {
  const out = new Map();
  for (const file of incompleteFiles()) {
    let text = '';
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        const id = String(record?.childId ?? '').trim();
        if (id && record?.registration === 'incomplete') out.set(id, record);
      } catch {
        /* 半行跳过，和墓碑同一条读路径纪律 */
      }
    }
  }
  return out;
}

/**
 * 硬闸：测试上下文里写「解析出的生产路径」直接 throw。
 *
 * 为什么在这里而不是文档：`clearMarks()` 与 `markChild()` 都直接落盘，测试里一个
 * `clearMarks()` 就把生产的 `marks.json` 抹成 `{}`（实测 2026-12-07 18:47 跑全量测试后
 * 只剩当次新写的一条）。只在写盘那一刻判，不在模块顶层 throw —— 只读路径（冷恢复读）
 * 照常可用，生产进程不受影响。
 *
 * 「是不是测试进程」不在这里自己判（#243）：那时这里只认 `NODE_TEST_CONTEXT` 与
 * `DSH_TEST_GUARD` 两条信号，而 `node --test-isolation=none --test x.mjs` 两条都不设
 * （本机 v24.22.1 实测），于是 `updateMarksFile(() => ({}))` 一次整表写回就把真实
 * `~/.dsh/coordinate/marks.json` 抹成 `{}`。判据只许有一份 —— 直接用 `isTestProcess()`
 * （#236 已补第三条信号：`--test*` 落在 argv/execArgv）。
 */
function assertNotProductionWrite() {
  const testing = isTestProcess();
  // 判据只看「解析出的落盘目录是不是生产目录」，不看是否注入过：显式把
  // DSH_COORDINATE_DIR 设成生产路径同样是写生产，测试上下文里一律拒。
  // 比较走 `samePath`（resolve + 归一化），`a/../b`、大小写、尾斜杠都不该把生产路径放过去。
  if (testing && isProductionCoordinateDir()) {
    const error = new Error(
      `拒绝写生产路径：${marksFile()}。测试请先设 DSH_COORDINATE_DIR 指向临时目录`
      + '（用 test/helpers/coordinate-home.mjs 作为第一个 import）。',
    );
    error.code = PRODUCTION_WRITE_REFUSED;
    throw error;
  }
}

/**
 * 无条件拒写生产路径（#151）：`clearMarks()` 是「抹掉整张表」的破坏性操作，
 * 不管在不在测试上下文都不该落到生产 `marks.json` 上 —— 手跑 `node lib/session-roles.js`
 * 的自检过去第一步就 `clearMarks()`，等于把真实登记抹成 `{}`。
 * 普通 `markChild` / `unmarkChild` 不走这里：生产进程本来就要写这张表。
 */
function assertNotProductionPath() {
  if (isProductionCoordinateDir()) {
    const error = new Error(
      `拒绝抹除生产登记表：${marksFile()}。clearMarks() 只用于测试，请把 DSH_COORDINATE_DIR 指向临时目录。`,
    );
    error.code = PRODUCTION_WRITE_REFUSED;
    throw error;
  }
}

/** 落盘副本（tmp + rename + **读回校验**，实现见 `lib/fs-lock.js`）。写盘前必过生产路径闸。 */
function writeMarksFile(all) {
  assertNotProductionWrite();
  writeFileAtomic(marksFile(), JSON.stringify(all, null, 2));
}

/** 未提交类写失败的退避（ms）：满载下 20–50ms 足够躲开 rename 窗口的瞬时伪失败（#170）。 */
const WRITE_RETRY_MS = 25;
const sleepSync = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** 未提交类写失败重试一次仍失败：抛，不许按「已写」返回（#170）。 */
function marksPersistFailed(error) {
  // writeFileAtomic 把 errno 收进 reason（`ENOSPC: no space left on device, write（file）`），
  // code 统一是 FS_WRITE_FAILED —— 归因要看 reason，别只回一个笼统码。
  const detail = error?.reason ?? error?.code ?? String(error);
  // 措辞按「大概率」而不是「肯定」(#175)：提交点之前的失败到这里确实没写成，但盘上状态只有
  // 一次成功读回才算确认；说死会让人跳过复核。
  const wrapped = new Error(`marks.json 大概率未落盘（MARKS_PERSIST_FAILED）：`
    + `未提交类写失败，重试一次仍没写成（重试后 ${error?.code ?? 'ERROR'}：${detail}；${marksFile()}）。`
    + '不要按「已登记」处理：重跑这次写口可纠正。');
  wrapped.code = 'MARKS_PERSIST_FAILED';
  wrapped.original = error;
  return wrapped;
}

/**
 * 落盘 + 一次退避重试（#170）。返回值交给上层判断「盘上到底有没有」：
 *   - 写成 → `{ persisted: true, verified: true }`；
 *   - rename 已成功但读回没确认 → `{ persisted: true, verified: false }`（盘上是本次字节，
 *     抛错会让调用方以为没写，所以记告警后按成功返回）；
 *   - 未提交类失败 → 退避 `WRITE_RETRY_MS` 重试一次，仍失败抛 `MARKS_PERSIST_FAILED`；
 *   - 读回字节不等 → 盘上是别人的字节，重试只再撞一次，按 `MARKS_WRITE_CONFLICT` 抛（#158 语义不变）。
 */
function writeMarksFileWithRetry(next) {
  let lastError;
  for (let attempt = 0; attempt <= 1; attempt += 1) {
    if (attempt > 0) sleepSync(WRITE_RETRY_MS);   // 只给「未提交」类一次机会：瞬时伪失败
    try {
      writeMarksFile(next);
      return { persisted: true, verified: true };
    } catch (error) {
      if (error?.code === PRODUCTION_WRITE_REFUSED) throw error;
      if (error?.readbackMismatch) {
        // 盘上已经是别人的字节：按并发冲突处理，本次改动不重放（#158 回归钉的那条）。
        const conflict = new Error(`marks.json 读回校验失败：盘上内容不是本次写的字节（${marksFile()}），按并发冲突处理，本次改动不重放。`);
        conflict.code = 'MARKS_WRITE_CONFLICT';
        conflict.reason = error.reason;
        // 标记要跟着翻出来（#179 复审）：上层判「冲突 / 已提交未复核」看的是这两个结构化标记，
        // 换成冲突码时把它丢掉，判据就又退化成匹配文案了。
        conflict.readbackMismatch = true;
        conflict.cause = error;
        throw conflict;
      }
      if (error?.verifyFailed) {
        // 提交点已过（rename 成功）：盘上是本次字节，只是读不回来 —— 记告警，交底「未校验」。
        warnDropped(error, '写盘未校验');
        return { persisted: true, verified: false };
      }
      lastError = error;   // 未提交：可能只是瞬时失败，退避后重试一次
    }
  }
  throw marksPersistFailed(lastError);
}

/**
 * 落盘条目保留多久 —— **只作清理的宽限期**，不再是「这条登记还算不算数」（#196）。
 *
 * 它曾经挂在两条路径上：`updateMarksFile` 每次写盘按 `at` 删过期键，`unmarkChild` /
 * `unmarkChildren` 把「过期」当「没有归属」放行。于是「记多久」这条策略决定了「现在能不能
 * 操作」：注册一个新会话会顺手删掉 25h 前登记的活写者（#191 的闸一上线就变成功能失败），
 * 而别单能抹掉别人过期的登记。现在过期只影响**清理**，且清理还要另有一条判死证据。
 */
const MARK_TTL_MS = 24 * 60 * 60 * 1000;

/** 跨过宽限期了吗（#196 起只给清理用：不参与写盘、不参与归属判定）。 */
function isExpiredMark(raw, now = Date.now()) {
  const t = Date.parse(String(raw?.at ?? ''));
  return Number.isFinite(t) && now - t > MARK_TTL_MS;
}

/**
 * 宽松读：读失败一律当空表 + 告警。**只给只读查询路径用**（loadMark / diskMark / 冷恢复）：
 * 不能因为盘坏就把派单卡死。
 *
 * 写路径（updateMarksFile）不许用它 —— 「读失败」与「确实是空表」在这里同样是 `{}`，
 * CAS 会拿一张假基准做复核并通过，然后整表覆盖掉别人的键（#167）。
 * 写路径用 `readMarksFileStrict()`。
 */
function readMarksFile() {
  try {
    return parseMarksText(readFileSync(marksFile(), 'utf8'));
  } catch (error) {
    // 文件不存在是正常的；其余（解析失败 / 读被占用）当空表会让本次写入**整表覆盖**掉别人的键，
    // 所以必须可见（默认告警，`CS_MARKS_QUIET=1` 才静音），别让它变成静默数据丢失。
    if (error?.code !== 'ENOENT') warnDropped(error, '读取');
    return {};
  }
}

function parseMarksText(text) {
  const data = JSON.parse(text.replace(/^\uFEFF/, ''));
  return data && typeof data === 'object' ? data : {};
}

/**
 * 严格读（#167）：ENOENT → `{}`（真空表，合法）；**其它任何失败 → 抛 `MARKS_READ_FAILED`**。
 *
 * 这是写路径的唯一读取来源，让「读不到」在类型上与「空表」区分开：抛错 → 整笔写中止、不落盘，
 * 而不是拿 `{}` 当基准把别人的登记整表覆盖掉。
 *
 * 解析失败（半截 JSON 之类崩溃残留）只**复制**一份 `marks.json.bad-<ts>` 留档、原文件留在原位，
 * 然后**直接抛**（#171）：留档是证据，不是继续写的许可。过去「改名留档 + 按空表继续写」会把
 * 活表写成只剩本次新键；而改名发生在本次写提交之前，改完名后 mutator 抛错 / 写盘失败 / 进程崩，
 * 活表就变成「文件不存在」—— 下一条写读到 ENOENT，按合法空表继续，损坏点升级成「全表消失」，
 * 唯一真相只剩 .bad 里那一份，还没人知道要合并回来。
 *
 * 留档是写路径的副作用，过 `assertNotProductionWrite` 那道闸（测试里不许改生产文件）。
 * `opts.failOnArchive`（#244 删除/扫描路径）：判不了就不留档，直接抛。
 */
function readMarksFileStrict(opts = {}) {
  let text;
  try {
    text = readFileSync(marksFile(), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return {};   // 真空表：首写正常路径
    throw marksReadFailed(error);
  }
  try {
    return parseMarksText(text);
  } catch (error) {
    // 只有解析失败才留档：读被占用/权限这类失败复制也救不回来，上面已直接抛。
    if (!(error instanceof SyntaxError)) throw marksReadFailed(error);
    if (opts.failOnArchive) throw marksReadFailed(error);
    let archive;
    try {
      archive = archiveBadMarksFile(text);
    } catch (archiveError) {
      throw marksReadFailed(error, undefined, `；坏文件留档也失败（${archiveError?.message ?? archiveError}）`);
    }
    throw marksReadFailed(error, archive);
  }
}

/**
 * 坏文件留档（#171）：**复制**一份 `<file>.bad-<ts>`，原文件留在原位。
 *
 * 不用 `renameSync`：改名发生在本次写提交之前，改完名后 mutator 抛错 / 写盘失败 / 进程崩，
 * 活表就变成「不存在」—— 下一条写读到 ENOENT，按合法空表继续写，全表静默消失。
 * 同一份坏内容已经留过档（别的进程/上一次写刚复制过）时复用那份，不每写一次就复制一份。
 */
function archiveBadMarksFile(text) {
  assertNotProductionWrite();
  try {
    for (const name of readdirSync(coordinateHome())) {
      if (!name.startsWith('marks.json.bad-')) continue;
      const path = coordinateFile(name);
      try {
        if (readFileSync(path, 'utf8') === text) return path;
      } catch { /* 读不动这份旧存档：当作不可复用 */ }
    }
  } catch { /* 落盘目录都读不动：交给下面 copyFileSync 报错 */ }
  const archive = `${marksFile()}.bad-${Date.now()}`;
  copyFileSync(marksFile(), archive);
  return archive;
}

function marksReadFailed(error, archive, extra) {
  const failure = new Error(`marks.json 读取失败（${marksFile()}）：${error?.message ?? error}`
    + `${archive ? `；坏文件已复制留档 ${archive}（原文件未改动）` : ''}`
    + `${extra ?? ''}`
    + `${marksPathIsDirectory(error) ? '。这个路径是个目录 —— 多半是测试/脚本把 marks.json 建成了目录（测试污染），删掉该目录后重试' : ''}`
    + '。读不到就不写，本次改动已中止，不落盘。');
  failure.code = 'MARKS_READ_FAILED';
  failure.cause = error;
  failure.causeCode = error?.code;
  failure.archive = archive;
  return failure;
}

/**
 * #246：失败是不是「这个路径其实是个目录」（EISDIR）。只给错误文案加专属提示，
 * **不改变**「读不到就不写」的语义（#167/#170/#243 的保护）。测试夹具把共享落盘根的
 * `marks.json` 建成目录时，用户过去只能看到裸 `EISDIR: illegal operation on a directory, read`。
 */
function marksPathIsDirectory(error) {
  if (error?.code === 'EISDIR') return true;
  try {
    return statSync(marksFile()).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 落盘条目的统一形状（loadMark / diskMark 共用）。老条目缺的字段给空值。
 *
 * **这个白名单必须覆盖 `markChild` 写的每个字段**（写侧 ⊆ 读侧）：它是「磁盘 → 内存」的
 * 唯一形状，漏一个字段，那条值就只在本进程内有效 —— 插件一重载、或换一个进程读盘，
 * 读它的护栏静默退化回旧行为（#402 返工现场：漏了 `settledAt`，于是三处「已结算」判定
 * 冷加载后全部失效）。补字段时连 `markChild` 一起看，别只改一处。
 *
 * 故意不在表里的：`at`（由 `persistMark` 每次写盘时现生成）；
 * `registration`/`persisted`/`verified`/`registrationError`（#175 的结构化回执，只描述
 * 「这一次整表没写成」的进程内现状，落盘没有意义）。
 */
function normalizeMark(raw) {
  return {
    role: String(raw.role ?? '').trim(),
    writeScope: Array.isArray(raw.writeScope) ? raw.writeScope.map((item) => String(item)) : [],
    taskId: raw.taskId === undefined || raw.taskId === null ? '' : String(raw.taskId),
    label: String(raw.label ?? '').trim(),
    parentId: raw.parentId === undefined || raw.parentId === null ? '' : String(raw.parentId),
    worktree: String(raw.worktree ?? '').trim(),
    scratch: String(raw.scratch ?? '').trim(),
    // 这次登记属于哪张单。老登记没有这个字段，靠 label（`issue:148`）回推，见 issueIdOf。
    issue: String(raw.issue ?? '').trim(),
    // 仓库根（归一化绝对路径小写）：单号按仓库独立编号，跨仓同号不是同一张单。
    repo: String(raw.repo ?? '').trim(),
    // #191：'typed' = 采纳的外部会话（名字不是身份）。老登记没有这个字段 → host，与 markChild 同口径。
    provenance: String(raw.provenance ?? '').trim() === 'typed' ? 'typed' : 'host',
    // #402：结算留档时间（元角色结算后登记不抹除，改盖这个戳）。所有「已结算」判定都读它。
    settledAt: String(raw.settledAt ?? '').trim(),
  };
}

/** 落盘锁路径：跨进程互斥（#151）。与 marks.json 同目录，`fs-lock` 在此建**锁目录**（`EEXIST` = 被占）。 */
function marksLock() {
  return `${marksFile()}.lock`;
}

/**
 * 读-合并-写（#151）：跨进程锁 + 写前重读 + 逐键 CAS。
 *
 * 根源不是「各自 clear 再写」，而是**写盘这一步没有互斥、也不核对盘上现状**：
 * 多个进程（主 Agent、各子会话、审校）共用一份 `marks.json`，A 读到快照、B 在窗口里
 * 写进自己的键，A 再整表落盘就把 B 的键冲掉了 —— 双方都以为写成功。
 *
 * 做法：
 *   1. 拿用户级落盘根 `~/.dsh/coordinate` 下的 `marks.json.lock`（`fs-lock` 的**锁目录**，`EEXIST` = 被占，finally 必删；
 *      整条登记链是同步 API，所以走 `sync: true`）；
 *   2. 锁内**严格重读盘**当基准（`base`，读不到就抛 `MARKS_READ_FAILED`，不拿假空表当基准 —— #167），
 *      `mutator(base)` 返回要落的下一张表；
 *   3. 落盘前再读一次现状（`current`）：本次没动过的键逐个比对 base，值变了、
 *      或 base 里没有而盘上冒出来（`lost` 收紧的语义）→ 抛 `MARKS_WRITE_CONFLICT`；
 *   4. 落盘走 `writeFileAtomic`（tmp + rename + **读回校验**，全仓唯一一份）——
 *      校验已经保证「盘上就是本次写的字节」，这里不再逐键复读；
 *      **未提交**类失败（ENOSPC/EACCES/EBUSY/EPERM…）先退避重试一次，仍失败抛
 *      `MARKS_PERSIST_FAILED`（#170：写失败曾被当成可放弃的告警，键只活在内存，
 *      下次写的 base 从盘上读，这个键就永远消失了）。
 *      分诊收在 `writeMarksFileWithRetry`：读回字节不等 → `MARKS_WRITE_CONFLICT`；已提交未确认
 *      → 软成功 `{persisted:true, verified:false}`（#179 复审裁定：这个条件只留这一套语义）。
 *
 * `mutator` 只跑一次：冲突直接抛，不重放 —— 重放一个有副作用的 mutator 可能写两遍。
 * 闸拒绝/锁超时/冲突/落盘失败必须抛；只有「已提交但没确认」（`persisted:true, verified:false`）
 * 记告警并由返回值交底（`CS_MARKS_QUIET=1` 才静音，#162）。
 *
 * @returns `{ persisted: boolean, verified: boolean }` —— `verified:false` 表示 rename 已成功、
 *   读回没确认，盘上大概率是本次字节，但调用方可以据此再读一次核对。
 *
 * 它是**唯一落盘出口**：`writeMarksFile` 只给这里用。导出是为了让测试能钉住「写前重读」
 * 与「冲突不重放」（`test/marks-concurrency.test.mjs`）；业务代码请用 markChild / unmarkChild / unmarkChildren / clearMarks。
 */
export function updateMarksFile(mutator, opts) {
  assertNotProductionWrite();
  return withFileLock(marksLock(), () => {
    const base = readMarksFileStrict(opts?.read);
    const next = mutator({ ...base });
    if (!next || typeof next !== 'object') throw new Error('marks.json 写盘 mutator 必须返回对象');
    // #196：写盘路径**不做任何基于时间的删除**。过去这里遍历 next 删过期键，于是「注册一个新
    // 会话」会顺手删掉别人 25h 前登记的活写者（at 只在重写登记时刷新，长跑会话不会被续期）。
    // 清理改由 sweepSettledMarks() 显式触发，且必须有结算墓碑当判死证据（见该函数）。
    const changed = new Set();
    for (const key of new Set([...Object.keys(base), ...Object.keys(next)])) {
      if (JSON.stringify(base[key]) !== JSON.stringify(next[key])) changed.add(key);
    }
    // 写前一刻再看现状：锁在的正常路径上不该有差异；有差异说明有人绕过锁写了。
    const current = readMarksFileStrict(opts?.read);
    const conflicts = [];
    for (const key of new Set([...Object.keys(base), ...Object.keys(current)])) {
      if (changed.has(key)) continue;
      if (JSON.stringify(base[key]) !== JSON.stringify(current[key])) conflicts.push(key);
    }
    if (conflicts.length) {
      const error = new Error(`marks.json 写前复核冲突：${marksFile()} 的这些键在本次快照之后被别路改过（${conflicts.join('、')}），`
        + '不重放本次改动。');
      error.code = 'MARKS_WRITE_CONFLICT';
      error.keys = conflicts;
      throw error;
    }
    // 写盘三支（重试一次 / 已提交未校验 / 读回冲突）收在 writeMarksFileWithRetry 里（#170）：
    // 同一份分诊只留一处，别在这里再写一遍。
    return writeMarksFileWithRetry(next);
  }, { sync: true, code: 'MARKS_LOCK_TIMEOUT' });
}

/**
 * 落盘静默失败时告警：**默认响**（`CS_MARKS_QUIET=1` 才静音；`CS_MARKS_DEBUG=1` 是兼容别名，保持响）。
 * 不挡派单，但丢数据不能无声（#147/#157 的静默降级教训）。防刷屏：同一 `(what, code)` 组合
 * 第一次照常打，之后每 10 条打一行累计（磁盘持续坏时人需要知道它还在坏，所以不是只打一次）。
 * 去重表只增不删：组键的 what 是固定文案（不含会话 id），加错误码，种类有限，规模有界，不做淘汰。
 */
const droppedCounts = new Map();
const DROPPED_EVERY = 10;
function warnDropped(error, what) {
  if (process.env.CS_MARKS_QUIET === '1') return;
  // 去重键只认错误码；没有 code 时用错误类名（`Error`），**不拼 message**：
  // message 里常带 tmp 路径/时间戳，一次一个 key 等于去重表按失败次数无限膨胀，还会把每次失败都当「第 1 条」刷屏。
  // 完整 message 只进文案（#165）。
  const tag = error?.code ?? String(error?.name ?? 'Error');
  const key = `${what}|${tag}`;
  const n = (droppedCounts.get(key) ?? 0) + 1;
  droppedCounts.set(key, n);
  if ((n - 1) % DROPPED_EVERY !== 0) return;
  const suffix = n > 1 ? `（同类告警已累计 ${n} 条）` : '';
  console.warn(`[concerto] marks.json ${what}失败（${tag}）：${error?.message ?? ''}${suffix}`);
}

/**
 * 把一条登记写进落盘副本（只动这一个键；判死/清理不在这条路径上，见 `sweepSettledMarks`）。
 *
 * 写层**一律抛**（#170）：闸拒绝/锁超时/冲突/持久失败都不许吞成「已登记」，
 * 否则调用方先回「已登记」、等下次写把这个键覆盖掉。返回值是落盘交底
 * `{ persisted, verified }`（`verified:false` = 已提交但读回没确认）。
 *
 * #175：这个抛错由 `markChild` 收成结构化回执（`registration:'incomplete'`），
 * 不再原样抛给「会话已建」的调用方 —— 写失败不许静默，但也不许把派单说成失败。
 */
function persistMark(id, mark) {
  // 值只生成一次：mutator 里不要再造时间戳，CAS/复核比对的是同一份值。
  const value = { ...mark, at: new Date().toISOString() };
  return updateMarksFile((all) => ({ ...all, [id]: value }));
}

/** 从落盘副本读一条（冷恢复路径）。返回与 markOf 同形状，或 undefined。 */
function loadMark(id) {
  const raw = readMarksFile()[id];
  if (!raw || typeof raw !== 'object') return undefined;
  const mark = normalizeMark(raw);
  MARKS.set(id, mark);   // 回填快表，后续读不再碰磁盘
  return mark;
}

/**
 * 只看盘上现状，不动快表。判「这个键被谁占着」必须看它（#150）：
 * 别的进程刚写进来的登记不在本进程的 MARKS 里，只判内存会漏掉。
 */
function diskMark(id) {
  const raw = readMarksFile()[id];
  return raw && typeof raw === 'object' ? normalizeMark(raw) : undefined;
}

/** 归一化路径：反斜杠转正斜杠、折叠重复斜杠、去掉结尾斜杠、去掉开头的 `./`。 */
export function normalizePath(value) {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
}

/** 是否是绝对路径（盘符式或根式）。 */
function isAbsolutePath(path) {
  return /^[A-Za-z]:\//.test(path) || path.startsWith('/');
}

/**
 * 把路径折算成「相对作品目录」的形式，好与 `write_scope` 里的相对路径比较。
 * 已经在作品目录内的绝对路径会被剥掉前缀；不在其中的绝对路径**原样保留**，
 * 于是它不可能匹配任何相对 scope —— 这正是我们想要的（写到作品目录外 = 越界）。
 * @param value 原始路径
 * @param cwd 会话工作目录（子会话继承父 cwd，所以就是作品目录）
 */
export function relativeTo(value, cwd) {
  const path = normalizePath(value);
  if (!isAbsolutePath(path)) return path;
  const base = normalizePath(cwd);
  if (!base) return path;
  // #360：两侧都按真实路径比 —— 台账里 C: 形态的副本根遇上 D: 形态的目标时，纯字符串前缀
  // 会把「就在副本里」判成「在副本外」，写域静默变成「什么都不能写」。
  const rel = relativeUnder(path, base);
  return rel === null ? path : rel;
}

/**
 * 把含 `*` 的 scope 编译成**段内通配**的正则：`*` 只匹配任意非 `/` 字符，不跨目录层级。
 *
 * 为什么不是简单的「以 `*` 结尾 ⇒ startsWith」：`write_scope` 里的 `*` 出现在中间才是常态
 * （`正文/第05章.*.md`、`正文/第05章.v*.md`），前缀匹配对这种形状**永远返回 false** ——
 * 而同一份 scope 在别处（`novel_dispatch` 的 `variants` 分组任务）正是这么生成的，
 * 写成前缀匹配的话，那条 scope 会静默变成「什么都不允许」。
 */
function scopePattern(scope) {
  const body = scope
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/]*');
  return new RegExp(`^${body}$`);
}

/**
 * 目标路径是否落在 write_scope 内。
 *
 * 规则（按顺序）：
 *   - `write_scope` 为空/未设置 ⇒ **不限制**（向后兼容：手工派单没开账时全放开）。
 *   - 完全相等 ⇒ 允许。
 *   - scope 是目录（`正文` / `正文/`）⇒ 其下任意层级允许。
 *   - scope 含 `*` ⇒ **段内通配**（`正文/第05章.*.md`、`正文/第05章.v*.md`），`*` 不跨 `/`。
 *   - scope 以 `*` 结尾 ⇒ 额外按前缀匹配（允许 `*` 跨目录层级，向后兼容）。
 *   - 其余一律拒绝。
 */
export function allowedByScope(target, writeScope, cwd) {
  const scopes = Array.isArray(writeScope) ? writeScope.filter((item) => String(item ?? '').trim() !== '') : [];
  if (scopes.length === 0) return true;
  const path = relativeTo(target, cwd);
  if (!path) return true;
  for (const raw of scopes) {
    const scope = relativeTo(raw, cwd);
    if (!scope) continue;
    if (path === scope) return true;
    if (path.startsWith(`${scope}/`)) return true;
    if (scope.includes('*') && scopePattern(scope).test(path)) return true;
    if (scope.endsWith('*')) {
      // 前缀通配必须撞上段边界：`src*` 不得放行 `src-evil/x`，剩余部分要么为空、要么以 `/` 开头。
      const prefix = scope.slice(0, -1);
      const rest = path.slice(prefix.length);
      if (path.startsWith(prefix) && (rest === '' || rest.startsWith('/'))) return true;
    }
  }
  return false;
}

/**
 * 这次登记属于哪张单（#150）。
 *
 * 不拿 worktree 字符串当身份：临时草稿副本每次路径都不同，而同一个 issue 会换会话、换副本。
 * 顺序：显式 `issue` 字段 → label（`issue:148`，生产所有登记都带）→ 副本路径里的 `issue-148`
 * （只作兜底；绝对路径归一后再取）。
 */
function issueIdOf(mark) {
  const direct = String(mark?.issue ?? '').trim();
  if (direct) return direct;
  const fromLabel = /\bissue[:\s#]*#?(\d+)/i.exec(String(mark?.label ?? ''));
  if (fromLabel) return fromLabel[1];
  const fromWorktree = /[\\/]issue-(\d+)(?=[\\/]|$)/.exec(String(mark?.worktree ?? ''));
  return fromWorktree ? fromWorktree[1] : '';
}

/**
 * 归一化仓库根（#150 三/四审）：正斜杠、去尾斜杠、小写 —— 只用于比较。
 * 传进来若本身就是副本/草稿路径（含 `.Concerto/worktrees/` 或 `.Concerto/tmp/` 段），
 * 先剥到仓根：`set` 传工作区根、`dispatch` 传子仓目录、有人传副本路径，必须收敛到同一个仓根。
 */
function repoIdOf(value) {
  const norm = normalizePath(value);
  if (!norm) return '';
  const base = repoFromWorktree(norm) || norm;
  // #360：同一个仓库从 C: 与 D: 两种写法进来必须是同一个 id，否则同一张单会被判成两张。
  return isAbsolutePath(base) ? canonicalKey(base) : base.toLowerCase();
}

/**
 * 从副本路径回推仓库根：副本恒在 `<repo>/.Concerto/worktrees/<name>`（或草稿
 * `<repo>/.Concerto/tmp/...`），剥掉这段即得仓库根；回推不出就返回空串。
 */
function repoFromWorktree(worktree) {
  const norm = normalizePath(worktree);
  const hit = /^(.*)\/\.Concerto\/(?:worktrees|tmp)\//i.exec(norm);
  return hit ? hit[1] : '';
}

/**
 * 一条登记的身份 `(repo, issue)`。
 *
 * **repo 一律从 worktree 回推，调用方传的 repo 只当最后兜底**（四审）：两个写入方各取
 * 各的仓库根（工作区根 vs 子仓目录 vs 副本路径）会把同一张单判成两张单，闸就从漏拦变误拦。
 * worktree 里的仓根是唯一可信来源；没有 worktree（dispatch 的草稿/非 git 场景）才用调用方给的。
 */
function identityOf(mark) {
  return {
    issue: issueIdOf(mark),
    repo: repoIdOf(repoFromWorktree(mark?.worktree) || mark?.repo),
  };
}

/**
 * 两条登记是否**同一张单**。判不出来就当真（不拦）：任一条 issue 为空就退回「不冲突」。
 * 两边 repo 都有 → 必须 (repo, issue) 都相等；任一边 repo 为空 → 退回只比单号（保持旧行为，不放松）。
 */
function sameIssue(a, b) {
  if (!a.issue || !b.issue) return true;
  if (a.repo && b.repo) return a.repo === b.repo && a.issue === b.issue;
  return a.issue === b.issue;
}

/**
 * 这个会话键是否已被**别的 issue** 占着（#150）。占着就返回结构化错误，没占返回 undefined。
 *
 * 为什么必须拦：`MARKS` / `marks.json` 都按同一个字符串存取，而宿主里会话名只在 creator
 * 目录内唯一 —— 两棵树下的 `writer` / 默认 `agent-1` 是**不同会话**，后登记者会覆盖先登记者
 * 的副本白名单，先结算者的 `unmarkChild` 还会抹掉后者（`via` 只留痕，不隔离）。
 *
 * 判不出来时不拦：两边任一 issue 为空（老登记没 label、纯功能测试标记）就没法证明「不同」，
 * 宁可照旧覆盖 —— 拦住日常操作比漏拦更贵（同 issue 换会话/重派必须一直能过）。
 */
export function markNameTaken(sessionId, info = {}) {
  const id = String(sessionId ?? '').trim();
  const incoming = identityOf(info);
  if (!id) return undefined;
  // 已结算的会话键（墓碑）绝不复用：它上面那条 marks 登记可能还留着（抹除曾失败），
  // 覆盖登记只会让「谁在跑」重新变模糊（#175 E3′）。新会话必须有新 childId。
  if (isTombstoned(id)) {
    const settled = new Error(`会话键「${id}」已有 settled 墓碑（该会话已结算），不允许复用；请为新会话换一个 childId。`);
    settled.code = 'MARK_NAME_TAKEN';
    settled.key = id;
    settled.existing = { settled: true };
    return settled;
  }
  if (!incoming.issue) return undefined;   // 判不出来就不拦（见上）
  // 孤儿：这个键上次登记**没落到整表**（只有进程内最小登记 / 气泡文件）。它后面可能真有一个
  // 在跑的会话，复用同一个键会让两边都以为自己是正主 —— 先换新 childId，别覆盖。
  const orphan = readIncompleteRegistrations().get(id)
    ?? (MARKS.get(id)?.registration === 'incomplete' ? MARKS.get(id) : undefined);
  if (orphan) {
    // #175 整改 D：只写**当前真存在**的出口。`code_op op=unmark` 抹的是整表登记，清不掉这条
    // append-only 气泡（审校探针实测 removed=true 后仍 MARK_NAME_TAKEN）；`scripts/` 下也没有
    // 任何对账脚本。自动解封通道待设计裁定（#175 遗留），这里不许再指一条走不通的路。
    const error = new Error(`会话键「${id}」上次登记未落盘（${orphan.registrationError ?? orphan.code ?? 'MARKS_PERSIST_FAILED'}），`
      + '该键按孤儿处理、不许复用：可能有一个已建出但没登记的会话还活着。为这条新会话换一个 childId。'
      + `目前没有程序化解封通道：\`code_op op=unmark\` 只抹整表登记，清不掉这条气泡。`
      + `气泡在 ${incompleteRegistrationPath()}（append-only 人工维护文件）：确要认真解封，`
      + '需人工删掉或改写那里对应 childId 的一行，并重启宿主（进程内快表里那条孤儿也随之清掉）；'
      + '自动通道待设计裁定，见 #175 遗留。');
    error.code = 'MARK_NAME_TAKEN';
    error.key = id;
    error.existing = { registration: 'incomplete', code: orphan.registrationError ?? orphan.code };
    return error;
  }
  // 快表 + 盘上现状都算：别的进程刚写的登记不在本进程的内存里，只判内存会漏。
  const prev = [markOf(id), diskMark(id)].find((mark) => mark && !sameIssue(identityOf(mark), incoming));
  if (!prev) return undefined;
  const prevIdentity = identityOf(prev);
  const where = prevIdentity.repo ? `仓库 ${prevIdentity.repo} 的 ` : '';
  const error = new Error(`会话键「${id}」已被 ${where}issue #${prevIdentity.issue} 的会话占着（副本 ${prev.worktree || '（无）'}）：`
    + '会话名只在各自创建者目录内唯一，同名不代表同一会话，不能覆盖登记。'
    + `换一个会话名；或确认那张单已结算后抹掉过期登记：code_op op=unmark id=${prevIdentity.issue} sessionId="${id}"`
    + '（机器可执行，别手改 marks.json）。');
  error.code = 'MARK_NAME_TAKEN';
  error.key = id;
  error.existing = { issue: prevIdentity.issue, repo: prevIdentity.repo, worktree: prev.worktree, label: prev.label };
  return error;
}

/**
 * 登记一个子会话（派单时调用，**必须在子会话真的开始跑之前**）。
 *
 * 同一会话键重复登记照旧幂等（同 issue 时更新 writeScope/worktree）；但**别的 issue**
 * 已经占着这个键时抛 `MARK_NAME_TAKEN`（#150），不静默覆盖。
 * 写层（`persistMark` → `updateMarksFile`）落盘失败抛 `MARKS_PERSIST_FAILED`（#170）；#175 起这个错
 * 在这里收成 `registration:'incomplete'` 回执（会话已建，不许把派单报成失败），工具层据此回「登记没落盘」。
 *
 * @param sessionId 子会话 id（= 编排器自造并交给 `startActivation({ childId })` 的那个）
 * @param info `{ role, writeScope, taskId, label, worktree, scratch, issue, repo }`
 * @returns 登记本身 + 写层交底 `{ ...mark, persisted, verified, registration?, registrationError? }`：
 *   `verified:false` = 已提交但读回没确认（#193）；`registration:'incomplete'` = 整表没写成（#175）。
 *   老调用方取的字段（role/label/issue/...）不变，新增字段只加不改。
 */
export function markChild(sessionId, info = {}) {
  const id = String(sessionId ?? '').trim();
  if (!id) return undefined;
  const mark = {
    role: String(info.role ?? '').trim(),
    writeScope: Array.isArray(info.writeScope)
      ? info.writeScope.map((item) => String(item)).filter((item) => item.trim() !== '')
      : [],
    taskId: info.taskId === undefined || info.taskId === null ? '' : String(info.taskId),
    label: String(info.label ?? '').trim(),
    parentId: info.parentId === undefined || info.parentId === null ? '' : String(info.parentId),
    // 副本路径：lib/concerto-tool-gate.js 据此判「这次写入是否在自己的副本里」。
    worktree: String(info.worktree ?? '').trim(),
    // 一次性草稿副本（审校/审计会话的 cwd）：临时目录，但它是那个会话唯一该写的目录，
    // 所以闸也要认它，否则审校连自己的报告都落不了盘。清理仍由 cleanupReviewScratch 负责。
    scratch: String(info.scratch ?? '').trim(),
    issue: String(info.issue ?? '').trim(),
    // 仓库根：单号按仓库独立编号，判「同一张单」必须带上它（#150 三审）。
    // worktree 回推优先，调用方的 repo 只当兜底；repoIdOf 会把副本路径先剥回仓根（四审）。
    repo: repoIdOf(repoFromWorktree(info.worktree) || info.repo),
    // #191（lead 拍板 ②/③）：这条登记能证明什么，由**谁给的 id** 决定。
    //   'host'  = 插件自己起会话/从执行器拿到 id 后登记（派单、审校、审计、bindExisting 默认）；
    //   'typed' = `set adopt=true` 采纳的外部会话：手里只有一个字符串，插件没起它、也没核验过它。
    // 记名不等于验证：typed 的 parentId 不当判活证据（concerto-writer），classify 也不给它 LIVE。
    // **只能升级不能降级**：markChild 整条重建 mark，采纳之后再经过 claimWriter/bindExisting 重写时，
    // 调用方没带 provenance —— 那时必须沿用旧值，否则 typed 在这条路上被悄悄洗成 host（三审陷阱 1）。
    provenance: String(info.provenance ?? '').trim() === 'typed'
      || String(markOf(id)?.provenance ?? '').trim() === 'typed' ? 'typed' : 'host',
    // #402：结算时间。元角色（审校/审计）结算后不再抹掉登记，而是补上这个戳留档 ——
    // 登记是「这份结论是谁写的」唯一可查的证据，抹掉之后二次结算就判不出归属、也重建不出台账目录。
    // 只认调用方显式给的值（unmarkSettled）；没人给就不写这个字段，形状与老登记一致。
    ...(String(info.settledAt ?? '').trim() ? { settledAt: String(info.settledAt).trim() } : {}),
  };
  // #150：先判占用，再写 —— 抛错时旧 mark 必须原样留着（调用方看得到「谁占着」）。
  const taken = markNameTaken(id, mark);
  if (taken) throw taken;
  if (!mark.issue) mark.issue = issueIdOf(mark);
  MARKS.set(id, mark);
  // #193：把写层交底带出去 —— `verified:false`（rename 成功、读回没确认）本来就是
  // 盘上对了但没校验，不能因为 markChild 是裸调用就蒸发在库边界里。
  let write = { persisted: false, verified: false };
  try {
    write = persistMark(id, mark);
  } catch (error) {
    // 测试上下文拒写生产文件（#147 闸）：这不是「写失败」，是「根本不许写」，照旧往上抛。
    if (error?.code === PRODUCTION_WRITE_REFUSED) throw error;
    // 「已提交但读回没确认」**不走这里**：writeMarksFileWithRetry 按软成功返回
    // `{persisted:true, verified:false}`（#170/#179 同一条语义），下面 #193 那条返回把它透出去，
    // 上层用 registrationCaveat 读出 `registration:'unverified'`。别在这里再造第二种说法。
    // #175 I3：会话已经建出来了，登记却写不进整表。异常不许原样抛回给「会话已建」的调用方 ——
    // 它会以为派单失败、连 track 都不做，子会话就彻底无人认领。改成结构化回执：进程内留一条
    // 最小登记 `registration:"incomplete"`，再写一行 append 通道记录（不读改写、不拿目录锁，
    // 整表写不了时仍可能成功）。进程若死在调用方看到回执之前，就退化成「无登记孤儿」，靠对账。
    const orphan = { ...mark, registration: 'incomplete', persisted: false, verified: false, registrationError: String(error.code) };
    MARKS.set(id, orphan);
    let registrationPersisted = false;
    try {
      appendRuntimeLine(incompleteRegistrationPath(), {
        childId: id,
        issue: mark.issue,
        registration: 'incomplete',
        code: error.code,
        at: new Date().toISOString(),
      });
      registrationPersisted = true;
    } catch {
      /* 连 append 都失败 = 存储层全局失效；回执里的 registration 已经说明「登记未落」 */
    }
    return { ...orphan, registrationPersisted };
  }
  // #193：`verified:false` = 盘上已是本次字节、读回没确认。加上两个字段向后兼容（老调用方取的字段不变）。
  return { ...mark, persisted: write.persisted, verified: write.verified };
}

/**
 * 登记回执里「登记没落盘」的那半句（#175 I3 整改）。几个普通调用点共用一套文案：
 * 上层按 `registration:'incomplete'` 程序化判断，人看这句话。
 *
 * 说准边界：会话**本身**是好的（已建出、能跑、结算照旧认它），坏的是整表那一笔 ——
 * 跨进程/重启后这个键会退化成孤儿，所以**旧键别复用**，重跑（新会话）才纠正得过来。
 */
export function incompleteRegistrationNote(receipt) {
  if (receipt?.registration !== 'incomplete') return '';
  const code = receipt.registrationError ?? 'MARKS_PERSIST_FAILED';
  return `身份登记未落盘（${code}）：会话本身是好的、照样能跑能结算，但整表里没有这个键，只留了最小登记气泡`
    + `（${incompleteRegistrationPath()}），跨进程/重启后会退化成孤儿；重跑可纠正（换新 childId 重登记），旧键别复用`;
}

/**
 * 登记回执的「交底」层（#193）：**写没写成**与**写成了但没校验**是两件事，别混成一句话。
 *   · `registration:'incomplete'` —— 整表没写成（写层抛 `MARKS_PERSIST_FAILED`，`markChild` 收成回执）；
 *   · `registration:'unverified'` —— 已提交、读回没确认（`persisted:true, verified:false`）：
 *     盘上大概率就是本次字节，只是没确认（#179：判据是提交点 `rename` 成功，不是 errno）。
 *     别重放这次派单、也别换新 childId；要复核就重跑同一条登记写口。
 * 两种情况都没有时 `note` 为空串，调用方照常按「已登记」说话。
 */
export function registrationCaveat(receipt) {
  if (receipt?.registration === 'incomplete') {
    return {
      registration: 'incomplete',
      registrationError: receipt.registrationError ?? 'MARKS_PERSIST_FAILED',
      note: incompleteRegistrationNote(receipt),
    };
  }
  // 认两种形状：直接拿 `markChild` 回执（带 verified），或拿上层只透传了 `registration` 的副本
  // （claimWriter / bindExisting 的返回值只带 registration，别让它在二楼又蒸发一次）。
  if (receipt?.registration === 'unverified' || receipt?.verified === false) {
    return {
      registration: 'unverified',
      note: '身份登记已写入但读回未校验（verified:false）：盘上大概率就是本次字节，但没确认；'
        + '重跑这次写口（同一 childId 再登记一次）可复核——别重放这次派单、别换新 childId',
    };
  }
  return { note: '' };
}

/** 统计某个父会话当前在飞（已派未结算）的直接子会话数。深度闸用，同步。仅 demo 自测用，生产未引用。 */
export function countChildrenOf(parentId) {
  const want = String(parentId ?? '').trim();
  if (!want) return 0;
  let n = 0;
  for (const mark of MARKS.values()) if (mark.parentId === want) n += 1;
  return n;
}

/**
 * 抹除归属的两条铁律（#151 一审）：
 *   1. 期望归属必须由调用方声明 —— 说不出「抹的是哪张单」就不许删；
 *   2. 判定对象必须是**锁内重读的盘上现值**，不能是进程内快表 —— 快照过期时同名键可能
 *      早已登记给别的单，按快表删就会重演「先结算者抹掉后登记者」的原症状。
 */
function ownershipExpectation(id, expect) {
  const wantIssue = issueIdOf({ issue: expect?.issue, worktree: expect?.worktree });
  if (!wantIssue) {
    const error = new Error(`抹除被拒（MARK_OWNERSHIP_UNKNOWN）：调用方没声明要抹的 issue 归属 —— `
      + `拒绝按会话键「${id}」裸删。传 { issue, repo }（repo 可用副本路径）再试，`
      + '或走 `code_op op=unmark id=<issue>`。');
    error.code = 'MARK_OWNERSHIP_UNKNOWN';
    error.key = id;
    throw error;
  }
  return {
    wantIssue,
    wantRepo: repoIdOf(repoFromWorktree(expect?.worktree) || expect?.repo),
    // #218：接管无主登记的唯一出口。只在「登记自身判不出归属」那条分支生效（见 assertMarkOwnership），
    // 有归属的键照样逐条比对 —— adopt 因此不是抢键后门。
    adopt: expect?.adopt === true,
    onAdopted: typeof expect?.onAdopted === 'function' ? expect.onAdopted : undefined,
  };
}

/** 拿一条登记的现值（已归一化）与期望归属比对；对不上就抛，附上盘上实际归属供调用方判断。 */
function assertMarkOwnership(id, mark, { wantIssue, wantRepo, adopt, onAdopted }) {
  const own = identityOf(mark);
  if (!own.issue) {
    // #218：adopt 只接管这条分支（自身判不出归属）。下面「属于别的单」的两条分支不认 adopt。
    if (adopt) {
      onAdopted?.(id);
      return own;
    }
    const error = new Error(`抹除被拒（MARK_OWNERSHIP_UNKNOWN）：会话键「${id}」的登记里判不出 issue —— `
      + '没有 issue 字段、没有 `issue:<N>` label、也没有 `issue-<N>` 副本路径，不知道它属于哪张单。'
      + '过期不等于可回收：`sweepSettledMarks` 只清「既过期、又有结算墓碑」的键，判不出死活的一律留，'
      + '没有「等 24h 自动消失」这回事。人工核对确认它确实无主后，用 '
      + `\`code_op op=unmark id=<任一单号> sessionId="${id}" adopt=true\` 接管清除`
      + '（adopt 只放行自身判不出归属的键，有归属的键仍按原判据拒），别手改 marks.json。');
    error.code = 'MARK_OWNERSHIP_UNKNOWN';
    error.key = id;
    throw error;
  }
  if (own.issue !== wantIssue) {
    const error = new Error(`抹除被拒（MARK_OWNERSHIP_MISMATCH）：会话键「${id}」属于 `
      + `${own.repo ? `仓库 ${own.repo} 的 ` : ''}issue #${own.issue}，不是 issue #${wantIssue}。`
      + '换 issue 号重试。过期不会自动消失：只有 `sweepSettledMarks` 在「过期 且 有结算墓碑」双条件下才清，'
      + '否则人工 `code_op op=unmark`。');
    error.code = 'MARK_OWNERSHIP_MISMATCH';
    error.key = id;
    error.existing = { issue: own.issue, repo: own.repo, worktree: mark.worktree };
    throw error;
  }
  if (wantRepo && own.repo && wantRepo !== own.repo) {
    const error = new Error(`抹除被拒（MARK_OWNERSHIP_MISMATCH）：会话键「${id}」的副本在仓库 ${own.repo}，`
      + `不是 ${wantRepo}。单号按仓库独立编号，跨仓同号不是同一张单。`);
    error.code = 'MARK_OWNERSHIP_MISMATCH';
    error.key = id;
    error.existing = { issue: own.issue, repo: own.repo, worktree: mark.worktree };
    throw error;
  }
  return own;
}

/**
 * 撤销登记（结算 / 中断 / 人工解锁时调用）。
 *
 * #151：抹除必须**带归属**。过去只按会话键无条件删 —— 会话名是全局键，先结算者会把
 * 同名但属于另一张单的登记一起抹掉，而 `unmark` 之前也没有机器入口，人只能手改 `marks.json`。
 *
 * 归属校验在**跨进程锁内对盘上现值**执行（一审整改）：只用进程内快表判会漏掉「同名键已被
 * 另一进程改登记给别单」的情况，删的仍是别人的登记。
 *
 * @param sessionId 会话键
 * @param expect 调用方要抹的归属 `{ issue, repo }`（repo 也可直接传副本路径，内部按 #150 的
 *   `repoIdOf` 剥回仓根）。**必填**：说不出「这张登记属于哪张单」就不许删 —— 会话名是全局键，
 *   按会话键裸删会抹掉别单的同名登记。不给 issue（`expect.issue` / `expect.worktree` 都判不出）
 *   → `MARK_OWNERSHIP_UNKNOWN`；登记属于别的单 → `MARK_OWNERSHIP_MISMATCH`。
 *   `expect.adopt === true`（#218）只放开「登记自身判不出归属」那一种：接管后删除，调用方经
 *   `expect.onAdopted(key)` 拿到被接管的键去留痕。有归属的键不受它影响。
 * @returns 是否删掉了进程内登记
 */
export function unmarkChild(sessionId, expect) {
  const id = String(sessionId ?? '').trim();
  if (!id) return false;
  const expectation = ownershipExpectation(id, expect);
  const local = MARKS.get(id);
  // 两处都没有 = 无可抹，直接返回（防御性清理不该因为没有这条而抛，也不值得去拿锁）。
  // 判「盘上还有没有」必须**严格读**（#171）：宽松读遇坏文件返回空表，会把这笔抹除谎报成
  // 「无可抹」（坏表里的键还在、回执却说已经收干净）。只读查询（markOf/loadMark/diskMark）
  // 保持宽松，不因盘坏卡住派单；写路径读失败抛 MARKS_READ_FAILED。
  if (!local) {
    const raw = readMarksFileStrict()[id];
    if (!raw || typeof raw !== 'object') {
      MARKS.delete(id);
      return false;
    }
  }
  let onDisk = false;
  updateMarksFile((all) => {
    const raw = all[id];
    // 盘上已经没有：只清快表（落盘曾失败时会出现这种状态），归属在锁外按快表复核。
    if (!raw || typeof raw !== 'object') return all;
    const mark = normalizeMark(raw);
    // #196：归属与时间脱钩。过期只说明「它算不算活写者」，不说明「它算谁的」——
    // 过去这里按 `isExpiredMark` 放过校验，于是别单能抹掉别人过期的登记（会话名是全局键）。
    assertMarkOwnership(id, mark, expectation);
    const next = { ...all };
    delete next[id];
    onDisk = true;
    return next;
  });
  if (!onDisk && local) assertMarkOwnership(id, local, expectation);
  const had = MARKS.delete(id);
  return Boolean(local) || had || onDisk;
}

/**
 * 批量抹除（#151 一审：多目标必须一起成功或一起失败）。
 *
 * 机器入口 `code_op op=unmark` 一次会抹 issue 的 childId / reviewerChildId / auditorChildId
 * 外加显式会话键。逐个调用 `unmarkChild` 会在第二个目标归属不符时留下「删了一半」且回执
 * 读不出来 —— 这里在同一把锁内**先全量校验、再一起删**。
 *
 * @param entries `[{ sessionId, expect }]`
 * @param opts `{ expand?: (all) => entries[] }` —— 在**同一把锁、同一份严格读出的基准表**里补出
 *        额外待抹键（#244 按单扫残留登记用）。扫表绝不能放到锁外另用宽松读：读、锁、删三者
 *        同源才不会有「扫到旧表 / 读失败当空表却仍报已抹除」的假回执。
 * @returns 实际被抹掉的会话键（盘上或快表里本来存在的那些）
 */
export function unmarkChildren(entries, opts = {}) {
  const expand = typeof opts.expand === 'function' ? opts.expand : null;
  const removed = [];
  updateMarksFile((all) => {
    const plan = [];
    const seen = new Set();
    // 先全量校验、再一起删：任何一条归属不符都抛，mutator 只跑一次，抛了就不写盘。
    for (const entry of [...(entries ?? []), ...(expand ? expand(all) ?? [] : [])]) {
      const id = String(entry?.sessionId ?? '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      plan.push({ id, expectation: ownershipExpectation(id, entry?.expect) });
    }
    for (const { id, expectation } of plan) {
      const raw = all[id];
      if (raw && typeof raw === 'object') {
        // #196：不看 `at`。过期不等于无归属，别单不许多目标一起抹别人的登记。
        assertMarkOwnership(id, normalizeMark(raw), expectation);
        continue;
      }
      const local = MARKS.get(id);
      if (local) assertMarkOwnership(id, local, expectation);
    }
    const next = { ...all };
    for (const { id } of plan) {
      const local = MARKS.has(id);
      if (!(id in next) && !local) continue;
      delete next[id];
      removed.push(id);
    }
    return next;
  }, expand ? { read: { failOnArchive: true } } : undefined);
  for (const id of removed) MARKS.delete(id);
  return removed;
}

/**
 * 只抹点名的那个会话键（#175 I6 / 设计「unmark 双 API」）。
 *
 * 与 `unmarkChildren` 同一个锁内先校验后删；**不会顺手动同名单下的其它 childId 键** ——
 * `code_op unmark id=N sessionId=X` 的语义就是「抹 X」，抹到别的键属于越权。
 * 归属判不出（`MARK_OWNERSHIP_UNKNOWN`）或属于别的单（`MARK_OWNERSHIP_MISMATCH`）照旧抛。
 *
 * @returns 实际被抹掉的键数组（空数组 = 本来就不在）
 */
export function unmarkOne(issueId, sessionId, expect = {}) {
  const id = String(sessionId ?? '').trim();
  if (!id) return [];
  const issue = String(issueId ?? '').trim().replace(/^#/, '') || String(expect?.issue ?? '').trim();
  return unmarkChildren([{
    sessionId: id,
    expect: {
      issue, worktree: expect?.worktree, repo: expect?.repo,
      adopt: expect?.adopt, onAdopted: expect?.onAdopted,
    },
  }]);
}

/**
 * 按单批量抹除：只动这张单的会话键（台账字段 childId / reviewerChildId / auditorChildId，
 * 加上**登记表里归到这张单的残留键**）。
 *
 * 三条一起成功或一起失败（`unmarkChildren` 同一把锁内全量校验），不会留下「删了一半」。
 *
 * #244：键不能只从台账字段取。`code_op set id=N childId=''` 之后台账三个字段全空，而 `marks.json`
 * 里那条登记还留着 —— 这时 `unmark id=N` 回「没有可抹的会话登记」，人再也找不到那个键（今天那次
 * CHILD_LIVENESS_UNKNOWN 的原样）。合同是「抹掉这张单的登记」，所以扫一遍登记表：凡登记自身归到
 * 本单的键（#150 `identityOf`）一并纳入。扫描走 `unmarkChildren` 的 `expand`：基准表就是锁内严格读出的
 * 那一份，读失败/坏表直接抛 `MARKS_READ_FAILED`，绝不拿 `{}` 当空表报「已抹除」。
 * 判不出归属的键**不进**这个扫描（`adopt=true` 仍只认人工点名，`#218` 红线）；元角色（reviewer/auditor）
 * 的键也不进 —— 一次 `unmark id=N` 不该把在飞的审校/审计会话一起抹掉（`docs/status-letter-2026-12-08.md`
 * 记过同类事故）。
 *
 * @param issueId issue 号
 * @param expect `{ repo, worktree, childId, reviewerChildId, auditorChildId }`
 * @returns 实际被抹掉的键数组
 */
export function unmarkForIssue(issueId, expect = {}) {
  const issue = String(issueId ?? '').trim().replace(/^#/, '');
  if (!issue) {
    const error = new Error('批量抹除需要 issue 号：不知道是哪张单，就不许批量删。');
    error.code = 'MARK_OWNERSHIP_UNKNOWN';
    throw error;
  }
  const wantRepo = repoIdOf(repoFromWorktree(expect?.worktree) || expect?.repo);
  const one = (sessionId) => ({ sessionId, expect });
  return unmarkChildren(
    [expect?.childId, expect?.reviewerChildId, expect?.auditorChildId]
      .map((value) => String(value ?? '').trim()).filter(Boolean).map(one),
    {
      expand: (all) => Object.entries(all)
        .filter(([, raw]) => {
          if (!raw || typeof raw !== 'object') return false;
          const role = String(raw.role ?? '').trim();
          if (role === 'reviewer' || role === 'auditor') return false;
          const own = identityOf(normalizeMark(raw));
          if (own.issue !== issue) return false;
          // 判不出仓库的那条不比仓库（保持 `sameIssue` 的「判不出就不拦」口径），两边都有才要求相等。
          return !(wantRepo && own.repo) || wantRepo === own.repo;
        })
        .map(([key]) => one(key)),
    },
  );
}

/**
 * 清理过期登记（#196）—— 「记多久」这条策略**只**在这里生效。
 *
 * 硬闸两条，缺一不删：
 *   1. 过了宽限期（`MARK_TTL_MS`）：刚结算的登记要留够时间给回滚/换绑读；
 *   2. **有判死证据**：结算墓碑（`settled-*.jsonl`），或登记自己带着 `settledAt`
 *      （#402 起审校/审计结算改成「标记」而不是抹除，`settledAt` 就是那份证据）。
 *
 * 只有超时、没有墓碑 = 判不出死活（长跑会话就是这样）→ **一律留**，宁可留脏，不许删活人。
 * 这是 #196 的核心：过去写盘路径按 `at` 直接删，活写者的登记会被别人一次无关写盘清掉。
 *
 * 谁在什么时候调：`lib/index.js` 启动扫一次、`lib/index-child-end.js` 每次子会话结算后调
 * `sweepSettledMarksIfDue()`（同进程 1 小时内不重复）。清理是打扫卫生，不在任何热路径上。
 *
 * ponytail: **已知上限 —— marks.json 从此无界**。旧实现「文件不会无限长」的唯一保证就是写盘时那条
 * TTL 删除；拆了它没有自动替代：过期但判不出死活（含所有没结算墓碑的老登记）永不回收，出口只有人工
 * `code_op op=unmark` —— 判不出归属的键（没有 issue 字段 / label / 副本路径）走 `adopt=true` 接管
 * （#218，留痕见 `appendUnmarkAdoption`），见 `assertMarkOwnership`（`MARK_OWNERSHIP_UNKNOWN`）。取舍是「宁留脏，不许删活人」—— 实测生产 11 键、超 24h 的 0 条，所以现在不胀；
 * 真胀到碍事了再上「按仓库/按 executor 分文件」或「过期 + 有台账墓碑双证据扩判」，别退回写盘路径删。
 * `kept` 就是给运维看这份债的：回执里带着「哪些键过期了、故意留着」。
 *
 * @param {{now?:number, executor?:string, dryRun?:boolean}} [opts]
 * @returns {{removed:string[], kept:string[], basis:string, skipped?:string}}
 *   `removed` = 清掉的键；`kept` = 过期但判不出死活、故意留下的键（回执要能解释「为什么还在这」）。
 */
export function sweepSettledMarks({ now = Date.now(), executor, dryRun = false } = {}) {
  const basis = `expired>${Math.round(MARK_TTL_MS / 3_600_000)}h && (settledAt || settled-tombstone)`;
  const removed = [];
  const kept = [];
  const expired = Object.entries(dryRun ? readMarksFile() : readMarksFileStrict())
    .filter(([, raw]) => raw && typeof raw === 'object' && isExpiredMark(raw, now));
  if (!expired.length) return { removed, kept, basis, skipped: 'no-expired' };

  // 墓碑集合在锁外读一次（append-only、有 size/mtime 缓存），别把文件 IO 塞进写锁里。
  const tombstoned = readTombstones();
  const collect = (all) => {
    const next = { ...all };
    for (const [key, raw] of Object.entries(all)) {
      if (!raw || typeof raw !== 'object' || !isExpiredMark(raw, now)) continue;
      if (!tombstoned.has(key) && !String(raw.settledAt ?? '').trim()) { kept.push(key); continue; }
      delete next[key];
      removed.push(key);
    }
    return next;
  };
  if (dryRun) {
    collect(readMarksFile());
  } else {
    updateMarksFile((all) => collect(all));
    for (const key of removed) MARKS.delete(key);
  }
  if (removed.length && !dryRun) {
    // 留痕：清了哪些键、依据哪条判据。写不进去不挡清理（删都删了），但要可见。
    try {
      appendRuntimeLine(marksSweepLogPath(executor), {
        at: new Date(now).toISOString(), basis, removed, kept,
      });
    } catch (error) {
      warnDropped(error, '清理留痕');
    }
  }
  return { removed, kept, basis };
}

/** 清理留痕文件（append-only，一行一次清理）：`runtime/marks-sweep-<executor>.jsonl`。 */
export function marksSweepLogPath(executor) {
  return channelName('marks-sweep', executor);
}

/** 同进程内两次自动清理的最小间隔：结算一次就全表扫一遍不值当。 */
const SWEEP_MIN_INTERVAL_MS = 60 * 60 * 1000;
let lastAutoSweep = 0;

/**
 * 结算钩子用的节流版：距上次自动清理不到 1 小时就跳过（返回 `null`）。
 * 启动那次由 `lib/index.js` 直接调 `sweepSettledMarks()`，不走这里 —— 新进程一定要扫一遍。
 */
export function sweepSettledMarksIfDue({ now = Date.now(), ...opts } = {}) {
  if (lastAutoSweep && now - lastAutoSweep < SWEEP_MIN_INTERVAL_MS) return null;
  const prev = lastAutoSweep;
  try {
    const out = sweepSettledMarks({ now, ...opts });
    lastAutoSweep = now;
    return out;
  } catch (error) {
    // 失败不占节流窗口：一次异常换一小时静默，下一单结算还得再等 —— 窗口只在成功后才前进。
    lastAutoSweep = prev;
    throw error;
  }
}

/**
 * #191：这个字符串**可能**是执行器给出来的会话 id 吗？
 *
 * 判据只收「宿主的会话 id 永远是 ASCII、无空白、无控制字符的 token」这一条事实：
 * `cs-182-mxfqnyl7-5`、`agent-1`、uuid 都过，会话**名字**（`随便一个名字`、带空格或换行的句子）过不了。
 *
 * 它只是形态判据，不是身份判据 —— 长得像 id 的名字（事故里的 `res182`）照样过，
 * 那种只能靠登记（`markOf`）拦。所以本函数用在「登记之前」这一步：先挡掉明显不是 id 的值，
 * 免得入口把它登记成身份；真正的身份闸在 `lib/concerto-store.js` 的 `assertChildIdResolvable`。
 */
export function isSessionIdShaped(sessionId) {
  const id = String(sessionId ?? '');
  if (id !== id.trim()) return false;
  return /^[\x21-\x7e]{4,128}$/.test(id);
}

/** 读登记（返回副本，避免调用方改坏内部状态）。冷恢复时自动从落盘副本回填。 */
export function markOf(sessionId) {
  const id = String(sessionId ?? '').trim();
  if (!id) return undefined;
  // E3′：墓碑优先于 marks —— 结算时抹除失败，盘上那条登记还在，但那个会话已经结束了。
  // 让读取侧在这里合并（而不是要求每个判活/复用调用方各自记得查），旧登记就不会被当成「在飞」。
  if (isTombstoned(id)) return undefined;
  const mark = MARKS.get(id) ?? loadMark(id);
  return mark === undefined ? undefined : { ...mark, writeScope: [...mark.writeScope] };
}

/** 只取 write_scope（书写路径检查用）。 */
export function writeScopeOf(sessionId) {
  return markOf(sessionId)?.writeScope ?? [];
}

/**
 * 按顺序在一组键里找登记，取第一个命中（#148）。
 *
 * 权威键是第 0 键（会话 uuid）；名字只是第 1 键的后备 —— 不同父会话下 `agent-1`
 * 这类默认名会重名，所以命中哪个键要留下痕迹：返回的 `via` 会进写闸的证据日志
 * （`tool-gate.log` 第 7 列），「这次是拿名字蒙到的」在审计里就看得见。
 * 另带 `nameOnly`（#150）：靠名字命中时写闸日志再记一列 `name-only` —— 名字键是全局键，
 * 命中它只证明「有个同名会话登记过」，不证明就是这次调用的会话；放行行为不变，只让它变吵。
 *
 * `via` 按**命中位置**取（返工结论）：第 0 键命中记 `'id'`，第 1 键命中记 `'name'`。
 * 不按「键长得像不像 uuid」判 —— 生产里 concerto 子会话的会话 id 形如
 * `cs-148-mxd6vc0j-t`，不匹配 uuid 正则，按形状判会把用它自己 id 命中的也记成
 * `'name'`，这列就失去区分力。`markOf` 本体语义不变，仍只认单个键。
 *
 * @param keys 候选键，通常 `[会话 uuid, 会话名]`；空串/null 直接跳过
 * @returns `{ mark, via: 'id'|'name', key }`，一个都没命中返回 undefined
 */
export function resolveMark(keys) {
  const list = Array.isArray(keys) ? keys : [keys];
  for (let i = 0; i < list.length; i += 1) {
    const key = String(list[i] ?? '').trim();
    if (!key) continue;
    const mark = markOf(key);
    if (mark !== undefined) return { mark, via: i === 0 ? 'id' : 'name', key };
  }
  return undefined;
}

/** 全部登记的快照：[id, mark][]。给压缩守望用（找活着的子会话追发约束）。 */
export function listMarks() {
  return [...MARKS.entries()].map(([id, mark]) => [id, { ...mark, writeScope: [...mark.writeScope] }]);
}

/**
 * 清空全部登记（含落盘副本）。只给测试用 —— 生产代码里登记与结算必须一一对应。
 * #151：**无条件**拒写生产路径（不再依赖 NODE_TEST_CONTEXT/DSH_TEST_GUARD），
 * 且与其它写入共用同一个出口 `updateMarksFile`。
 */
export function clearMarks() {
  assertNotProductionPath();
  MARKS.clear();
  updateMarksFile(() => ({}));
}

/** 当前登记条数。只给测试与诊断用，生产未引用。 */
export function markCount() {
  return MARKS.size;
}

/** 从 `exec.agent` 取会话 id（子会话与主编都能取到）。 */
export function sessionIdOf(agent) {
  const id = agent?.session?.header?.id ?? agent?.session?.id ?? agent?.id;
  return id === undefined || id === null ? '' : String(id);
}

/** 从 `exec.agent` 取会话工作目录（子会话继承父 cwd，所以就是作品目录）。 */
export function sessionCwdOf(agent) {
  return agent?.session?.header?.cwd ?? '';
}

/**
 * guard 用的写入路径检查。
 *
 * **只检查 `PATH_TOOLS` 里的工具**（`write` / `edit`）—— 它们的 `file_path` 是静态可取的。
 * `pwsh` / `bash` 的命令串无法静态判定目标，所以不在这里检查：并发出文必须走
 * `write`/`edit`，这是「角色卡 + 派单提示词」要交代的纪律，不能靠 guard 兜。
 *
 * @param exec 工具执行事实（`name` / `arguments` / `agent`）
 * @returns 拒绝理由字符串，或 undefined 表示放行
 */
export function writeScopeReason(exec) {
  const key = PATH_TOOLS[exec?.name];
  if (key === undefined) return undefined;
  const agent = exec?.agent;
  if (agent === undefined) return undefined;
  const sessionId = sessionIdOf(agent);
  const scope = writeScopeOf(sessionId);
  if (scope.length === 0) return undefined;
  const target = exec?.arguments?.[key];
  if (target === undefined || target === null || String(target).trim() === '') return undefined;
  if (allowedByScope(target, scope, sessionCwdOf(agent))) return undefined;
  const mark = markOf(sessionId);
  return `写入越界：你这一步的 write_scope 是 ${scope.map((item) => `\`${item}\``).join(' / ')}，`
    + `而目标是 \`${String(target)}\`。${mark?.taskId ? `（任务 ${mark.taskId}）` : ''}`
    + '并行出稿时多个版本写同一个文件会互相覆盖，且账本上每一笔都会显示成功。'
    + '改回自己 scope 内的文件，或让主编重开一笔带正确 write_scope 的任务。';
}

// ---- 自检：登记表落盘与冷恢复 ----
// 只在直接运行时跑（`node lib/session-roles.js`），被 import 时不执行。
if (process.argv[1] && process.argv[1].endsWith('session-roles.js')) {
  // #151：clearMarks() 无条件拒写生产路径，所以自检必须有自己的临时 DSH_COORDINATE_DIR。
  // 直接手跑时没有注入，就用临时目录把自己重跑一遍（子进程读到的才是临时路径）。
  if (!process.env.DSH_COORDINATE_DIR) {
    const tmp = mkdtempSync(join(tmpdir(), 'cs-roles-demo-'));
    const child = spawnSync(process.execPath, [process.argv[1]], {
      env: { ...process.env, DSH_COORDINATE_DIR: tmp },
      stdio: 'inherit',
    });
    rmSync(tmp, { recursive: true, force: true });
    process.exit(child.status ?? 1);
  }

  const assert = (cond, msg) => { if (!cond) throw new Error(`FAIL: ${msg}`); };
  const id = `cs-selftest-${Date.now().toString(36)}`;
  const repo = 'C:/demo-repo';
  const worktree = `${repo}/.Concerto/worktrees/issue-9001`;

  clearMarks();
  markChild(id, { role: 'implementer', writeScope: ['src/**'], taskId: 't1', label: 'issue:9001', parentId: 'p1', worktree });
  assert(markOf(id)?.role === 'implementer', 'mark is readable in-process');

  // 模拟冷恢复：清掉进程内快表，只剩落盘副本
  MARKS.clear();
  const revived = markOf(id);
  assert(revived?.role === 'implementer', 'role survives a cold start');
  assert(revived?.writeScope.length === 1 && revived.writeScope[0] === 'src/**', 'writeScope survives');
  assert(revived?.parentId === 'p1', 'parentId survives');

  // 草稿副本路径也要活过冷启动：审校会话重启后闸还得认得它唯一的可写目录。
  markChild(id, { role: 'reviewer', label: 'issue:9001', worktree, scratch: 'C:/demo-repo/.Concerto/tmp/review-9001-abc' });
  MARKS.clear();
  assert(markOf(id)?.scratch === 'C:/demo-repo/.Concerto/tmp/review-9001-abc', 'scratch survives a cold start');

  // 抹除带归属：issue 对得上才删。
  unmarkChild(id, { issue: '9001', repo });
  MARKS.clear();
  assert(markOf(id) === undefined, 'unmark clears the persisted copy too');

  console.log('session-roles: demo OK');
}
