// lib/session-classify.js — 判活唯一入口（#172 状态机 A，按 docs/state-machine-design.md §2/§3/§5 落地）。
//
// 现场（#172 备单时 grep 过）：三态判活只有一处真实调用（lib/tools-concerto-set.js 的换绑闸），
// 它直接调 lib/executor.js 的 childLiveness。本模块把「判活 + 证据分层 + 证据快照落日志」
// 收成一个入口：任何调用点要判「这会话还在不在」，都走 classify()，不在调用点各判一遍。
//
// 对外是四态（#224 加了 RESUMABLE）：'alive' | 'dead' | 'resumable' | 'unknown'。
// RESUMABLE = 没在跑、但没结算（被宿主重启/429/停摆打断）⇒ 能唤醒续跑，不许当尸体换绑。
// UNKNOWN 的落地形态叫 QUARANTINED（§3）——
// 是一等公民，下游固定三拒（不复用 / 不换绑 / 不释放写权），调用方无权覆盖。
//
// 证据分层（§1）：
//   E1 实时运行集：DSH → 执行器运行集（executor.js 的 childLiveness，alive 只可能来自这里）；
//                  CLI → `.Concerto/runtime/live-<executor>-<bootId>.json` 心跳文件（写者 = lib/executor.js
//                  的 CLI 心跳，本模块只读）。**每条自带时间戳**，形状照 §1 原文：
//                  `{live:[{sid,parentId,at}], gone:[{sid,parentId,at}]}`；
//                  单条 `now − at > 阈值` ⇒ 该条作废，绝不当成 DEAD（§1 E1 行原文）。
//                  顶层 `at` 不是契约的一部分 —— 只认每项自己的 `at`（否则读侧与写者各写一套）。
//   E2 文件系统父子归属 / gone 映射：**不得单独判 DEAD**，只能把 UNKNOWN 加强为 LIVE（E2 本义）。
//                       gone 区是另一回事：心跳文件里的 `gone:[{sid,parentId,at}]` 由写入者在
//                       **结算/中止**时显式声明，是观测不是推断 —— `sid ∈ gone ∧ 该条新鲜` ⇒ DEAD
//                       （§12.1 契约 + §14.1 钉死边界）。**禁止由「live 里消失」推断 gone**：
//                       进程崩了没来得及写 gone，它既不在 live 也不在 gone ⇒ UNKNOWN（隔离，不回收）。
//                       CLI 的死证 = 亲眼看到进程退出的 gone 集 ⇒ 等价于 gone 记录 ⇒ 允许直通 DEAD（I11 口径：
//                       「live 里没有」不是证据；执行器明说结束才是）。
//                       DSH 的 `dead` **只证明「没在跑 ∧ 在它自己的父目录里找得到」**（§1 的 E1 排除 ∧
//                       E2 归属），它不区分「结算式结束」与「被宿主重启杀掉的中断式结束」—— 两者在目录里
//                       长得一模一样（#224 现场：#187 的会话可续跑，却被当尸体换绑）。所以 DSH 的 dead 还要
//                       再读一次**会话日志自己的结束记录**（真字段，不是推断）：
//                         最后一轮 `turn/end` 正常收尾 ⇒ DEAD；
//                         有 `turn/start` 没收尾 / `turn/end` 非正常收尾 ⇒ RESUMABLE（能唤醒续跑，不许换绑）；
//                         日志读不出（删除 / 迁移 / 旧格式）⇒ UNKNOWN（缺失不得当死亡证据）。
//                       「怎么算正常收尾」只认 lib/dispatch.js 的 stopReasonText（正常集唯一出处）。
//   E3 台账 marks：曾经存在过，永不单独判活；本模块不读它（反证 2：判活只有一个读口）。
//   E4 启动快照/缓存/别的进程的文件：永远不是证据。
//
// **bootId 身份隔离（§5 / I10）**：live 文件名里编进程身份 `live-<executor>-<bootId>.json`。
// classify 只认与本进程 BOOT_ID 一致的文件；不一致即「别的进程遗留（含伪造）」→ 该文件不作数，
// 本次判定按「没有 E1 证据」处理（→ UNKNOWN），并在观测日志记一条 `E4`。
// 反证：把这段校验删掉，伪造文件里的 sessions 就能把 UNKNOWN 抬成 LIVE，用例立刻红。
// DSH 执行器走进程内运行集，别给它造 live 文件（§5 明写）。

import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { childLiveness } from './executor.js';
import { stopReasonText } from './dispatch.js';
import { lettersRoot } from './concerto-letters.js';

/** E1 阈值（§1）：随执行器心跳间隔定，默认 30s；不是运行时旋钮。 */
export const DEFAULT_FRESH_MS = 30 * 1000;

/** 时钟容差：at 比当前时间还晚超过这个值视为时钟回拨，读数作废。 */
const CLOCK_SKEW_MS = 2 * 60 * 1000;

/**
 * E1 心跳目录（相对仓库根）+ 文件名前缀（§5：`live-<executor>-<bootId>.json`）。
 *
 * #172 二审：心跳落在 **`.Concerto/` 里面**，不是仓根的 `runtime/`。理由不是好看，是它会被
 * 当成改动：仓根 `runtime/` 不在 `.gitignore`（只忽略 `.Concerto/`）→ 副本里出现
 * `?? runtime/live-*.json` 就命中 `pendingPaths` 判 `DIRTY_COPY` 拒合自己的单，
 * `commitWorktreePending` 还会把它 add 进提交；落主仓根则制造 `USER_DRIFT`。
 * `.Concerto/` 与 `**` 前缀的同名规则本来就全忽略，心跳因此天然不可见。
 */
export const LIVE_DIR = '.Concerto/runtime';
const LIVE_PREFIX = 'live-';

/**
 * 心跳根 == 台账根（#172 二审核心）：**读写两侧只调这一个函数**。
 *
 * 旧写法是「cwd 往上第一个带 `.Concerto` 的目录」—— 真实派单 cwd 是副本，副本常自带
 * `.Concerto/`（工具会在副本里写 tmp/knowledge），于是写者落 `<副本>/runtime/`、读者按主仓读，
 * 落点随布局漂移：副本自带 `.Concerto` ⇒ 读者恒 UNKNOWN，干净副本 ⇒ 读者才看得见。
 * 复用 `lettersRoot`（信件/台账同款归一）：`.Concerto/worktrees/<x>` 剪回主仓根，
 * 否则向上找带 `.Concerto` 的目录。**禁止**在任一侧加「cwd 是副本就…」的特判。
 *
 * @param {string} dir 子会话 cwd 或仓根都行
 * @returns {string} 主仓根（判不出时原样返回入参）
 */
export function livenessRoot(dir) {
  // 再 resolve 一次：lettersRoot 剪路径时保留 POSIX 分隔符，调用方拿到的根必须只有一种形态，
  // 否则「写侧根 == 读侧根」的字符串比较会在 Windows 上假红/假绿。
  return resolve(lettersRoot(dir));
}

/** 异代心跳的垃圾年龄（#172 二审）：超期即当垃圾留痕，不再每轮记 E4。 */
export const FOREIGN_GARBAGE_MS = 60 * 60 * 1000;

/**
 * 本进程 bootId（§5：仅本进程启动时生成、只活在内存）。
 * 宿主若按每次启动注入 `DSH_BOOT_ID` 就用它；否则 `pid:进程启动时刻`（同进程恒定，重启即变）。
 * 模块加载时算一次并冻结 —— 同进程的读侧必须永远比对同一个值。
 */
export const BOOT_ID = String(
  process.env.DSH_BOOT_ID || `${process.pid}:${Math.round(Date.now() - process.uptime() * 1000)}`,
);

/**
 * 归一化毫秒时间戳：收毫秒数或 ISO 串，判不出返回 null（不猜）。
 * @param {number|string|undefined} value
 * @returns {number|null}
 */
export function normalizeAtMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value.trim());
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/** 文件名安全化：bootId 里的 `:` 在 Windows 上会落成 NTFS 数据流，换成 `-`（只影响文件名）。 */
function fileKey(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9_.-]/g, '-');
}

/** 拼进正则的参数先转义（工作区规则：#6 会撞 #60-#69）。 */
function escapeRe(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 心跳文件名：`live-<executor>-<bootId>.json`。 */
export function liveFile(executorName, boot = BOOT_ID) {
  return `${LIVE_PREFIX}${fileKey(executorName)}-${fileKey(boot)}.json`;
}

/**
 * 读 E1 心跳（只读；写者只能是执行器心跳进程，§1/§10）。绝不写、绝不刷新。
 *
 * 文件名里的 bootId 是本函数唯一的准入判据：`boot !== 本进程 BOOT_ID` 的文件一律不进
 * `mine`，而是进 `foreign` 并带上 `code:'E4'` 的污染标注 —— 内容写得再像活会话也不作数。
 *
 * @param {string} root 仓库根（心跳在 `<root>/.Concerto/runtime/`）
 * @param {string} executorName 执行器名（'dsh' / 'cli'）
 * @param {object} [opts]
 * @param {string} [opts.boot] 本进程 bootId（测试注入）
 * @returns {{mine: {at:number|null, sessions:string[], file:string}|null,
 *            foreign: {file:string, boot:string, reason:string}[], e4: {code:string, reason:string, file:string}[]}}
 */
/** 心跳文件里一条记录归一化：`{sid, parentId, at}`（形状照 §1；`at` 判不出就是 null，不猜）。 */
function normalizeEntry(item) {
  return {
    sid: String(item?.sid ?? item?.id ?? '').trim(),
    parentId: String(item?.parentId ?? '').trim(),
    at: normalizeAtMs(item?.at),
  };
}

/**
 * 读 E1 心跳（只读；写者只能是执行器心跳进程，§1/§10）。绝不写、绝不刷新。
 *
 * 契约形状照 §1 原文：`{live:[{sid,parentId,at}], gone:[{sid,parentId,at}]}` —— **每条自带
 * `at`**，顶层 `at` 不作数（#172 审校：读侧只认顶层 `at`，写者按 §1 写入就恒 stale）。
 *
 * 文件名里的 bootId 是本函数唯一的准入判据：`boot !== 本进程 BOOT_ID` 的文件一律不进
 * `mine`，而是进 `foreign` 并带上 `code:'E4'` 的污染标注 —— 内容写得再像活会话也不作数。
 *
 * @param {string} root 仓库根（心跳在 `<root>/.Concerto/runtime/`）
 * @param {string} executorName 执行器名（'dsh' / 'cli'）
 * @param {object} [opts]
 * @param {string} [opts.boot] 本进程 bootId（测试注入）
 * @returns {{mine: {sessions:{sid:string,parentId:string,at:number|null}[], gone:object[], file:string}|null,
 *            foreign: {file:string, boot:string, reason:string}[], e4: {code:string, reason:string, file:string}[]}}
 */
export function readLiveEvidence(root, executorName, opts = {}) {
  const boot = fileKey(opts.boot ?? BOOT_ID);
  const nowMs = Number.isFinite(opts.now) ? opts.now : Date.now();
  const out = { mine: null, foreign: [], e4: [] };
  // 根归一与写者同源（livenessRoot）：调用方传副本路径也读同一份，不会因布局不同恒 UNKNOWN。
  const dir = root ? join(livenessRoot(root), LIVE_DIR) : '';
  if (!dir) return out;
  let names;
  try {
    if (!existsSync(dir)) return out;
    names = readdirSync(dir);
  } catch {
    // `.Concerto/runtime` 是普通文件之类 ⇒ ENOTDIR：判不了，按「没有 E1 读数」处理（absent）。
    // 闸宁可判不出（→ UNKNOWN），也不能把 IO 错误抛给调用点变成工具异常。
    out.unreadable = true; // 留痕：证据里能分清「没有心跳文件」与「心跳目录读不了」
    return out;
  }
  // 拼串而非模板插值：两个片段都已过 fileKey/escapeRe，且这样不必进自指白名单（#172）。
  const pattern = new RegExp('^' + LIVE_PREFIX + escapeRe(fileKey(executorName)) + '-(.+)\\.json$');
  for (const name of names) {
    const hit = name.match(pattern);
    if (!hit) continue;
    if (hit[1] !== boot) {
      // 别的进程（含伪造）的心跳：E4 —— 永远不是证据。
      const reason = `live 文件 bootId 与本进程不符（${hit[1]} ≠ ${boot}），按上一代/异进程遗留处理，不作证据`;
      // 老化复位（#172 二审）：异代文件残留会让本代每次判活都记 E4，「异进程伪造」信号退化成噪声。
      // 超期（mtime 早于 FOREIGN_GARBAGE_MS）当垃圾：仍进 foreign 留痕，但不进 e4。
      // 真伪造的文件 mtime 必然是新的，照样 E4 —— 该响的还响，老残留不再扰民。
      let aged = false;
      try { aged = nowMs - statSync(join(dir, name)).mtimeMs > FOREIGN_GARBAGE_MS; } catch { aged = false; }
      out.foreign.push({ file: name, boot: hit[1], reason, aged });
      if (!aged) out.e4.push({ code: 'E4', reason, file: name });
      continue;
    }
    try {
      const raw = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      out.mine = {
        sessions: (Array.isArray(raw?.live) ? raw.live : []).map(normalizeEntry).filter((item) => item.sid),
        gone: (Array.isArray(raw?.gone) ? raw.gone : []).map(normalizeEntry).filter((item) => item.sid),
        file: name,
      };
    } catch {
      out.mine = { sessions: [], gone: [], file: name }; // 本代文件坏了：没有可用的 E1 读数
    }
  }
  return out;
}

/**
 * E1 读数的新鲜度：'fresh' | 'stale' | 'absent'。
 * 入参是**单条**记录（`{at}`，live 区与 gone 区同一口径，§12.2）。
 * absent = 没读到本代文件；stale = 过期 / 时钟回拨 / 读不出 at —— 该条作废（§1：降 UNKNOWN，不降 DEAD）。
 * @param {{at:number|null}|null} entry 一条记录（live 项或 gone 项）
 * @param {number} now 当前毫秒（测试可注入）
 * @param {number} [maxAgeMs] 阈值，缺省 DEFAULT_FRESH_MS
 * @returns {'fresh'|'stale'|'absent'}
 */
export function freshnessOf(entry, now, maxAgeMs = DEFAULT_FRESH_MS) {
  if (!entry) return 'absent';
  const atMs = entry.at;
  if (atMs === null || !Number.isFinite(atMs)) return 'stale';
  if (now - atMs > maxAgeMs) return 'stale';
  if (atMs - now > CLOCK_SKEW_MS) return 'stale'; // 时钟回拨：未来的读数不作数
  return 'fresh';
}

/**
 * DSH 会话日志的落点（宿主写的真文件，不是我们的推断）：`<home>/.dsh/sessions/<workspace>/<sid>/session.v4.jsonl.zstd`。
 * `DSH_HOME` 会覆盖 `~/.dsh`（与 lib/concerto-director.js 同一口径），测试据此指到临时目录。
 * @param {{sessionRoot?:string}} [opts]
 * @returns {string}
 */
export function dshSessionsRoot(opts = {}) {
  const explicit = String(opts.sessionRoot ?? '').trim();
  if (explicit) return explicit;
  const home = String(process.env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh');
  return join(home, 'sessions');
}

/** 会话日志文件名（宿主的格式：多帧 zstd，帧按 JSONL 行边界追加）。明文名仅用于同目录夹具/旧日志。 */
export const DSH_SESSION_FILE = 'session.v4.jsonl.zstd';
const DSH_SESSION_PLAIN = 'session.v4.jsonl';

/**
 * 会话 id 必须是可安全充当单个路径段的值：拒绝空串、`.`/`..`、路径分隔符、盘符/冒号、绝对路径与控制字符。
 * 只做「能不能当路径段」的判断，不认这是否是真实存在的会话。
 */
export function isSafeSessionId(childId) {
  const sid = String(childId ?? '').trim();
  if (!sid || sid === '.' || sid === '..') return false;
  if (/[\\/:*?"<>|\0]/.test(sid)) return false;
  if (isAbsolute(sid)) return false;
  return true;
}

/** zstd 帧头魔数（小端序列 `28 B5 2F FD`）。 */
const ZSTD_MAGIC = 0xfd2fb528;

/**
 * 解会话日志（#224）：宿主按帧追加，最后一次 append 可能只写了一半（崩溃 / 断电 / 被杀）。
 * 整份解不出时按帧头切分逐帧解、把解不开的那截丢掉 —— 否则一次崩溃就把整份日志判成「读不出」，
 * 该续跑的会话降成 UNKNOWN，反而连派单都过不去（比旧行为更糟）。
 * ponytail: 帧头魔数若凑巧出现在压缩数据里，那一段会被切错并丢掉一帧；概率 1/2^32 量级，
 *   丢帧后判定方向仍保守（读不全是「不判死」，不是「判死」）。
 * @param {Buffer} buf 日志原始字节
 * @returns {string} 解出的 JSONL 文本（可能只到最后一个完整帧）
 */
function decodeSessionLog(buf) {
  try {
    return zstdDecompressSync(buf).toString('utf8');
  } catch (whole) {
    const starts = [];
    for (let i = 0; i + 4 <= buf.length; i += 1) {
      if (buf.readUInt32LE(i) === ZSTD_MAGIC) starts.push(i);
    }
    if (starts[0] !== 0) starts.unshift(0);
    const parts = [];
    for (let i = 0; i < starts.length; i += 1) {
      const end = i + 1 < starts.length ? starts[i + 1] : buf.length;
      try {
        parts.push(zstdDecompressSync(buf.subarray(starts[i], end)).toString('utf8'));
      } catch { /* 这半帧是坏尾：跳过，前面完整帧的记录照样算数 */ }
    }
    if (!parts.length) throw whole;
    return parts.join('');
  }
}

/**
 * 找到某个会话的日志文件（找不到返回空串）。会话在哪个 workspace 下由宿主决定，我们不知道，
 * 所以按 `<root>/<workspace>/<sid>/` 扫一层 —— 目录名两种形态都认（`<sid>` / `session-<sid>`）。
 * 先扫遍所有 workspace 找 zstd 日志，再回落同目录明文 `session.v4.jsonl`：明文夹具不得遮蔽可读的 zstd 日志。
 * 只读，扫不动就当找不到（判不出 ≠ 死亡）。
 * @param {string} childId 会话 id
 * @param {{sessionRoot?:string}} [opts]
 * @returns {string} 绝对路径或 ''
 */
export function findDshSessionLogs(childId, opts = {}) {
  const sid = String(childId ?? '').trim();
  if (!isSafeSessionId(sid)) return [];
  const root = resolve(dshSessionsRoot(opts));
  let spaces;
  try {
    spaces = readdirSync(root, { withFileTypes: true }).filter((item) => item.isDirectory());
  } catch { return []; }
  const out = [];
  for (const name of [DSH_SESSION_FILE, DSH_SESSION_PLAIN]) {
    for (const space of spaces) {
      const spaceRoot = resolve(root, space.name);
      const spaceRel = relative(root, spaceRoot);
      if (!spaceRel || spaceRel.startsWith('..') || isAbsolute(spaceRel)) continue;
      for (const dir of [sid, `session-${sid}`]) {
        const file = resolve(spaceRoot, dir, name);
        const rel = relative(spaceRoot, file);
        if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
        if (existsSync(file) && !out.includes(file)) out.push(file);
      }
    }
  }
  return out;
}
export function findDshSessionLog(childId, opts = {}) { return findDshSessionLogs(childId, opts)[0] ?? ''; }

/**
 * 读会话日志自己的结束记录（#224）：结算式 vs 中断式。
 *
 * 只信真字段：每行一个事件（`{seq, type, data}`），`turn/start` 开一轮、`turn/end` 收一轮，
 * `turn/end.data.reason.kind` 为什么停（取值见 lib/dispatch.js 的 stopReasonText）。
 *   - 结算式：最后一次 turn/end 正常收尾（stopReasonText 认它）⇒ 这个会话真干完了。
 *   - 中断式：有 turn/start 没收尾，或 turn/end 不是正常收尾 ⇒ 宿主重启/429/停摆打断，能续跑。
 *   - 读不出（没有文件 / 解压失败 / 没有 turn/start）⇒ unknown：缺失不得当死亡证据。
 * @param {string} childId 会话 id
 * @param {{sessionRoot?:string}} [opts]
 * @returns {{kind:'settled'|'interrupted'|'unknown', file:string, why:string}}
 */
export function readSessionEnd(childId, opts = {}) {
  const file = findDshSessionLog(childId, opts);
  if (!file) return { kind: 'unknown', file: '', why: '找不到会话日志（判不出是结算式还是中断式结束）' };
  let text;
  try {
    const raw = readFileSync(file);
    text = /\.(zstd|zst)$/i.test(file) ? decodeSessionLog(raw) : raw.toString('utf8');
  } catch (error) {
    const code = error?.code ?? error?.message ?? 'zstd 解压失败';
    return { kind: 'unknown', file, why: `会话日志读不出（${code}）` };
  }
  let lastStart = 0;
  let lastEnd = null;
  for (const line of text.split('\n')) {
    const raw = line.trim();
    if (!raw) continue;
    let ev;
    try { ev = JSON.parse(raw); } catch { continue; } // 半截行（刚好在写）按读不出处理，不猜
    const type = String(ev?.type ?? '');
    const seq = Number(ev?.seq ?? 0);
    if (type === 'turn/start') lastStart = seq;
    else if (type === 'turn/end') lastEnd = { seq, kind: String(ev?.data?.reason?.kind ?? '') };
  }
  if (!lastEnd || (lastStart && lastEnd.seq < lastStart)) {
    return lastStart
      ? { kind: 'interrupted', file, why: `最后一轮（turn/start seq ${lastStart}）没有收尾记录：宿主关闭或进程终止` }
      : { kind: 'unknown', file, why: '会话日志里没有 turn/start（不是一次可判读的 run）' };
  }
  const failure = stopReasonText(lastEnd.kind);
  if (!failure) return { kind: 'settled', file, why: `turn/end 正常收尾（${lastEnd.kind || '未给原因'}，seq ${lastEnd.seq}）` };
  return { kind: 'interrupted', file, why: `turn/end 非正常收尾：${failure}（seq ${lastEnd.seq}）` };
}

/**
 * 一个会话的度量（#371）：工具调用次数、整段会话时长、token 总量。
 *
 * 为什么要机器记：实现者自己写的报告永远说「很顺利」，而 41 分钟 / 13M 输入 token / 6 个文件
 * 一个都没提交这种事实只有日志里有。结算时把这三个数写进报告尾部，异常由主管在 watcher 侧看
 * steps/duration 决定 kill —— **只记录，不设上限、不 deny**（#342 那种合法长任务步数就 100+）。
 *
 * 口径（都取真字段，不推断；**都不是「工作量」**，别把这两个数当同一件事读）：
 *   - steps = `tool/call` 事件数（= 工具调用次数；宿主的 step 是「模型回合」，两者不等价）
 *   - durationMs = 首个 `turn/start` → 最后一条事件的时间戳 = **墙钟跨度**，含等待唤醒、排队与退避，
 *     不区分「在干活」和「在等人」：没人叫它就在那儿耗着，这个数照涨
 *   - tokens = Σ `assistant/message.data.usage.totalTokens`（缺则 input+output），**含 cacheRead 与输出**，
 *     不是 issue 里那句「13M 输入 token」的量法
 * 读不出（没有日志 / 解压失败 / 日志里没有 usage）一律 `'未知'` —— **不许写 0**：
 * 「0 token 的会话」是比缺数据更糟的假事实。
 *
 * 已知上限（#371 审校记录，本轮不修）：这里是**同步** `readFileSync` + 逐行 `JSON.parse`，整份日志
 * 一次进内存。量级是实打实的 —— 主管会话日志 136.6MB 读一次 2.5s；worker（本函数的正当调用对象）
 * 小一到两个量级，但结算路径上同步读仍会阻塞事件循环一次。要收口就改成异步/流式（调用方
 * `settleIssue` 本身是 async，能直接 await），那是另一条 issue 的范围；在那之前，**调用方必须保证
 * 传进来的 id 是 worker 自己的**，别把主管会话喂进来 —— 那正是 #371 审校抓到的那处错。
 *
 * @param {string} childId 会话 id
 * @param {{sessionRoot?:string}} [opts]
 * @returns {{file:string, steps:number|'未知', durationMs:number|'未知', tokens:number|'未知'}}
 */
export function sessionMetrics(childId, opts = {}) {
  const file = findDshSessionLog(childId, opts);
  const unknown = { file, steps: '未知', durationMs: '未知', tokens: '未知' };
  if (!file) return unknown;
  let text;
  try {
    const raw = readFileSync(file);
    text = /\.(zstd|zst)$/i.test(file) ? decodeSessionLog(raw) : raw.toString('utf8');
  } catch { return unknown; }
  let steps = 0;
  let tokens = 0;
  let sawUsage = false;
  let firstTurnAt = 0;
  let lastAt = 0;
  for (const line of text.split('\n')) {
    const raw = line.trim();
    if (!raw) continue;
    let ev;
    try { ev = JSON.parse(raw); } catch { continue; } // 半截行（刚好在写）不算数，不猜
    const type = String(ev?.type ?? '');
    const at = Number(ev?.time ?? 0);
    if (Number.isFinite(at) && at > 0) lastAt = at;
    if (type === 'turn/start') {
      if (!firstTurnAt && Number.isFinite(at) && at > 0) firstTurnAt = at;
      continue;
    }
    if (type === 'tool/call') { steps += 1; continue; }
    if (type !== 'assistant/message') continue;
    const usage = ev?.data?.usage;
    const total = Number(usage?.totalTokens ?? NaN);
    if (Number.isFinite(total)) { tokens += total; sawUsage = true; continue; }
    if (!usage) continue;
    const io = Number(usage.inputTokens ?? 0) + Number(usage.outputTokens ?? 0);
    if (Number.isFinite(io)) { tokens += io; sawUsage = true; }
  }
  return {
    file,
    steps,
    durationMs: firstTurnAt && lastAt > firstTurnAt ? lastAt - firstTurnAt : '未知',
    tokens: sawUsage ? tokens : '未知',
  };
}

/**
 * 结算报告尾部那一行（#371）：只记录，供 watcher 侧看「哪类单在烧钱」。
 *
 * 口径写进这一行本身（#371 审校）：`tokens` 是每次请求 `usage.totalTokens` 求和（含缓存读与输出），
 * `durationMs` 是首个 `turn/start` 到末事件的**墙钟跨度**（含被唤醒等待）—— 都不是 issue 里那句
 * 「41 分钟 / 13M 输入 token」的量法，不写清楚，事后读报告的人会把它们当工作量。
 */
export function sessionMetricsLine(metrics) {
  if (!metrics) return '';
  return `- 会话度量：steps=${metrics.steps}｜durationMs=${metrics.durationMs}｜tokens=${metrics.tokens}`
    + '（steps=工具调用次数；durationMs=首个 turn/start→末事件，含等待唤醒；tokens=Σ usage.totalTokens，含缓存读与输出）';
}

/**
 * 判活唯一入口。
 *
 * 判定顺序（§14.1，固定，不许重排）：
 *   1. sid ∈ live ∧ 新鲜（或执行器 E1 直接给 alive）→ alive
 *   2. sid ∈ gone ∧ 该条新鲜（或执行器给 dead）      → dead
 *      （DSH 的 dead 先过会话日志：#224 —— 中断式结束改判 resumable，日志读不出改判 unknown）
 *   3. 其余（既不在 live 新鲜集、也不在 gone）        → unknown（QUARANTINED）
 * gone 只在结算/中止时由写入者显式写入，**禁止由「live 里消失」推断**：进程崩了没来得及写 gone，
 * 就走第三行隔离，自动路径不许回收。
 * 另：执行器判不出时若目录里只有**异进程** live 文件（E4），即使内容声称活着也只给 unknown，
 * 并记一条 E4 —— 反证 2 就钉在这里。
 *
 * @param {object|null} executor 执行器（lib/executor.js 造出来的那种；缺 liveness 就判不出）
 * @param {string} childId 被判会话
 * @param {object} [opts]
 * @param {string} [opts.root] 仓库根或子会话 cwd（先过 `livenessRoot` 归一到主仓根，再读 `.Concerto/runtime/live-*.json`；缺省不读文件层）
 * @param {string} [opts.executorName] 执行器名，缺省取 `executor.kind`
 * @param {string} [opts.parentId] 被判会话自己的父会话 id（透传执行器，E2 归属用）
 * @param {number} [opts.freshMs] E1 阈值
 * @param {number} [opts.now] 当前毫秒（测试注入）
 * @param {string} [opts.sid] 发起判活的会话 id（进证据快照）
 * @param {string} [opts.layer] 证据层名（进证据快照）
 * @param {string} [opts.boot] 本进程 bootId（测试注入；同时用于 live 文件名比对）
 * @param {string} [opts.sessionRoot] DSH 会话日志根（#224；缺省 `DSH_HOME` → `~/.dsh` 下的 `sessions/`）
 * @param {boolean} [opts.typed] 被判会话的登记是 `provenance:'typed'`（#191）：它是名字不是身份，
 *   不构成 E1/E2 —— 判定只出 UNKNOWN（永不 LIVE，也不借父会话目录得出 DEAD）
 * @returns {Promise<{verdict:'alive'|'dead'|'resumable'|'unknown',
 *   evidence:{at:string, sid:string, layer:string, inputs:string, verdict:string, code:string}}>}
 *   `inputs` 是压平后的单个 JSON 串（工作区规则：证据日志入参必须压平、不可被调用方覆盖 ——
 *   字段全部在本函数内从入参现算，不接受调用方塞进来的 inputs/verdict/code）。
 */
export async function classify(executor, childId, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const freshMs = Number.isFinite(opts.freshMs) ? opts.freshMs : DEFAULT_FRESH_MS;
  const key = String(childId ?? '').trim();
  const executorName = String(opts.executorName ?? executor?.kind ?? 'unknown');
  const live = readLiveEvidence(opts.root, executorName, { boot: opts.boot ?? BOOT_ID, now });
  // live 区按条判新鲜（与 gone 区同一口径，§12.2）：整批不看顶层 at，只认每条自己的时间戳。
  const liveFresh = (live.mine?.sessions ?? []).filter(
    (item) => freshnessOf(item, now, freshMs) === 'fresh',
  );
  const inLive = liveFresh.some((item) => item.sid === key);
  // gone 区：写入者（结算/中止）显式声明的死亡观测，每项自带 at，与 E1 同口径过期（§12.2）。
  // 「live 里没有」不是证据 —— 崩溃没来得及写 gone 就是空集，落第三行 UNKNOWN（§14.1 反例）。
  const goneFresh = (live.mine?.gone ?? []).filter(
    (item) => freshnessOf(item, now, freshMs) === 'fresh',
  );
  const inGone = goneFresh.some((item) => item.sid === key);

  const exec = await childLiveness(executor, key, { parentId: opts.parentId });
  // #224：DSH 执行器的 `dead` 只说明「没在跑 ∧ 在它自己的父目录里找得到」，不区分结算式与被
  // 宿主重启杀掉的中断式 —— 后者能唤醒续跑，当尸体换绑等于白白扔掉一个还在的会话。所以 DSH 的死证
  // 要再读一次会话日志自己的结束记录（真字段）：中断式 → resumable，读不出 → unknown（缺失不当证据）。
  // CLI 的 gone 是写入者亲见进程退出、不是推断，语义不变（仍直通 dead）。
  const end = exec === 'dead' && executorName === 'dsh'
    ? readSessionEnd(key, { sessionRoot: opts.sessionRoot })
    : null;
  const execVerdict = !end ? exec
    : end.kind === 'interrupted' ? 'resumable'
      : end.kind === 'settled' ? 'dead' : 'unknown';
  let verdict;
  if (exec === 'alive' || inLive) verdict = 'alive';
  else if (execVerdict === 'resumable') verdict = 'resumable';
  else if (execVerdict === 'dead' || inGone) verdict = 'dead';
  else verdict = 'unknown';
  // #191（lead 拍板 ③）：`typed` 只是调用方手里的名字，不构成任何判活证据 —— 它连 E1/E2 都不该有：
  // 一个名字可以随手写成某个真会话的 id 或挂上一个真父会话（E2 就是靠 parentId 翻目录扫出来的）。
  // 所以按 typed 判时**只出 UNKNOWN**（连 DEAD 都不给：死证也是借别人的目录借来的）→ 换绑必须人工
  // rebind=true + operator，不许由 typed 名字自己走成自动换绑。
  const typed = opts.typed === true;
  if (typed) verdict = 'unknown';

  // E4：目录里有异进程心跳 —— 判定不许建立在它上面；日志必须留痕（药方是「谁读的、读到了什么」）。
  // 心跳目录读不了（ENOTDIR 等）单独记 E1-unreadable：判不了 ≠ 没有文件，观测里要分得清。
  const code = live.e4.length ? 'E4' : (live.unreadable ? 'E1-unreadable' : '');
  const inputs = JSON.stringify({
    childId: key,
    parentId: String(opts.parentId ?? ''),
    executor: executorName,
    exec,
    typed,
    e1: { fresh: liveFresh.length, file: live.mine?.file ?? '', entries: live.mine?.sessions.length ?? 0, inLive, unreadable: live.unreadable === true },
    gone: { entries: goneFresh.length, inGone },
    // #224：DSH 的死证补读会话日志后的结论（kind/why 进证据快照，回执据此解释「为什么不是 dead」）。
    end: end ? { kind: end.kind, why: end.why, session: end.file ? basename(dirname(end.file)) : '' } : null,
    foreign: live.foreign.map((item) => item.file),
    freshMs,
    boot: fileKey(opts.boot ?? BOOT_ID),
    now,
  }).replace(/[\r\n\t]+/g, ' ');
  return {
    verdict,
    evidence: {
      at: new Date(now).toISOString(),
      sid: String(opts.sid ?? ''),
      layer: String(opts.layer ?? ''),
      inputs,
      verdict,
      code,
    },
  };
}

/**
 * 证据快照写**既有**闸观测通道 `.Concerto/tool-gate.log`（§12.4：字段 `{at,sid,layer,inputs,verdict}`
 * 固定，不新开通道 —— 新通道没有消费方）：
 *   at \t classify:<verdict> \t sid \t classify \t layer \t inputs \t code \t (空)
 * 第 2 列加 `classify:` 前缀，别的消费方按 verdict 过滤 `allow/deny` 时不会把判活行当写闸判定；
 * 第 4 列放通道名 `classify`，一行 `grep -P '\tclassify\t'` 就能把判活快照挑出来。
 * 写不进去不影响判定本身。
 * @param {string} root 仓库根
 * @param {{at:string,sid:string,layer:string,inputs:string,verdict:string,code?:string}} evidence
 * @returns {void}
 */
export function logClassify(root, evidence) {
  try {
    // 观测日志与心跳同根（livenessRoot）：调用方传副本 cwd 时也落主仓 `.Concerto/`，
    // 不会在副本里另生一份 tool-gate.log（那同样会变成副本里的未提交改动）。
    const base = root ? livenessRoot(root) : '';
    if (!base || !existsSync(join(base, '.Concerto'))) return;
    const flat = (value) => String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim();
    appendFileSync(
      join(base, '.Concerto', 'tool-gate.log'),
      [flat(evidence?.at), `classify:${flat(evidence?.verdict)}`, flat(evidence?.sid), 'classify',
        flat(evidence?.layer), flat(evidence?.inputs), flat(evidence?.code), ''].join('\t') + '\n',
    );
  } catch { /* 观测失败不影响闸 */ }
}

// ---- 反证 2 的模块白名单：允许出现 `readMarksFile(` 的 lib 模块 ----
// 判活只能有一个读口（classify）：禁的是「绕过 classify 去读 marks 判 LIVE/DEAD」，
// 不是禁「记账读 marks」。白名单显式列出，绕过就得改这个常量，改常量会进 diff 被看到。
export const MARK_READ_ALLOWED = Object.freeze({
  // ① 记账写入 / 归属：mutate、ORPHAN 补登、unmark 双 API、墓碑通道都在这一个模块里，
  //    读 marks 是为了写盘、冷恢复与「这个键被谁占着」，不是为了判活。
  'session-roles.js': '记账写入/归属模块（mutate、ORPHAN 补登、unmark、墓碑）：读 marks 只用于写与归属',
  // ② 判活唯一入口自身
  'session-classify.js': 'classify() 唯一实现模块',
});

/**
 * 反证 1/3（入口收敛）的扫描器：`lib/**.js` 里除白名单外不得出现「直接判活」的写法。
 * 自检与 `test/session-classify.test.mjs` 都调它 —— 各抄一份扫描逻辑就会漂移。
 * 覆盖 `lib/adapters/**`（以前只扫 lib 顶层，抄近路藏在适配器里就漏了）。
 *
 * ponytail: 匹配的是字面调用 `childLiveness(` / 心跳文件名拼串，拦不住「换个名字再调」的绕行；
 * 语义判活没法静态判（§14.3 已裁决不写语义 lint），真绕行靠审校 diff 看。
 * @param {string} libDir lib 目录绝对路径
 * @returns {Promise<string[]>} 违规项 `相对路径:原因`
 */
export async function scanClassifyBypass(libDir) {
  const { readdir, readFile } = await import('node:fs/promises');
  const offenders = [];
  async function walk(dir, prefix) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { await walk(join(dir, entry.name), rel); continue; }
      if (!entry.name.endsWith('.js')) continue;
      if (entry.name === 'session-classify.js' || entry.name === 'executor.js') continue;
      const text = await readFile(join(dir, entry.name), 'utf8');
      if (/childLiveness\s*\(/.test(text)) offenders.push(`${rel}:childLiveness`);
      if (/readdirSync\([^)]*LOCALAPPDATA|live-\$\{/.test(text)) offenders.push(`${rel}:live-file`);
      if (/readMarksFile\s*\(/.test(text) && !MARK_READ_ALLOWED[entry.name]) offenders.push(`${rel}:readMarksFile`);
    }
  }
  await walk(libDir, '');
  return offenders;
}

// ---- 自检：node lib/session-classify.js ----
async function demo() {
  const { mkdtemp, mkdir, readFile, utimes, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { resolve } = await import('node:path');
  const assert = (cond, msg) => { if (!cond) throw new Error(`FAIL: ${msg}`); };

  const root = await mkdtemp(join(tmpdir(), 'session-classify-'));
  const liveDir = join(root, LIVE_DIR);
  await mkdir(liveDir, { recursive: true });
  await mkdir(join(root, '.Concerto'), { recursive: true });
  const now = 1_700_000_000_000;
  const aliveEx = { kind: 'fake', async liveness() { return 'alive'; } };
  const deadEx = { kind: 'fake', async liveness() { return 'dead'; } };
  const blindEx = { kind: 'cli', async liveness() { return 'unknown'; } };

  // ① normalizeAtMs：毫秒数 / ISO / 垃圾
  assert(normalizeAtMs(123) === 123, '毫秒数原样');
  assert(normalizeAtMs(new Date(now).toISOString()) === now, 'ISO → 毫秒');
  assert(normalizeAtMs('abc') === null && normalizeAtMs(undefined) === null && normalizeAtMs(0) === null, '判不出 → null');

  // ② 本代心跳：文件名带 bootId，读得出 live 区的 sid 与 gone 区（§1/§12.1 契约，每项自带 at）
  await writeFile(join(liveDir, liveFile('cli')), JSON.stringify({
    live: [{ sid: 'cli-1', parentId: '', at: now }],
    gone: [{ sid: 'cli-settled', parentId: 'p-1', at: now }],
  }));
  const mine = readLiveEvidence(root, 'cli');
  assert(mine.mine && mine.mine.sessions.some((item) => item.sid === 'cli-1' && item.at === now), '读本代心跳 live 区（每项自带 at）');
  assert(mine.mine.gone.length === 1 && mine.mine.gone[0].sid === 'cli-settled' && mine.mine.gone[0].parentId === 'p-1', '读本代心跳 gone 区（含 parentId）');
  assert(mine.foreign.length === 0 && mine.e4.length === 0, '本代文件不算污染');

  // ②′ 形状对齐：只有顶层 `at`、live 项没有 at 的文件（旧读侧的私有形状）⇒ 判不出新鲜 ⇒ UNKNOWN。
  //     这条钉住「读侧只认每项自己的 at」，写者按 §1 加顶层 at 不会让判定恒 stale。
  const flatRoot = await mkdtemp(join(tmpdir(), 'session-classify-flat-'));
  await mkdir(join(flatRoot, LIVE_DIR), { recursive: true });
  await writeFile(join(flatRoot, LIVE_DIR, liveFile('cli')), JSON.stringify({ at: now, live: [{ sid: 'cli-1' }] }));
  assert((await classify(blindEx, 'cli-1', { root: flatRoot, now })).verdict === 'unknown', '顶层 at 不是契约：live 项缺 at → UNKNOWN');

  // ③ 新鲜度：新鲜 / 过期 / 缺席 / 时钟回拨
  assert(freshnessOf(mine.mine.sessions[0], now) === 'fresh', '新鲜');
  assert(freshnessOf(mine.mine.sessions[0], now + DEFAULT_FRESH_MS + 1) === 'stale', '过期 → stale');
  assert(freshnessOf(null, now) === 'absent', '没文件 → absent（不是 fresh）');
  assert(freshnessOf({ at: now + CLOCK_SKEW_MS + 1 }, now) === 'stale', '时钟回拨 → stale');

  // ③′ 目录层坏掉（`runtime` 是普通文件）⇒ 不抛，按没有 E1 读数处理 → UNKNOWN
  const brokenRoot = await mkdtemp(join(tmpdir(), 'session-classify-broken-'));
  await mkdir(join(brokenRoot, '.Concerto'), { recursive: true });
  await writeFile(join(brokenRoot, LIVE_DIR), 'not a directory');
  assert((await classify(blindEx, 'cli-1', { root: brokenRoot, now })).verdict === 'unknown', 'runtime 是文件 → 不抛，UNKNOWN');

  // ③″ 心跳根与台账同源：#172 二审的落点漂移反证。副本 cwd 自带 `.Concerto/` 时，
  //     旧实现（cwd 往上第一个 `.Concerto`）会落副本、读侧按主仓读 → 恒 UNKNOWN。
  const repo = await mkdtemp(join(tmpdir(), 'session-classify-repo-'));
  const worktree = join(repo, '.Concerto', 'worktrees', 'issue-1');
  await mkdir(join(worktree, '.Concerto'), { recursive: true });
  // lettersRoot 剪路径时保留 POSIX 分隔符（Windows 上与 resolve 的形态不同），比较前统一 resolve
  assert(resolve(livenessRoot(worktree)) === resolve(repo), '副本 cwd 剥回主仓根');
  assert(resolve(livenessRoot(repo)) === resolve(repo), '主仓根原样');
  assert(join(livenessRoot(worktree), LIVE_DIR) === join(livenessRoot(repo), LIVE_DIR), '读写两侧落点相同');

  // ④ 反证 2（E4 污染）：另起一个只放「别的 bootId」live 文件的仓库，内容写得像活会话。
  //    断言 classify 仍给 UNKNOWN 且快照/日志带 E4 —— 删掉文件名 bootId 校验就会把它抬成 alive。
  const forgeRoot = await mkdtemp(join(tmpdir(), 'session-classify-forge-'));
  await mkdir(join(forgeRoot, LIVE_DIR), { recursive: true });
  await mkdir(join(forgeRoot, '.Concerto'), { recursive: true });
  const forged = liveFile('cli', 'boot-from-another-process');
  await writeFile(join(forgeRoot, LIVE_DIR, forged), JSON.stringify({ live: [{ sid: 'cli-1', at: now }] }));
  const polluted = readLiveEvidence(forgeRoot, 'cli');
  assert(polluted.mine === null && polluted.foreign.length === 1 && polluted.e4[0].code === 'E4', '异进程心跳记 E4');
  const forgedHit = await classify(blindEx, 'cli-1', { root: forgeRoot, now, sid: 'me', layer: 'cli-live' });
  assert(forgedHit.verdict === 'unknown', '伪造 live 文件不许把 UNKNOWN 抬成 alive');
  assert(forgedHit.evidence.code === 'E4', '判定快照带 E4 码');
  logClassify(forgeRoot, forgedHit.evidence);
  // ④′ 老化复位（#172 二审）：同一份异代文件放老到 FOREIGN_GARBAGE_MS 之前 → 仍是垃圾、仍不作证据，
  //      但不再每轮记 E4。否则一次残留就让「异进程伪造」信号变成常态噪声。
  const old = new Date(now - FOREIGN_GARBAGE_MS * 2);
  await utimes(join(forgeRoot, LIVE_DIR, forged), old, old);
  const agedHit = await classify(blindEx, 'cli-1', { root: forgeRoot, now });
  assert(agedHit.verdict === 'unknown', '老化后的异代文件依然不是证据');
  assert(agedHit.evidence.code === '', '异代残留老化后不再记 E4（信号可复位）');
  // 本代心跳新鲜且含 sid → 合法的 E1 证据，允许 alive
  const honest = await classify(blindEx, 'cli-1', { root, now });
  assert(honest.verdict === 'alive', '本代心跳新鲜且含 sid → alive');
  // 本代心跳过期 → 降 UNKNOWN，绝不降 DEAD（§1）
  const staleHit = await classify(blindEx, 'cli-1', { root, now: now + DEFAULT_FRESH_MS + 1 });
  assert(staleHit.verdict === 'unknown', '过期心跳 → UNKNOWN（不许乐观判 alive 或 dead）');

  // ⑤ 执行器主证：alive / dead 直通；dead 只可能来自执行器（E1 排除 ∧ E2 归属）
  assert((await classify(aliveEx, 'x', { root, now })).verdict === 'alive', '执行器 alive → alive');
  assert((await classify(deadEx, 'x', { root, now })).verdict === 'dead', '执行器 dead → dead');
  // 探测抛错 → unknown（判不了不放行）
  const angry = { kind: 'fake', async liveness() { throw new Error('boom'); } };
  assert((await classify(angry, 'x', { root, now })).verdict === 'unknown', '探测抛错 → unknown');

  // ⑥ 证据快照：五列 + code；inputs 压平且带判定依据
  const shot = await classify(blindEx, 'cli-1', { root, now, sid: 'me', layer: 'cli-live' });
  assert(shot.evidence.sid === 'me' && shot.evidence.layer === 'cli-live' && shot.evidence.verdict === 'alive', '快照字段');
  assert(shot.evidence.inputs.includes('"inLive":true') && !shot.evidence.inputs.includes('\n'), 'inputs 压平且带 E1 依据');

  // ⑦ logClassify：写既有闸观测通道 tool-gate.log（8 列，第 2 列 `classify:<verdict>`，第 4 列通道名）
  // 不逐行 trim：第 8 列就是空列，trim 会把它和制表符一起吃掉（#172 审校实测）。
  const lines = (await readFile(join(forgeRoot, '.Concerto', 'tool-gate.log'), 'utf8')).split('\n').filter((l) => l.length > 0);
  const e4Line = lines.find((l) => l.includes('\tclassify:unknown\t') && l.endsWith('\tE4\t'));
  assert(e4Line && e4Line.split('\t').length === 8, 'E4 落 tool-gate.log（8 列）');
  logClassify(root, shot.evidence);
  assert((await readFile(join(root, '.Concerto', 'tool-gate.log'), 'utf8')).trim().split('\t')[1] === 'classify:alive', '常规判定也落同一份日志');
  logClassify(join(root, 'no-such'), shot.evidence); // 不存在 → 不抛

  // ⑨ gone 区判死（§14.1）：显式声明 → DEAD；缺失 ≠ 死亡 → UNKNOWN；过期同降 UNKNOWN。
  assert((await classify(blindEx, 'cli-settled', { root, now })).verdict === 'dead', 'gone 区显式声明且新鲜 → dead');
  // 反例（崩溃）：会话不在 live 也不在 gone —— 缺失不是死亡证据，必须 UNKNOWN
  assert((await classify(blindEx, 'cli-crashed', { root, now })).verdict === 'unknown', '不在 live 也不在 gone（崩溃）→ UNKNOWN，自动路径不许回收');
  // 过期 gone 与 E1 同口径：降 UNKNOWN
  assert((await classify(blindEx, 'cli-settled', { root, now: now + DEFAULT_FRESH_MS + 1 })).verdict === 'unknown', '过期 gone → UNKNOWN');
  // gone 区里没有的 id 永远是 UNKNOWN（不许拿别人的墓碑判死）
  assert((await classify(blindEx, 'cli-1-typo', { root, now })).verdict === 'unknown', 'gone 区无此 id → UNKNOWN');

  // ⑩ #224：DSH 的 dead 要读会话日志自己的结束记录 —— 中断式 ⇒ resumable（能续跑，别换绑），
  //    结算式 ⇒ dead，读不出 ⇒ unknown（缺失不得当死亡证据）。删掉这段读日志就会把可续跑的会话判成尸体。
  const sessions = await mkdtemp(join(tmpdir(), 'session-classify-logs-'));
  const writeLog = async (sid, events) => {
    const at = join(sessions, 'ws-1', sid);
    await mkdir(at, { recursive: true });
    const body = events.map((item) => JSON.stringify(item)).join('\n') + '\n';
    await writeFile(join(at, DSH_SESSION_FILE), zstdCompressSync(Buffer.from(body)));
  };
  const dshDead = { kind: 'dsh', async liveness() { return 'dead'; } };
  await writeLog('dsh-interrupted', [{ seq: 1, type: 'turn/start' }, { seq: 2, type: 'tool/call' }]);
  await writeLog('dsh-error', [
    { seq: 1, type: 'turn/start' },
    { seq: 2, type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'RateLimitExceeded' } } } },
  ]);
  await writeLog('dsh-settled', [
    { seq: 1, type: 'turn/start' },
    { seq: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } },
    { seq: 3, type: 'turn/start' },
    { seq: 4, type: 'turn/end', data: { reason: { kind: 'end_turn' } } },
  ]);
  const resumed = await classify(dshDead, 'dsh-interrupted', { root, now, sessionRoot: sessions });
  assert(resumed.verdict === 'resumable', 'DSH 死证 + 最后一轮没收尾 → resumable（打断了但没结算）');
  assert(resumed.evidence.inputs.includes('"kind":"interrupted"'), '证据快照带结束记录结论');
  assert((await classify(dshDead, 'dsh-error', { root, now, sessionRoot: sessions })).verdict === 'resumable', 'turn/end error → 中断式');
  assert((await classify(dshDead, 'dsh-settled', { root, now, sessionRoot: sessions })).verdict === 'dead', '最后一轮正常收尾 → dead');
  assert((await classify(dshDead, 'dsh-no-log', { root, now, sessionRoot: sessions })).verdict === 'unknown', '找不到会话日志 → unknown');
  // 非 DSH 执行器语义不变：CLI 的 gone 是亲见进程退出（不是推断），仍直通 dead。
  assert((await classify(deadEx, 'x', { root, now, sessionRoot: sessions })).verdict === 'dead', '别的执行器 dead 仍直通');

  // ⑧ 反证 1/3（入口收敛）：lib/**（含 adapters）里除本入口与定义处外不得再出现 `childLiveness(`，  //    也不得自己读 live-*.json（判活只走 classify）。删掉入口或有人抄近路都会红。
  const { fileURLToPath } = await import('node:url');
  const offenders = await scanClassifyBypass(dirname(fileURLToPath(import.meta.url)));
  assert(offenders.length === 0, `绕过 classify() 直接判活：${offenders.join('、')}`);

  console.log('session-classify: demo OK');
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('session-classify.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
