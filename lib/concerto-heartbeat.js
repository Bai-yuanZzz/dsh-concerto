/**
 * concerto / concerto-heartbeat —— S7 心跳：定时 + 事件强制的机器判据报告。
 *
 * 落盘：`<工作区根>/.Concerto/messenger/state.json`
 *   { version, heartbeats: [{at, repo, text}], lastHeartbeatAt: { [repo]: iso } }
 * 只留最近 HEARTBEATS_MAX 条；不进 knowledge.json —— 心跳是流水不是经验。
 *
 * 纪律：心跳失败绝不能让合并/派单失败。对外只有 `forceHeartbeat` 是 fire-and-forget，
 * 其余函数纯读算或返回结果对象，不抛（IO 失败按空状态处理）。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 default）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { writeFileAtomicAsync } from './fs-lock.js';
import { normalizeProgress, loadIssues } from './concerto-store.js';
import { lettersRoot } from './concerto-letters.js';
import { worktreeState } from './concerto-dispatch.js';
import { patchIdOf } from './concerto-worktree.js';
import { checkOpenItems, openHeartbeatLines } from './concerto-open-items.js';

/** 心跳保留条数。 */
export const HEARTBEATS_MAX = 20;
/** 定时默认 2h。 */
export const DEFAULT_HEARTBEAT_MS = 2 * 60 * 60 * 1000;
const PROGRESS_STALE_MS = 30 * 60 * 1000;
const APPROVING_STALE_MS = 60 * 60 * 1000;
const IN_FLIGHT = ['RUNNING', 'REVIEW', 'APPROVING'];
const STATE_VERSION = 1;

const statusOf = (issue) => String(issue?.status ?? '').toUpperCase();
const isDoneish = (issue) => ['DONE', 'FAILED'].includes(statusOf(issue));

function concertoRoot(root) {
  // 副本路径剪到主仓根（与信件层同口径）：心跳属于项目，不属于某一单的副本。
  try { return lettersRoot(root); } catch { return String(root ?? ''); }
}

export function heartbeatPath(root) {
  return join(concertoRoot(root), '.Concerto', 'messenger', 'state.json');
}

/** 读心跳状态；文件不存在/坏文件都返回空壳，绝不抛。 */
export function readHeartbeatState(root) {
  const file = heartbeatPath(root);
  let raw;
  try { raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch {
    return { version: STATE_VERSION, heartbeats: [], lastHeartbeatAt: {} };
  }
  const heartbeats = (Array.isArray(raw?.heartbeats) ? raw.heartbeats : [])
    .map((row) => ({ at: String(row?.at ?? ''), repo: String(row?.repo ?? ''), text: String(row?.text ?? '') }))
    .filter((row) => row.at && row.text)
    .slice(-HEARTBEATS_MAX);
  const last = raw?.lastHeartbeatAt && typeof raw.lastHeartbeatAt === 'object' ? raw.lastHeartbeatAt : {};
  const lastHeartbeatAt = {};
  for (const [k, v] of Object.entries(last)) {
    if (Number.isFinite(Date.parse(String(v)))) lastHeartbeatAt[k] = String(v);
  }
  return { version: STATE_VERSION, heartbeats, lastHeartbeatAt };
}

/** 原子写心跳状态（保留条数在这里统一裁）。 */
export async function writeHeartbeatState(root, state) {
  const file = heartbeatPath(root);
  const body = {
    version: STATE_VERSION,
    heartbeats: (Array.isArray(state?.heartbeats) ? state.heartbeats : []).slice(-HEARTBEATS_MAX),
    lastHeartbeatAt: state?.lastHeartbeatAt && typeof state.lastHeartbeatAt === 'object' ? state.lastHeartbeatAt : {},
  };
  // #204：心跳是全仓最频繁的写盘，共享冲突交给原语在预算内重试（裸 rename 一次失败就整趟丢掉）。
  await writeFileAtomicAsync(file, `${JSON.stringify(body, null, 2)}\n`);
  return body;
}

function issueTime(issue) {
  for (const value of [issue?.updatedAt, issue?.createdAt]) {
    const time = Date.parse(value);
    if (Number.isFinite(time)) return time;
  }
  return 0;
}

function agoText(ms) {
  const min = Math.max(0, Math.round(ms / 60000));
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  const rest = min % 60;
  return rest ? `${h}h${rest}m` : `${h}h`;
}

function oneLine(text, max = 40) {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(line);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : line;
}

function progressTail(issue) {
  const list = normalizeProgress(issue?.progress);
  return list.length ? list[list.length - 1] : null;
}

/**
 * risk 五条判据（全机器判，见 docs/implementation-plan.md S7）。
 * @param {{checkSha?: boolean}} opts checkSha=false 时跳过第 2 条（它要同步跑 git，事件线程上禁不起）
 * @returns {string[]} 每条形如 `#30 无进度超 30m`
 */
export function collectRisks(issues, now = Date.now(), { checkSha = true } = {}) {
  const risks = [];
  for (const issue of issues) {
    const id = `#${issue.id}`;
    const status = statusOf(issue);
    const tail = progressTail(issue);
    if (status === 'RUNNING') {
      // 1. RUNNING 且 progress 尾条超 30m；没 progress 就退回 updatedAt/createdAt 计时
      //    ——刚派单（progress 尚未上报）不该被报成超时。
      const since = Date.parse(tail?.at ?? '') || issueTime(issue);
      if (since && now - since > PROGRESS_STALE_MS) {
        risks.push(`${id} 无进度超 ${agoText(now - since)}`);
      }
    }
    // 2. review.sha ≠ 副本当前 HEAD（没有 sha 的老台账不在这里报，合并闸按 legacy 放行并在回执提示）。
    //    只对在飞三态跑 —— worktreeState 里是同步 git，DONE/FAILED 不必再摸盘。
    const reviewSha = String(issue.review?.sha ?? '').trim();
    if (checkSha && reviewSha && IN_FLIGHT.includes(status) && issue.worktree) {
      const st = (() => { try { return worktreeState(issue.worktree); } catch { return null; } })();
      if (st?.sha && st.sha !== reviewSha) {
        // #141：sha 变了但 diff 内容一致（rebase / 无关提交）不算过期 —— 合并闸同样按 patch-id 放行。
        const reviewedPatch = String(issue.review?.patchId ?? '').trim();
        // #379：基线跟写侧落账的那个（`review.patchBase`），否则这里会把「PR base 不是 main」的
        // 正常单子误报成过期 —— 与合并闸同口径。
        const nowPatch = reviewedPatch
          ? patchIdOf(issue.worktree, String(issue.review?.patchBase ?? '').trim() || undefined)
          : { ok: false };
        if (!(nowPatch.ok && nowPatch.patchId && nowPatch.patchId === reviewedPatch)) {
          risks.push(`${id} 审校结论已过期（HEAD 变了）`);
        }
      }
    }
    // 4. 约束判据 FAIL 未豁免（豁免只认 skipAudit 留痕——`gate.exempt` 全仓没有写入点，
    //    留着只会让人以为有个能开的开关）。
    if (!isDoneish(issue) && String(issue?.gate?.verdict ?? '').toUpperCase() === 'FAIL') {
      const exempt = Boolean(issue?.auditSkip?.at);
      if (!exempt) risks.push(`${id} 约束判据 FAIL`);
    }
    // 5. capsWarnings 非空（审校会话没被钉住，结论可信度降级）。只对在飞单报：
    //    DONE/FAILED 的单即使留过警告也已经不影响了，再报就是永久噪声。
    if (IN_FLIGHT.includes(status) && Array.isArray(issue.capsWarnings) && issue.capsWarnings.length) {
      risks.push(`${id} capsWarnings 非空`);
    }
    // 3. APPROVING 超 1h 无人处置（批下来的时间戳缺失就退回 updatedAt）。
    if (status === 'APPROVING') {
      const at = Date.parse(String(issue?.approving?.at ?? '')) || issueTime(issue);
      if (!at || now - at > APPROVING_STALE_MS) risks.push(`${id} APPROVING 超 1h 无人处置`);
    }
  }
  return risks;
}

/**
 * 组装 ≤10 行纯文本报告（纯函数，不碰磁盘）。
 * @returns {string}
 */
export function buildHeartbeatText({ repo, issues = [], now = Date.now(), checkSha = true, openRows = [] } = {}) {
  const d = new Date(now);
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const byId = (a, b) => (parseInt(a?.id, 10) || 0) - (parseInt(b?.id, 10) || 0);
  const running = issues.filter((issue) => statusOf(issue) === 'RUNNING').sort(byId);
  const pending = issues.filter((issue) => ['REVIEW', 'APPROVING'].includes(statusOf(issue)));
  const failed = issues.filter((issue) => statusOf(issue) === 'FAILED');
  const triaging = issues.filter((issue) => statusOf(issue) === 'TRIAGING').sort(byId);
  const parked = issues.filter((issue) => statusOf(issue) === 'PARKED').sort(byId);
  const done = issues.filter((issue) => statusOf(issue) === 'DONE')
    .sort((a, b) => issueTime(b) - issueTime(a));
  const doneRecent = done.slice(0, 5);

  const flying = running.map((issue) => {
    const tail = progressTail(issue);
    const role = String(issue.role ?? '').trim() || 'worker';
    const since = Date.parse(tail?.at ?? '') || issueTime(issue);
    const stale = Boolean(since) && now - since > PROGRESS_STALE_MS;
    const detail = tail && !stale
      ? `progress: ${oneLine(tail.text)}`
      : `无进度 ${agoText(now - (since || now))}`;
    return `#${issue.id} ${role}（${detail}${stale ? ' ⚠' : ''}）`;
  });

  const risks = collectRisks(issues, now, { checkSha });
  const lines = [
    `[心跳 ${hhmm}] ${repo}`,
    `在飞 ${running.length}：${flying.length ? flying.join(' · ') : '无'}`,
    `待合 ${pending.length}：${pending.length ? pending.sort(byId).map((i) => `#${i.id}`).join(' ') : '无'}`,
    `阻塞 ${failed.length}`,
    `待分诊 ${triaging.length}${triaging.length ? `：${triaging.map((i) => `#${i.id}`).join(' ')}` : ''}`
      + ` · 搁置 ${parked.length}${parked.length ? `：${parked.map((i) => `#${i.id}`).join(' ')}` : ''}`,
    `完成 ${done.length}：${doneRecent.length ? doneRecent.map((i) => `#${i.id}`).join(' ') : '无'}`,
    // 待办（issue #42）：只有机器说「变了」或挂太久的条目才占行，安静时不提。
    ...openHeartbeatLines(openRows),
    risks.length ? `risk ${risks.length}：${risks.join('；')}` : 'risk 无',
  ];
  // 理论上固定 7 行；留一道硬闸，别让将来的字段把上下文撑爆。
  return lines.slice(0, 10).join('\n');
}

/**
 * 跑一次心跳（空闲豁免在这里判）：
 * 有在飞单，或上次之后台账有变化，或 force=true → 产报告并落盘；否则只更新 lastHeartbeatAt。
 * @returns {Promise<{produced:boolean, text:string, repo:string}>}
 */
// ponytail: 无互斥的 read-modify-write —— 定时器与事件强制并发时后写者会用旧快照覆盖先写者，丢一条心跳。
// 后果仅少一条流水（文件本身由 tmp+rename 保证不坏）。要收紧就上文件锁 / 单写者队列。
export async function runHeartbeat(dir, { now = Date.now(), force = false } = {}) {
  const root = concertoRoot(dir);
  const repo = basename(root);
  const state = readHeartbeatState(root);
  const lastAt = Date.parse(String(state.lastHeartbeatAt[repo] ?? '')) || 0;
  const { issues } = await loadIssues(root);
  // #326：TRIAGING/PARKED 在等主 Agent 处置，与 REVIEW/APPROVING 一样要触发心跳，否则永远不出现在现场报告里。
  const inFlight = issues.some((issue) => IN_FLIGHT.includes(statusOf(issue))
    || ['TRIAGING', 'PARKED'].includes(statusOf(issue)));
  // 待办（issue #42）：机器比对只搭这趟心跳的车，绝不自己起轮次。
  // 固定间隔（不看仓忙不忙）；「变了」时模块会对照台账给出 readyToClear/inProgress/noIssue。
  let openRows = [];
  try { openRows = (await checkOpenItems(root, { now, issues })).rows; } catch { openRows = []; }
  const openDue = openRows.some((row) => row.state === 'changed' || row.stale || row.link === 'readyToClear');
  const changed = issues.some((issue) => issueTime(issue) > lastAt);
  const stamp = new Date(now).toISOString();
  if (!force && !inFlight && !changed && !openDue) {
    // 状态文件本来就不存在（台账里没有单、也从没跑过）→ 什么都不写：
    // 否则 writeHeartbeatState 的 mkdirSync 会在一个空目录里凭空建 messenger/。
    if (!existsSync(heartbeatPath(root))) return { produced: false, text: '', repo };
    state.lastHeartbeatAt[repo] = stamp;
    await writeHeartbeatState(root, state);
    return { produced: false, text: '', repo };
  }
  // 事件路径（force）跳过 risk 第 2 条：它要同步跑 git，不能占事件线程；定时路径照跑。
  const text = buildHeartbeatText({ repo, issues, now, checkSha: !force, openRows });
  state.heartbeats.push({ at: stamp, repo, text });
  state.lastHeartbeatAt[repo] = stamp;
  await writeHeartbeatState(root, state);
  return { produced: true, text, repo };
}

/** 事件强制路径：绝不让心跳失败影响合并/派单（只记一行日志）。 */
export function forceHeartbeat(dir) {
  return Promise.resolve()
    .then(() => runHeartbeat(dir, { force: true }))
    .catch((error) => {
      console.error(`[concerto] 心跳失败（不挡主流程）：${error instanceof Error ? error.message : String(error)}`);
    });
}

/**
 * config.heartbeatMs 的三态解析（唯一的语义来源，startHeartbeatTimer 不再夹一层，免得两处打架）：
 *   - `0` → 0：显式关定时器（回滚开关）
 *   - `undefined` / 非数字 → 默认 2h
 *   - 负数 → 0（按关处理），调用方负责记一句 warn
 * @param {unknown} value
 * @returns {number} 0 表示禁用
 */
export function resolveHeartbeatMs(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_HEARTBEAT_MS;
  const ms = Number(value);
  if (!Number.isFinite(ms)) return DEFAULT_HEARTBEAT_MS;
  return ms > 0 ? ms : 0;
}

/**
 * 定时器：每 intervalMs 扫一遍给定目录；`.unref()` 保证不吊住进程。
 * intervalMs <= 0 → 不启动，返回空 disposer。
 * @param {{dirs:()=>string[], intervalMs?:number, now?:()=>number}} opts
 * @returns {() => void} 停止函数
 */
export function startHeartbeatTimer({ dirs, intervalMs = DEFAULT_HEARTBEAT_MS } = {}) {
  const ms = Number(intervalMs);
  if (!Number.isFinite(ms) || ms <= 0) return () => {};
  const tick = () => {
    let list = [];
    try { list = Array.from(new Set((typeof dirs === 'function' ? dirs() : []) || [])).filter(Boolean); } catch { return; }
    for (const dir of list) {
      runHeartbeat(dir).catch((error) => {
        console.error(`[concerto] 心跳失败（${dir}，不挡主流程）：${error instanceof Error ? error.message : String(error)}`);
      });
    }
  };
  const timer = setInterval(tick, ms);
  timer.unref?.();
  return () => clearInterval(timer);
}

// ---------------------------------------------------------------------------
// 自检：node lib/concerto-heartbeat.js
// ---------------------------------------------------------------------------
async function demo() {
  const assert = (cond, msg) => { if (!cond) throw new Error(`demo failed: ${msg}`); };
  const { mkdtemp, rm, mkdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { upsertIssue } = await import('./concerto-store.js');
  const root = await mkdtemp(join(tmpdir(), 'concerto-heartbeat-'));
  try {
    const now = Date.now();
    const at = (msAgo) => new Date(now - msAgo).toISOString();

    // ① RUNNING 且 progress 尾条 40 分钟前 → risk 含该单号，且报告带 ⚠。
    await upsertIssue(root, {
      id: '30', title: '卡住', status: 'RUNNING', role: 'worker',
      progress: [{ at: at(40 * 60_000), text: '已改 4 文件' }],
    });
    await upsertIssue(root, { id: '29', title: '待合', status: 'REVIEW', worktree: join(root, 'no-such-wt') });
    await upsertIssue(root, { id: '31', title: '完了', status: 'DONE' });
    await mkdir(join(root, '.Concerto'), { recursive: true });
    const first = await runHeartbeat(root, { now });
    assert(first.produced, '有在飞单 → 产报告');
    assert(/risk 1：.*#30 无进度超 40m/.test(first.text), 'risk 带单号与实际时长: ' + first.text);
    assert(/#30 worker（无进度 40m ⚠）/.test(first.text), '在飞行带 ⚠ 与时长: ' + first.text);
    assert(first.text.split('\n').length <= 10, '报告 ≤10 行');

    // ③ 行数：塞 30 条 RUNNING 也不超 10 行。
    for (let i = 100; i < 130; i += 1) {
      await upsertIssue(root, { id: String(i), status: 'RUNNING', progress: [{ at: at(60 * 60_000), text: 'x' }] });
    }
    const many = buildHeartbeatText({ repo: 'demo', issues: (await loadIssues(root)).issues, now });
    assert(many.split('\n').length <= 10, `行数 ≤10，实际 ${many.split('\n').length}`);

    // ⑤ 刚派单（RUNNING + childId、progress 未上报）不误报超时；DONE 计数不被显示条数截断。
    const fresh = [{ id: '50', status: 'RUNNING', childId: 'c-50', updatedAt: at(5_000) }];
    assert(collectRisks(fresh, now).length === 0, '刚派单不报超时: ' + collectRisks(fresh, now).join('；'));
    const oldNoProgress = [{ id: '51', status: 'RUNNING', childId: 'c-51', updatedAt: at(40 * 60_000) }];
    assert(/无进度超 40m/.test(collectRisks(oldNoProgress, now).join('；')), '无 progress 但真超 30m 要报');
    const sevenDone = Array.from({ length: 7 }, (_, i) => ({ id: String(60 + i), status: 'DONE', updatedAt: at(i * 60_000) }));
    assert(/完成 7：/.test(buildHeartbeatText({ repo: 'demo', issues: sevenDone, now })), '完成数取全部 DONE: ' + buildHeartbeatText({ repo: 'demo', issues: sevenDone, now }));

    // ⑥ heartbeatMs 三态：0 → 定时器真的不启动（dirs 一次都不该被问）；负数 → 0；undefined/非数字 → 默认 2h。
    let dirsCalls = 0;
    const stop0 = startHeartbeatTimer({ dirs: () => { dirsCalls += 1; return []; }, intervalMs: resolveHeartbeatMs(0) });
    stop0();
    assert(dirsCalls === 0, 'heartbeatMs:0 时不起定时器');
    assert(resolveHeartbeatMs(0) === 0 && resolveHeartbeatMs(-5) === 0, '0/负数 → 禁用');
    assert(resolveHeartbeatMs(undefined) === DEFAULT_HEARTBEAT_MS && resolveHeartbeatMs('abc') === DEFAULT_HEARTBEAT_MS, '缺省/非数字 → 默认 2h');

    // ⑦ 事件路径（force）跳过 risk 第 2 条：checkSha=true 报「审校结论已过期」，false 不报。
    const { execFileSync } = await import('node:child_process');
    const wt = await mkdtemp(join(tmpdir(), 'concerto-heartbeat-wt-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: wt, stdio: 'ignore' });
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: wt, stdio: 'ignore' });
      const stale = [{ id: '70', status: 'REVIEW', worktree: wt, review: { sha: 'deadbeef' }, updatedAt: at(5_000) }];
      assert(/审校结论已过期/.test(collectRisks(stale, now).join('；')), 'checkSha 默认要报 HEAD 漂移');
      assert(!/审校结论已过期/.test(collectRisks(stale, now, { checkSha: false }).join('；')), 'checkSha:false 跳过 git');
    } finally {
      await rm(wt, { recursive: true, force: true });
    }

    // ⑨ 待办（issue #42）：changed 条目进心跳；3 小时内不重跑 probe（缓存照报）。
    const openDir = await mkdtemp(join(tmpdir(), 'concerto-heartbeat-open-'));
    try {
      const { writeOpen } = await import('./concerto-open-items.js');
      const { writeFile } = await import('node:fs/promises');
      await mkdir(join(openDir, '.Concerto'), { recursive: true });
      await writeOpen(openDir, { items: [{ seq: 1, key: 'push-x', title: '推没推', probe: { kind: 'path', path: 'pushed.txt' }, snapshot: { value: 'absent' } }] });
      await writeFile(join(openDir, 'pushed.txt'), 'x', 'utf8');
      const hb = await runHeartbeat(openDir, { now });
      assert(hb.produced && /待办 1：变了 1/.test(hb.text) && hb.text.includes('push-x'), '待办变化进心跳: ' + hb.text);
      assert(hb.text.split('\n').length <= 10, '带待办的行数也 ≤10');
      const again = await runHeartbeat(openDir, { now: now + 10 * 60_000 });
      assert(again.produced && again.text.includes('push-x'), '3 小时内用缓存结果仍报: ' + again.text);
      // 有 RUNNING 单（正在干活）也照跑：固定间隔，不看仓忙不忙。
      const { readOpen } = await import('./concerto-open-items.js');
      const stampBefore = readOpen(openDir).checkedAt;
      await upsertIssue(openDir, { id: '9', status: 'RUNNING', progress: [{ at: new Date(now).toISOString(), text: '干活' }] });
      const busyHb = await runHeartbeat(openDir, { now: now + 7 * 3600_000, force: true });
      assert(readOpen(openDir).checkedAt !== stampBefore, '有 RUNNING 单照跑机器比对（不再按忙跳过）');
      assert(busyHb.text.includes('push-x'), '变了仍报: ' + busyHb.text);
    } finally {
      await rm(openDir, { recursive: true, force: true });
    }

    // ⑨b 从未核过的待办不该把心跳拉起来：openDue 只收 changed / stale / readyToClear。
    const quiet = await mkdtemp(join(tmpdir(), 'concerto-heartbeat-never-'));
    try {
      const { writeOpen: wo } = await import('./concerto-open-items.js');
      await mkdir(join(quiet, '.Concerto'), { recursive: true });
      wo(quiet, { items: [{ seq: 1, key: 'nothing-yet', title: '刚加的', probe: { kind: 'path', path: 'nope.txt' }, snapshot: { value: 'absent' } }] });
      const quietHb = await runHeartbeat(quiet, { now });
      assert(!quietHb.produced, '从未核过的待办不产报告（neverVerified 不进 openDue）: ' + quietHb.text);
    } finally {
      await rm(quiet, { recursive: true, force: true });
    }

    // ⑧ 从没跑过的空目录：不产报告、也不凭空建 messenger/（writeHeartbeatState 的 mkdirSync 不进这个分支）。
    const virgin = await mkdtemp(join(tmpdir(), 'concerto-heartbeat-virgin-'));
    try {
      const none = await runHeartbeat(virgin, { now });
      assert(!none.produced && none.text === '', '空目录不产报告');
      assert(!existsSync(join(virgin, '.Concerto')), '空目录不该被建 .Concerto: ' + join(virgin, '.Concerto'));
    } finally {
      await rm(virgin, { recursive: true, force: true });
    }

    // ② 全 DONE 无在飞 + 距上次 <2h → 空闲豁免：只更新时间戳，不产报告。
    const clean = await mkdtemp(join(tmpdir(), 'concerto-heartbeat-clean-'));
    try {
      await upsertIssue(clean, { id: '1', status: 'DONE', updatedAt: at(3 * 60 * 60_000) });
      await upsertIssue(clean, { id: '2', status: 'DONE', updatedAt: at(3 * 60 * 60_000) });
      const later = Date.now() + 1000;
      const seeded = readHeartbeatState(clean);
      seeded.lastHeartbeatAt[basename(clean)] = new Date(later).toISOString(); // 刚跑过，台账此后无迁移
      await writeHeartbeatState(clean, seeded);
      const idle = await runHeartbeat(clean, { now: later });
      assert(!idle.produced && idle.text === '', '空闲不产报告');
      const st = readHeartbeatState(clean);
      assert(st.lastHeartbeatAt[basename(clean)] === new Date(later).toISOString(), '空闲只更新 lastHeartbeatAt');
      assert(st.heartbeats.length === 0, '空闲不写 heartbeats');
    } finally {
      await rm(clean, { recursive: true, force: true });
    }

    // ④ heartbeats 超 20 条丢最旧。
    const st = readHeartbeatState(root);
    for (let i = 0; i < HEARTBEATS_MAX + 5; i += 1) {
      st.heartbeats.push({ at: new Date(now + i).toISOString(), repo: 'demo', text: `#${i}` });
    }
    await writeHeartbeatState(root, st);
    const kept = readHeartbeatState(root).heartbeats;
    assert(kept.length === HEARTBEATS_MAX, `heartbeats 保留 ${HEARTBEATS_MAX} 条，实际 ${kept.length}`);
    assert(kept.at(-1).text === `#${HEARTBEATS_MAX + 4}` && !kept.some((r) => r.text === '#0'), '丢最旧、留最新');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  console.log('concerto-heartbeat: demo OK');
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('concerto-heartbeat.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
