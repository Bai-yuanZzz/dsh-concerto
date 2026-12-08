// lib/session-classify.js — 判活唯一入口（#172 状态机 A，按 docs/state-machine-design.md §2/§3/§5 落地）。
//
// 现场（#172 备单时 grep 过）：三态判活只有一处真实调用（lib/tools-studio-set.js 的换绑闸），
// 它直接调 lib/executor.js 的 childLiveness。本模块把「判活 + 证据分层 + 证据快照落日志」
// 收成一个入口：任何调用点要判「这会话还在不在」，都走 classify()，不在调用点各判一遍。
//
// 对外仍是三态：'alive' | 'dead' | 'unknown'。UNKNOWN 的落地形态叫 QUARANTINED（§3）——
// 是一等公民，下游固定三拒（拒复用 / 拒释放写权 / 拒追回），调用方无权覆盖。
//
// 证据分层（§1）：
//   E1 实时运行集：DSH → 执行器运行集（executor.js 的 childLiveness，alive 只可能来自这里）；
//                  CLI → `runtime/live-<executor>-<bootId>.json` 心跳文件。**必须带时间戳**，
//                       `now − at > 阈值` ⇒ UNKNOWN，绝不降 DEAD（§1 E1 行原文）。
//   E2 文件系统父子归属 / gone 映射：**不得单独判 DEAD**，只能把 UNKNOWN 加强为 LIVE（E2 本义）。
//                       gone 区是另一回事：心跳文件里的 `gone:[{sid,parentId,at}]` 由写入者在
//                       **结算/中止**时显式声明，是观测不是推断 —— `sid ∈ gone ∧ 该条新鲜` ⇒ DEAD
//                       （§12.1 契约 + §14.1 钉死边界）。**禁止由「live 里消失」推断 gone**：
//                       进程崩了没来得及写 gone，它既不在 live 也不在 gone ⇒ UNKNOWN（隔离，不回收）。
//                       DSH 的死证 = E1 排除（运行集里没有）∧ E2 归属（在它自己的父目录里找到了）。
//   E3 台账 marks：曾经存在过，永不单独判活；本模块不读它（反证 2：判活只有一个读口）。
//   E4 启动快照/缓存/别的进程的文件：永远不是证据。
//
// **bootId 身份隔离（§5 / I10）**：live 文件名里编进程身份 `live-<executor>-<bootId>.json`。
// classify 只认与本进程 BOOT_ID 一致的文件；不一致即「别的进程遗留（含伪造）」→ 该文件不作数，
// 本次判定按「没有 E1 证据」处理（→ UNKNOWN），并在观测日志记一条 `E4`。
// 反证：把这段校验删掉，伪造文件里的 sessions 就能把 UNKNOWN 抬成 LIVE，用例立刻红。
// DSH 执行器走进程内运行集，别给它造 live 文件（§5 明写）。

import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { childLiveness } from './executor.js';

/** E1 阈值（§1）：随执行器心跳间隔定，默认 30s；不是运行时旋钮。 */
export const DEFAULT_FRESH_MS = 30 * 1000;

/** 时钟容差：at 比当前时间还晚超过这个值视为时钟回拨，读数作废。 */
const CLOCK_SKEW_MS = 2 * 60 * 1000;

/** E1 心跳目录（相对仓库根）+ 文件名前缀（§5：`runtime/live-<executor>-<bootId>.json`）。 */
export const LIVE_DIR = 'runtime';
const LIVE_PREFIX = 'live-';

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
 * @param {string} root 仓库根（心跳在 `<root>/runtime/`）
 * @param {string} executorName 执行器名（'dsh' / 'cli'）
 * @param {object} [opts]
 * @param {string} [opts.boot] 本进程 bootId（测试注入）
 * @returns {{mine: {at:number|null, sessions:string[], file:string}|null,
 *            foreign: {file:string, boot:string, reason:string}[], e4: {code:string, reason:string, file:string}[]}}
 */
export function readLiveEvidence(root, executorName, opts = {}) {
  const boot = fileKey(opts.boot ?? BOOT_ID);
  const out = { mine: null, foreign: [], e4: [] };
  const dir = root ? join(root, LIVE_DIR) : '';
  if (!dir || !existsSync(dir)) return out;
  // 拼串而非模板插值：两个片段都已过 fileKey/escapeRe，且这样不必进自指白名单（#172）。
  const pattern = new RegExp('^' + LIVE_PREFIX + escapeRe(fileKey(executorName)) + '-(.+)\\.json$');
  for (const name of readdirSync(dir)) {
    const hit = name.match(pattern);
    if (!hit) continue;
    if (hit[1] !== boot) {
      // 别的进程（含伪造）的心跳：E4 —— 永远不是证据。
      const reason = `live 文件 bootId 与本进程不符（${hit[1]} ≠ ${boot}），按上一代/异进程遗留处理，不作证据`;
      out.foreign.push({ file: name, boot: hit[1], reason });
      out.e4.push({ code: 'E4', reason, file: name });
      continue;
    }
    try {
      const raw = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      const area = Array.isArray(raw?.live) ? raw.live : Array.isArray(raw?.sessions) ? raw.sessions : [];
      const sessions = area.map((item) => String(item?.sid ?? item?.id ?? item ?? '').trim()).filter(Boolean);
      const gone = (Array.isArray(raw?.gone) ? raw.gone : [])
        .map((item) => ({
          sid: String(item?.sid ?? item?.id ?? '').trim(),
          parentId: String(item?.parentId ?? '').trim(),
          at: normalizeAtMs(item?.at),
        }))
        .filter((item) => item.sid);
      out.mine = { at: normalizeAtMs(raw?.at), sessions, gone, file: name };
    } catch {
      out.mine = { at: null, sessions: [], gone: [], file: name }; // 本代文件坏了：没有可用的 E1 读数
    }
  }
  return out;
}

/**
 * E1 读数的新鲜度：'fresh' | 'stale' | 'absent'。
 * absent = 没读到本代文件；stale = 过期 / 时钟回拨 / 读不出 at —— 读数作废（§1：降 UNKNOWN，不降 DEAD）。
 * @param {{at:number|null}|null} live readLiveEvidence().mine
 * @param {number} now 当前毫秒（测试可注入）
 * @param {number} [maxAgeMs] 阈值，缺省 DEFAULT_FRESH_MS
 * @returns {'fresh'|'stale'|'absent'}
 */
export function freshnessOf(live, now, maxAgeMs = DEFAULT_FRESH_MS) {
  if (!live) return 'absent';
  const atMs = live.at;
  if (atMs === null || !Number.isFinite(atMs)) return 'stale';
  if (now - atMs > maxAgeMs) return 'stale';
  if (atMs - now > CLOCK_SKEW_MS) return 'stale'; // 时钟回拨：未来的读数不作数
  return 'fresh';
}

/**
 * 判活唯一入口。
 *
 * 判定顺序（§14.1，固定，不许重排）：
 *   1. sid ∈ live ∧ 新鲜（或执行器 E1 直接给 alive）→ alive
 *   2. sid ∈ gone ∧ 该条新鲜（或执行器给 dead）      → dead
 *   3. 其余（既不在 live 新鲜集、也不在 gone）        → unknown（QUARANTINED）
 * gone 只在结算/中止时由写入者显式写入，**禁止由「live 里消失」推断**：进程崩了没来得及写 gone，
 * 就走第三行隔离，自动路径不许回收。
 * 另：执行器判不出时若目录里只有**异进程** live 文件（E4），即使内容声称活着也只给 unknown，
 * 并记一条 E4 —— 反证 2 就钉在这里。
 *
 * @param {object|null} executor 执行器（lib/executor.js 造出来的那种；缺 liveness 就判不出）
 * @param {string} childId 被判会话
 * @param {object} [opts]
 * @param {string} [opts.root] 仓库根（读 `<root>/runtime/live-*.json`；缺省不读文件层）
 * @param {string} [opts.executorName] 执行器名，缺省取 `executor.kind`
 * @param {string} [opts.parentId] 被判会话自己的父会话 id（透传执行器，E2 归属用）
 * @param {number} [opts.freshMs] E1 阈值
 * @param {number} [opts.now] 当前毫秒（测试注入）
 * @param {string} [opts.sid] 发起判活的会话 id（进证据快照）
 * @param {string} [opts.layer] 证据层名（进证据快照）
 * @param {string} [opts.boot] 本进程 bootId（测试注入；同时用于 live 文件名比对）
 * @returns {Promise<{verdict:'alive'|'dead'|'unknown',
 *   evidence:{at:string, sid:string, layer:string, inputs:string, verdict:string, code:string}}>}
 *   `inputs` 是压平后的单个 JSON 串（工作区规则：证据日志入参必须压平、不可被调用方覆盖 ——
 *   字段全部在本函数内从入参现算，不接受调用方塞进来的 inputs/verdict/code）。
 */
export async function classify(executor, childId, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const freshMs = Number.isFinite(opts.freshMs) ? opts.freshMs : DEFAULT_FRESH_MS;
  const key = String(childId ?? '').trim();
  const executorName = String(opts.executorName ?? executor?.kind ?? 'unknown');
  const live = readLiveEvidence(opts.root, executorName, { boot: opts.boot ?? BOOT_ID });
  const fresh = freshnessOf(live.mine, now, freshMs);
  const inLive = fresh === 'fresh' && live.mine.sessions.includes(key);
  // gone 区：写入者（结算/中止）显式声明的死亡观测，每项自带 at，与 E1 同口径过期（§12.2）。
  // 「live 里没有」不是证据 —— 崩溃没来得及写 gone 就是空集，落第三行 UNKNOWN（§14.1 反例）。
  const goneFresh = (live.mine?.gone ?? []).filter(
    (item) => freshnessOf({ at: item.at }, now, freshMs) === 'fresh',
  );
  const inGone = goneFresh.some((item) => item.sid === key);

  const exec = await childLiveness(executor, key, { parentId: opts.parentId });
  let verdict;
  if (exec === 'alive' || inLive) verdict = 'alive';
  else if (exec === 'dead' || inGone) verdict = 'dead';
  else verdict = 'unknown';

  // E4：目录里有异进程心跳 —— 判定不许建立在它上面；日志必须留痕（药方是「谁读的、读到了什么」）。
  const code = live.e4.length ? 'E4' : '';
  const inputs = JSON.stringify({
    childId: key,
    parentId: String(opts.parentId ?? ''),
    executor: executorName,
    exec,
    e1: { fresh, file: live.mine?.file ?? '', sessions: live.mine?.sessions.length ?? 0, inLive },
    gone: { entries: goneFresh.length, inGone },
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
 * 证据快照落既有观测通道：`<root>/.coordinate/session-classify.log`，一行一条 TSV，
 * 与 tool-gate.log 同族（仓库级 append-only、压平、写不进去不影响判定本身）。
 * 列：at \t sid \t layer \t inputs \t verdict \t code（code 空 = 无异状；'E4' = 异进程心跳污染）。
 * @param {string} root 仓库根
 * @param {{at:string,sid:string,layer:string,inputs:string,verdict:string,code?:string}} evidence
 * @returns {void}
 */
export function logClassify(root, evidence) {
  try {
    if (!root || !existsSync(join(root, '.coordinate'))) return;
    const flat = (value) => String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim();
    appendFileSync(
      join(root, '.coordinate', 'session-classify.log'),
      [flat(evidence?.at), flat(evidence?.sid), flat(evidence?.layer), flat(evidence?.inputs), flat(evidence?.verdict), flat(evidence?.code)]
        .join('\t') + '\n',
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

// ---- 自检：node lib/session-classify.js ----
async function demo() {
  const { mkdtemp, mkdir, readFile, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const assert = (cond, msg) => { if (!cond) throw new Error(`FAIL: ${msg}`); };

  const root = await mkdtemp(join(tmpdir(), 'session-classify-'));
  const liveDir = join(root, LIVE_DIR);
  await mkdir(liveDir, { recursive: true });
  await mkdir(join(root, '.coordinate'), { recursive: true });
  const now = 1_700_000_000_000;
  const aliveEx = { kind: 'fake', async liveness() { return 'alive'; } };
  const deadEx = { kind: 'fake', async liveness() { return 'dead'; } };
  const blindEx = { kind: 'cli', async liveness() { return 'unknown'; } };

  // ① normalizeAtMs：毫秒数 / ISO / 垃圾
  assert(normalizeAtMs(123) === 123, '毫秒数原样');
  assert(normalizeAtMs(new Date(now).toISOString()) === now, 'ISO → 毫秒');
  assert(normalizeAtMs('abc') === null && normalizeAtMs(undefined) === null && normalizeAtMs(0) === null, '判不出 → null');

  // ② 本代心跳：文件名带 bootId，读得出 live 区的 sid 与 gone 区（§12.1 契约）
  await writeFile(join(liveDir, liveFile('cli')), JSON.stringify({
    at: now,
    live: [{ sid: 'cli-1', parentId: '', at: now }],
    gone: [{ sid: 'cli-settled', parentId: 'p-1', at: now }],
  }));
  const mine = readLiveEvidence(root, 'cli');
  assert(mine.mine && mine.mine.sessions.includes('cli-1') && mine.mine.at === now, '读本代心跳 live 区');
  assert(mine.mine.gone.length === 1 && mine.mine.gone[0].sid === 'cli-settled' && mine.mine.gone[0].parentId === 'p-1', '读本代心跳 gone 区（含 parentId）');
  assert(mine.foreign.length === 0 && mine.e4.length === 0, '本代文件不算污染');

  // ③ 新鲜度：新鲜 / 过期 / 缺席 / 时钟回拨
  assert(freshnessOf(mine.mine, now) === 'fresh', '新鲜');
  assert(freshnessOf(mine.mine, now + DEFAULT_FRESH_MS + 1) === 'stale', '过期 → stale');
  assert(freshnessOf(null, now) === 'absent', '没文件 → absent（不是 fresh）');
  assert(freshnessOf({ at: now + CLOCK_SKEW_MS + 1 }, now) === 'stale', '时钟回拨 → stale');

  // ④ 反证 2（E4 污染）：另起一个只放「别的 bootId」live 文件的仓库，内容写得像活会话。
  //    断言 classify 仍给 UNKNOWN 且快照/日志带 E4 —— 删掉文件名 bootId 校验就会把它抬成 alive。
  const forgeRoot = await mkdtemp(join(tmpdir(), 'session-classify-forge-'));
  await mkdir(join(forgeRoot, LIVE_DIR), { recursive: true });
  await mkdir(join(forgeRoot, '.coordinate'), { recursive: true });
  const forged = liveFile('cli', 'boot-from-another-process');
  await writeFile(join(forgeRoot, LIVE_DIR, forged), JSON.stringify({ at: now, sessions: ['cli-1'] }));
  const polluted = readLiveEvidence(forgeRoot, 'cli');
  assert(polluted.mine === null && polluted.foreign.length === 1 && polluted.e4[0].code === 'E4', '异进程心跳记 E4');
  const forgedHit = await classify(blindEx, 'cli-1', { root: forgeRoot, now, sid: 'me', layer: 'cli-live' });
  assert(forgedHit.verdict === 'unknown', '伪造 live 文件不许把 UNKNOWN 抬成 alive');
  assert(forgedHit.evidence.code === 'E4', '判定快照带 E4 码');
  logClassify(forgeRoot, forgedHit.evidence);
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

  // ⑦ logClassify：一行六列、末列 code；E4 那行落在观测日志里；目录不存在时静默不写
  const lines = (await readFile(join(forgeRoot, '.coordinate', 'session-classify.log'), 'utf8')).trim().split('\n').map((l) => l.trim());
  const e4Line = lines.find((l) => l.endsWith('\tE4'));
  assert(e4Line && e4Line.split('\t').length === 6, 'E4 落观测日志（六列）');
  logClassify(root, shot.evidence);
  assert((await readFile(join(root, '.coordinate', 'session-classify.log'), 'utf8')).trim().endsWith('\talive'), '常规判定也落日志');
  logClassify(join(root, 'no-such'), shot.evidence); // 不存在 → 不抛

  // ⑨ gone 区判死（§14.1）：显式声明 → DEAD；缺失 ≠ 死亡 → UNKNOWN；过期同降 UNKNOWN。
  assert((await classify(blindEx, 'cli-settled', { root, now })).verdict === 'dead', 'gone 区显式声明且新鲜 → dead');
  // 反例（崩溃）：会话不在 live 也不在 gone —— 缺失不是死亡证据，必须 UNKNOWN
  assert((await classify(blindEx, 'cli-crashed', { root, now })).verdict === 'unknown', '不在 live 也不在 gone（崩溃）→ UNKNOWN，自动路径不许回收');
  // 过期 gone 与 E1 同口径：降 UNKNOWN
  assert((await classify(blindEx, 'cli-settled', { root, now: now + DEFAULT_FRESH_MS + 1 })).verdict === 'unknown', '过期 gone → UNKNOWN');
  // gone 区里没有的 id 永远是 UNKNOWN（不许拿别人的墓碑判死）
  assert((await classify(blindEx, 'cli-1-typo', { root, now })).verdict === 'unknown', 'gone 区无此 id → UNKNOWN');

  // ⑧ 反证 1/3（入口收敛）：lib/** 里除本入口与定义处外不得再出现 `childLiveness(` 调用，
  //    也不得自己读 live-*.json（判活只走 classify）。删掉入口或有人抄近路都会红。
  const { readdir } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const libDir = dirname(fileURLToPath(import.meta.url));
  const offenders = [];
  for (const name of await readdir(libDir)) {
    if (!name.endsWith('.js') || name === 'session-classify.js' || name === 'executor.js') continue;
    const text = await readFile(join(libDir, name), 'utf8');
    if (/childLiveness\s*\(/.test(text)) offenders.push(`${name}:childLiveness`);
    if (/readdirSync\([^)]*LOCALAPPDATA|live-\$\{/.test(text)) offenders.push(`${name}:live-file`);
    if (/readMarksFile\s*\(/.test(text) && !MARK_READ_ALLOWED[name]) offenders.push(`${name}:readMarksFile`);
  }
  assert(offenders.length === 0, `绕过 classify() 直接判活：${offenders.join('、')}`);

  console.log('session-classify: demo OK');
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('session-classify.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
