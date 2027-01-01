// lib/tools-op.js — code_op 工具与三入口共用的 opRegistry（自 tools.js 纯搬家拆出）。
// 契约在 lib/ops.js，实现只写一次：code_op 工具 / concerto·code_merge 工具 / 网页右栏 HTTP
// 都走这份实现，外部 Agent（CLI、别的 harness）走 HTTP op=run 也是同一条路。
import { genericSchema, createOpRegistry, describeOps, canonicalOp, OPS } from './ops.js';
import { ledgerWriteOwner } from './concerto-store.js';
import { reportOutput, textResult } from './toolkit.js';
import { readFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { withFileLock, writeFileAtomic } from './fs-lock.js';
import { getIssue, upsertIssue, loadIssues } from './concerto-store.js';
import { planOf, parseStageHeadings } from './concerto-plan.js';
import { appendUnmarkAdoption, sessionIdOf, unmarkChildren, unmarkForIssue, unmarkOne } from './session-roles.js';
import { rethrowUnlessLedgerRoot } from './concerto-ledger-root.js';
import { listJobs, jobLine } from './concerto-jobs.js';
import { probeAll, opsCapabilityView, PROBE_KINDS } from './capability-probe.js';
import { SEAT_RE, listSeats, reassignIncumbent, rotateIncumbent, seatPath, vacateSeat } from './concerto-seats.js';
import { rotate as rotateLease } from './concerto-rotate.js';

/**
 * `code_op op=jobs`（#429）：只读列出 `runtime/jobs/` 里的派发记录。
 *
 * 记录落在用户级 runtime（`runtimeDir()`），与仓库无关 —— 所以这个 op 不看 `work`。
 * 没有记录时返回「无」而不是空串：空串在回执里与「op 挂了」分不开。
 */
export async function jobsOp(args) {
  const jobs = await listJobs({ issueId: args?.issueId, role: args?.role, status: args?.status, limit: args?.limit });
  if (!jobs.length) return { ok: true, text: '无' };
  return { ok: true, text: jobs.map(jobLine).join('\n'), data: { count: jobs.length } };
}

/**
 * `code_op op=unmark` 的实现（#151 / #175）：抹除过期会话登记的唯一机器入口。
 *
 * 过去会话名被死单占住时，人只能等 24h TTL 或手改 `marks.json` —— 而 `MARK_NAME_TAKEN`
 * 的文案却让人「unmark 后再绑」。这里把那个动作做成可执行 op，并且**带归属校验**：
 * - `id`（issue 号）**必填**：会话名是全局键，只给 `sessionId`/`name` 无从校验它属于哪张单，
 *   所以那种调用直接拒。期望身份 = `(issue.id, issue.worktree 回推的仓根)`；
 * - 给了 `sessionId`/`name` ⇒ 路由到 `unmarkOne`：**只抹点名那个键**，同单其它 childId 不动（#175 I6）；
 * - 没给 ⇒ 路由到 `unmarkForIssue`：抹这张单的 childId / reviewerChildId / auditorChildId，**外加登记表里
 *   归到这张单的残留键**（#244：`set childId=''` 之后台账字段全空，光看台账就再也找不到那条登记）；
 * - 多目标**一起成功或一起失败**：任一归属不符就整批不删（`unmarkChildren` 在同一把锁内
 *   先全量校验再删），不会留下「删了一半」的现场。
 *
 * #218 `adopt=true`：只接管**登记自身判不出归属**的键（没有 `issue` 字段 / `issue:<N>` label /
 * `issue-<N>` 副本路径 —— 正是过去三个入口一起抛 `MARK_OWNERSHIP_UNKNOWN` 的那批）。有归属的键
 * 照旧逐条比对，所以 `adopt` 删不掉别人的活登记，不是抢键后门。接管动作必留痕：审计流水
 * （`runtime/adopted-*.jsonl`，键/时间/调用方会话）+ 台账 `unmarkAdopted`。
 */
async function unmarkOp(args, context) {
  const dir = String(context?.dir ?? '');
  const issueId = String(args?.id ?? '').trim().replace(/^#/, '');
  if (!issueId) {
    // 归属是必填项（#151 审校）：没有 issue 号就无从校验「这张登记是不是这张单的」，
    // 按会话键裸删会抹掉别单的同名登记。
    return { ok: false, text: 'unmark 需要 id（issue 号）声明归属：会话名是全局键，只给 sessionId/name 无法校验它属于哪张单。先用 `code_op op=issues` 或账本查到 issue 号。' };
  }
  const explicit = [args?.sessionId, args?.name]
    .map((value) => String(value ?? '').trim())
    .filter(Boolean);
  const issue = dir ? await getIssue(dir, issueId).catch(() => null) : null;
  const adopt = args?.adopt === true;
  // 锁内被接管的键回传到这里：`unmarkChild` 的 boolean / `unmarkChildren` 的数组签名不动，
  // 免得动既有调用点（回执与留痕只有 op 层需要）。
  const adopted = [];
  const expect = {
    issue: issueId,
    repo: String(issue?.worktree ?? '').trim() || dir,
    adopt,
    onAdopted: (key) => adopted.push(key),
  };
  let removed = [];
  try {
    if (explicit.length === 1) {
      removed = unmarkOne(issueId, explicit[0], expect);
    } else if (explicit.length) {
      // 两个键一起给：仍按「一起成功或一起失败」抹（unmarkOne 只收一个键）。
      removed = unmarkChildren(explicit.map((sessionId) => ({ sessionId, expect })));
    } else {
      removed = unmarkForIssue(issueId, {
        ...expect,
        childId: issue?.childId,
        reviewerChildId: issue?.reviewerChildId,
        auditorChildId: issue?.auditorChildId,
      });
    }
  } catch (error) {
    if (['MARK_OWNERSHIP_UNKNOWN', 'MARK_OWNERSHIP_MISMATCH',
      'MARKS_READ_FAILED', 'MARKS_WRITE_CONFLICT', 'MARKS_PERSIST_FAILED'].includes(error?.code)) {
      // 整批未落地（unmarkChildren 先全量校验），report 里不需要交代「删了一半」。
      // #244：登记表读不出来/写失败时判不了 ≠ 空表 —— 一律 fail closed，绝不报「已抹除」。
      return { ok: false, text: error.message, data: { code: error.code } };
    }
    throw error;
  }
  const checked = explicit.length
    ? explicit
    : [issue?.childId, issue?.reviewerChildId, issue?.auditorChildId].map((value) => String(value ?? '').trim()).filter(Boolean);
  if (!removed.length) {
    return {
      ok: false,
      text: `issue #${issueId} 没有可抹的会话登记${checked.length ? `（${checked.join('、')} 已不在登记表）` : '（账本里没有 childId/reviewerChildId/auditorChildId）'}。`,
    };
  }
  // #218：真删掉的才留痕（校验通过但整批被后一条拒掉时 adopted 里可能有残留）。
  const taken = await recordAdoptions({ adopted, removed, dir, issueId, issue, agent: context?.exec?.agent });
  const adoptedNote = taken.length
    ? ` 已接管无主登记 ${taken.map((one) => one.key).join('、')}（原 issue 字段为空，adopt 接管后删除；`
      + `${taken[0].ledger ? `台账 unmarkAdopted 已记 @${taken[0].ledger}` : '台账未记（issue 不在账本或写入失败，以审计流水为准）'}）。`
    : '';
  return {
    ok: true,
    text: `已抹除会话登记：${removed.join('、')}。${explicit.length ? '同单其它 childId 键未动。' : ''}${adoptedNote}`,
  };
}

/**
 * #218：`adopt` 的留痕（审计流水 + 台账 `unmarkAdopted`）。
 *
 * 两处都写、两处都不许拖垮删除本身：键已经删掉了，写痕失败只影响事后对账 —— 回执里如实写出来，
 * 不要拿它把一次成功的删除报成失败。台账那笔只在 issue 真的在账本里时才写（否则
 * `upsertIssue` 会顺手造一条新行）。
 *
 * @returns 每条被接管键的留痕结果（`{key, by, at, ledger?, auditError?}`）
 */
async function recordAdoptions({ adopted, removed, dir, issueId, issue, agent }) {
  const keys = [...new Set(adopted)].filter((key) => removed.includes(key));
  if (!keys.length) return [];
  // by = 调用方会话。宿主路径取 sessionIdOf；无宿主路径（MCP / CLI，context.agent 为空）没有 id，
  // 回落 agent.name，再回落 'unknown' —— 留痕里记空串等于「谁接管了」事后永远查不到。
  const by = sessionIdOf(agent) || String(agent?.name ?? '').trim() || 'unknown';
  const at = new Date().toISOString();
  const trail = [];
  for (const key of keys) {
    const record = { key, by, at };
    try {
      appendUnmarkAdoption({ key, by, issue: issueId, at });
    } catch (error) {
      record.auditError = String(error?.message ?? error);
    }
    trail.push(record);
  }
  if (dir && issue) {
    const history = Array.isArray(issue.unmarkAdopted) ? issue.unmarkAdopted : [];
    try {
      await upsertIssue(dir, {
        id: issueId,
        // 台账只记三元组；auditError / ledgerError 是回执用的一次性诊断，不进历史。
        unmarkAdopted: [...history, ...trail.map(({ key, at, by: who }) => ({ key, at, by: who }))],
      });
      for (const record of trail) record.ledger = at;
    } catch (error) {
      for (const record of trail) record.ledgerError = String(error?.message ?? error);
    }
  }
  return trail;
}

/**
 * `code_op plan action=view` 的实现（#267）：面板三档（主线/支线/项目树）一次取数据，**只读**。
 *
 * 数据只有两份来源：台账 issues（`loadIssues`）与 `docs/implementation-plan.md` 的文本；
 * 推导住在 `lib/concerto-plan.js`（纯函数），这里只负责把两份读进来。
 * 不 `mutateLedger`、不写文件、不加锁 —— 读台账本来就有 fs-lock 的读侧语义，这里不需要额外保护。
 * 回执给人一段摘要，完整结构放 `data`（面板要的是结构，不是这句话）。
 */
export async function planOp(args, context) {
  const action = String(args?.action ?? 'view').trim() || 'view';
  if (action !== 'view') return { ok: false, text: `plan 只接受 action=view，收到 ${JSON.stringify(args?.action)}` };
  const dir = String(context?.dir ?? '').trim();
  if (!dir) return { ok: false, text: 'plan 需要仓库目录：传 work=<仓库名或目录>。' };
  const [ledger, markdown] = await Promise.all([
    loadIssues(dir),
    readFile(join(dir, 'docs', 'implementation-plan.md'), 'utf8').catch(() => ''),
  ]);
  const plan = planOf({ issues: ledger.issues, headings: parseStageHeadings(markdown), now: Date.now() });
  const lanes = plan.lanes.map((lane) => `${lane.id}（开放 ${lane.open} / 完成 ${lane.done}）`).join('、');
  const stages = plan.stages.map((stage) => `${stage.id} ${stage.state}（${stage.issues.length} 单）`).join('、');
  return {
    ok: true,
    text: `计划视图（只读，${dir}）：\n`
      + `支线：${lanes || '（无）'}\n`
      + `阶段：${stages || '（无：docs/implementation-plan.md 里没有 `## S…` 标题）'}\n`
      + `项目树：原样透传 ${plan.tree.issues.length} 条 issue（rounds 由前端现算，后端不重算）`,
    data: plan,
  };
}

/**
 * 宿主服务取用（能力实测用）：只有 `agents` / `subagents` 两个服务与 probe 的四方法求交有关。
 * 取不到或取用抛错一律给 null —— probe 侧 fail-closed，不在这里拿配置猜一个「应该能跑」。
 */
function hostServices(ctx) {
  if (!ctx?.get) return { agents: null, subagents: null };
  try {
    return { agents: ctx.get('agents') ?? null, subagents: ctx.get('subagents') ?? null };
  } catch {
    return { agents: null, subagents: null };
  }
}

/** 席位存储根：与 `scripts/concerto-hub.mjs` 的 --state-dir 默认值一致（<workspace>/.Concerto/hub）。 */
const seatsRootOf = (dir) => join(String(dir ?? '').trim(), '.Concerto', 'hub');

/** §2.9：capabilities 的席位视图（展示不做闸）。空目录 = 全零，不去拼相对路径。 */
export function seatsView(dir) {
  const root = String(dir ?? '').trim();
  if (!root) return { total: 0, vacant: 0, rotating: 0, orphan: 0, bySeat: [] };
  const seats = listSeats(seatsRootOf(root));
  return {
    total: seats.length,
    vacant: seats.filter((s) => s.state === 'vacant').length,
    rotating: seats.filter((s) => s.state === 'rotating').length,
    orphan: seats.filter((s) => s.orphan).length,
    bySeat: seats.map((s) => ({
      seat: s.seat, state: s.state, epoch: s.epoch, parentSeat: s.parentSeat ?? null,
      incumbent: s.incumbent ?? null, orphan: s.orphan === true,
    })),
  };
}

function seatFail(action, code, reason) {
  return { ok: false, text: `seat ${action} 被拒：${code} —— ${reason}`, data: { code, reason } };
}

function seatResult(action, out) {
  if (!out?.ok) return seatFail(action, out?.code ?? 'SEAT_FAILED', out?.reason ?? '未知原因');
  const r = out.seat;
  const inc = r.incumbent ? ` incumbent=${r.incumbent.host}/${r.incumbent.sessionId}` : '';
  return { ok: true, text: `${action} 完成：${r.seat} state=${r.state} epoch=${r.epoch}${inc}`, data: { seat: r } };
}

/** `acceptedOps`：undefined = 没传（不改）；非数组 = 参数形状错，一律拒（旧实现会静默清空成 `[]`）。 */
function seatAcceptedOps(value) {
  if (value === undefined) return { present: false };
  if (!Array.isArray(value)) {
    return { error: `acceptedOps 必须是字符串数组，收到 ${value === null ? 'null' : typeof value}` };
  }
  return { present: true, ops: value.map((x) => String(x).trim()).filter(Boolean) };
}

/**
 * 调用方身份（§2.4 硬锁二），三种结果，**认不出就拒**：
 *   - `{ actor: null, denied: null }`：本地直调（context 里既无 `seatId` 也无 `exec` / `agent`
 *     —— 人跑 CLI / 本地脚本）才允许免 actor；
 *   - `{ actor, denied: null }`：带身份。席位来自 hub 转投递注入的 `ctx.seatId`；会话 id 取宿主
 *     `sessionIdOf(agent)`，MCP/headless 无宿主调用方只有 principal（`exec.agent.name`），
 *     按 A3b 口径它就是 `incumbent.sessionId`；
 *   - `{ actor: null, denied }`：有调用方痕迹（`exec` / `agent` / `seatId`）却取不到会话 id 或
 *     principal → fail-closed 拒。缺身份 ≠ 本地直调（#482 审校：认不出身份的调用方拿到最强权限）。
 */
function seatActorOf(context) {
  const seat = String(context?.seatId ?? '').trim();
  const agent = context?.exec?.agent ?? context?.agent ?? null;
  const sessionId = sessionIdOf(agent) || String(agent?.name ?? '').trim();
  const callerPresent = Boolean(seat) || agent != null || context?.exec != null;
  if (!callerPresent) return { actor: null, denied: null };
  if (!sessionId) {
    return {
      actor: null,
      denied: '认不出调用方身份（有 exec/agent/seatId 却取不到 sessionId 或 principal）；只有本地直调能免 actor',
    };
  }
  return { actor: { seat, host: String(context?.host ?? '').trim() || hostname(), sessionId }, denied: null };
}

/** `actor` 是否正是该席位当前的 incumbent（席位名 + host + sessionId 三样都对上）。 */
function seatIncumbentHolds(actor, rec) {
  const inc = rec?.incumbent;
  return Boolean(inc) && actor.seat === rec.seat && actor.host === inc.host && actor.sessionId === inc.sessionId;
}

/** 新 parentSeat 链不能绕回自己（自指在别处先拦；这里管「既有孤儿席位把新席位指回去」）。 */
function seatParentCycle(all, seat, parentSeat) {
  const byName = new Map(all.map((s) => [s.seat, s]));
  const seen = new Set();
  for (let cur = parentSeat; cur; cur = byName.get(cur)?.parentSeat ?? null) {
    if (cur === seat) return true;
    if (seen.has(cur)) return false; // 别处既有的坏环，不是本单造的
    seen.add(cur);
  }
  return false;
}

function seatLines(view) {
  if (!view.total) return '席位：无（还没登记任何席位）';
  return view.bySeat.map((s) => {
    const inc = s.incumbent ? `${s.incumbent.host}/${s.incumbent.sessionId}` : '—';
    return `${s.seat} · ${s.state} · epoch=${s.epoch} · parent=${s.parentSeat ?? '—'} · ${inc}${s.orphan ? ' · 孤儿（父席位不存在）' : ''}`;
  }).join('\n');
}

/**
 * `code_op op=seat`（#482，A3c-1）：席位管理面。
 *
 * 落盘、树边、单射、环判一律走 `lib/concerto-seats.js`（别在这里重写第二份）。这里只补存储层不管的事：
 *   - `register` 的 `parentSeat`：父席位必须存在且不成环，且读改写整段进同一把锁（`<root>/seats.lock`）；
 *   - `reassign` / `rotate` 把调用方 `actor` 透传下去（`reassignIncumbent` 只在 actor 存在时才校验父席位）；
 *   - `register` / `vacate` 的 actor 闸（§2.4 硬锁二：管理面只有父席位的当前 incumbent 或本地直调能做）。
 */
export async function seatOp(args, context = {}) {
  const action = String(args?.seatOp ?? 'list').trim() || 'list';
  const dir = String(context?.dir ?? args?.work ?? '').trim();
  if (!dir) return seatFail(action, 'WORK_REQUIRED', '席位目录未知：context.dir 与 args.work 都是空');
  const root = seatsRootOf(dir);
  if (action === 'list') {
    const view = seatsView(dir);
    return { ok: true, text: seatLines(view), data: view };
  }
  const seat = String(args?.seat ?? '').trim();
  if (!SEAT_RE.test(seat)) {
    return seatFail(action, 'SEAT_INVALID_NAME', `席位名 ${JSON.stringify(seat)} 不符 SEAT_RE（^[A-Za-z0-9_.:-]{1,64}$）`);
  }
  const host = String(args?.host ?? '').trim() || hostname();
  const caller = seatActorOf(context);
  const opsArg = seatAcceptedOps(args?.acceptedOps);
  if (opsArg.error) return seatFail(action, 'SEAT_BAD_ARGS', opsArg.error);
  if (action === 'register') {
    if (caller.denied) return seatFail(action, 'SEAT_IDENTITY_UNKNOWN', caller.denied);
    const parentSeat = String(args?.parentSeat ?? '').trim() || null;
    if (parentSeat !== null) {
      if (!SEAT_RE.test(parentSeat)) {
        return seatFail(action, 'SEAT_INVALID_NAME', `parentSeat 不合法：${JSON.stringify(parentSeat)}`);
      }
      if (parentSeat === seat) {
        return seatFail(action, 'SEAT_EDGE_DENIED', `parentSeat 不能指向自己：${seat}`);
      }
    }
    // 读改写进同一把锁（锁路径与 lib/concerto-seats.js 的 withSeatsLock 同源）：锁外 listSeats 再
    // writeSeat 会让并发 register 同席互相覆盖、绕开 SEAT_EXISTS / 成环检查（#482 审校）。
    // ponytail: seats/ 与 seats.lock 两个名字抄自 concerto-seats.js（它没导出带锁的 register，
    // 改它不在本单写域）；升级路径：它导出 registerSeat/withSeatsLock 后删掉这段直写。
    return withFileLock(join(root, 'seats.lock'), () => {
      const all = listSeats(root);
      if (all.some((s) => s.seat === seat)) {
        return seatFail(action, 'SEAT_EXISTS', `席位 ${seat} 已存在（换占位者用 reassign / rotate）`);
      }
      if (parentSeat !== null) {
        if (!all.some((s) => s.seat === parentSeat)) {
          return seatFail(action, 'SEAT_NOT_FOUND', `父席位不存在：${parentSeat}（先 register 父席位，别造孤儿）`);
        }
        if (seatParentCycle(all, seat, parentSeat)) {
          return seatFail(action, 'SEAT_EDGE_DENIED', `parentSeat=${parentSeat} 会让 ${seat} 成环`);
        }
      }
      if (caller.actor && !(parentSeat && seatIncumbentHolds(caller.actor, all.find((s) => s.seat === parentSeat)))) {
        return seatFail(action, 'SEAT_EDGE_DENIED',
          `register/${seat} 只有父席位 ${parentSeat ?? '(无)'} 的当前 incumbent 或本地直调能做（§2.4 硬锁二）`);
      }
      const record = {
        seat, parentSeat, host, workspace: null, incumbent: null, epoch: 0, state: 'vacant',
        acceptedOps: opsArg.present ? opsArg.ops : [],
      };
      mkdirSync(join(root, 'seats'), { recursive: true });
      writeFileAtomic(seatPath(root, seat), `${JSON.stringify(record, null, 2)}\n`);
      return { ok: true, text: `register 完成：${seat} state=vacant epoch=0 parent=${parentSeat ?? '—'}`, data: { seat: record } };
    }, { code: 'SEATS_LOCK_TIMEOUT' });
  }
  if (action === 'reassign') {
    if (caller.denied) return seatFail(action, 'SEAT_IDENTITY_UNKNOWN', caller.denied);
    return seatResult(action, await reassignIncumbent(root, seat, {
      host,
      sessionId: String(args?.sessionId ?? '').trim(),
      ...(args?.parentSeat !== undefined ? { parentSeat: String(args.parentSeat ?? '').trim() || null } : {}),
      ...(opsArg.present ? { acceptedOps: opsArg.ops } : {}),
      ...(caller.actor ? { actor: caller.actor } : {}),
    }));
  }
  if (action === 'rotate') {
    // rotateIncumbent 不校验 actor（只 destructure host/sessionId），所以 §2.4 硬锁二只能在这里把关：
    // 该席位自己的 incumbent、父席位当前 incumbent、或本地直调（无 actor）才能 rotate。
    if (caller.denied) return seatFail(action, 'SEAT_IDENTITY_UNKNOWN', caller.denied);
    if (caller.actor) {
      const all = listSeats(root);
      const cur = all.find((s) => s.seat === seat);
      if (!cur) return seatFail(action, 'SEAT_NOT_FOUND', `席位不存在：${seat}`);
      const parent = cur.parentSeat ? all.find((s) => s.seat === cur.parentSeat) : null;
      if (!(seatIncumbentHolds(caller.actor, cur) || seatIncumbentHolds(caller.actor, parent))) {
        return seatFail(action, 'SEAT_EDGE_DENIED',
          `rotate/${seat} 只有该席位自己的 incumbent、父席位 ${cur.parentSeat ?? '(无)'} 的当前 incumbent 或本地直调能做`);
      }
    }
    return seatResult(action, await rotateIncumbent(root, seat, {
      host, sessionId: String(args?.sessionId ?? '').trim(),
    }));
  }
  if (action === 'vacate') {
    if (caller.denied) return seatFail(action, 'SEAT_IDENTITY_UNKNOWN', caller.denied);
    if (caller.actor) {
      const all = listSeats(root);
      const cur = all.find((s) => s.seat === seat);
      if (!cur) return seatFail(action, 'SEAT_NOT_FOUND', `席位不存在：${seat}`);
      // ponytail: 闸在 vacateSeat 的锁外读，与它锁内的读之间有个小窗口（父 incumbent 恰好轮换）；
      // 升级路径：concerto-seats.js 的 vacateSeat 收 actor 后在锁内判（改它不在本单写域）。
      const parent = cur.parentSeat ? all.find((s) => s.seat === cur.parentSeat) : null;
      if (!seatIncumbentHolds(caller.actor, parent)) {
        return seatFail(action, 'SEAT_EDGE_DENIED',
          `vacate/${seat} 只有父席位 ${cur.parentSeat ?? '(无)'} 的当前 incumbent 或本地直调能做（§2.4 硬锁二）`);
      }
    }
    return seatResult(action, await vacateSeat(root, seat));
  }
  return seatFail(action, 'SEAT_INVALID_ACTION', `未知 seatOp：${JSON.stringify(action)}（register / list / reassign / rotate / vacate）`);
}

/**
 * `code_op op=capabilities`（#467）：六条 probe 实测 + 按 NEEDS × probes 给每条 op 一个结论。
 *
 * 只读、零副作用：不建副本、不改台账。`drainer` 那条**不注入 `sent`**（这里没有一次有界发送可观测），
 * 所以它恒为 `NO_DRAINER` 且 detail 写明「未实测」—— 是 fail-closed 的常量，不是实测结论。
 * 它自己 `NEEDS` 里没有宿主键，所以无宿主也要能回 —— 只是 `probes.sandbox` 会是 false（事实，不是降级失败）。
 */
export async function capabilitiesOp(args, context = {}, host = null) {
  const probes = await probeAll({ host, cwd: String(context?.dir ?? '').trim() || undefined });
  const ops = opsCapabilityView(probes, OPS.map((op) => op.name));
  // §2.8：owner 现查、不走 A1 memo（引擎存活状态随时变）。
  const ledgerOwner = ledgerWriteOwner();
  const lines = PROBE_KINDS.map((kind) => {
    const probe = probes[kind];
    return `${probe.ok ? '✓' : '✗'} ${kind}${probe.detail ? '：' + probe.detail : ''}`;
  });
  const blocked = Object.entries(ops).filter(([, value]) => value.ok !== true);
  const seats = seatsView(context?.dir ?? '');
  return {
    ok: true,
    text: '能力实测（只读）：\n' + lines.join('\n') + '\n'
      + (blocked.length
        ? '受影响的 op（' + blocked.length + '/' + OPS.length + '）：'
          + blocked.map(([name, value]) => (name + ' ' + (value.code ?? '')).trim()).join('、')
        : 'op 结论：' + OPS.length + ' 条全部放行')
      + '\n' + `席位：共 ${seats.total}，vacant ${seats.vacant}，rotating ${seats.rotating}，孤儿 ${seats.orphan}`,
    data: { probes, ops, ledgerOwner, seats },
  };
}

export function buildOpRegistry({ concertoTool, mergeTool, cancelIssue, runCommand, ctx, executorFor }) {
  /** 把工具实现当 op 实现用：工具 execute 返回 { report }，这里统一成 { ok, text }。
      工具实现可以在 report 同时带 ok:false（失败分支），网页按钮据此显示失败态。 */
  const viaTool = (tool, action) => async (args, context) => {
    const out = await tool.execute(
      { ...args, ...(action ? { action } : {}) },
      context.exec ?? { agent: context.agent },
    );
    return {
      ok: out?.ok !== false,
      text: String(out?.report ?? ''),
      ...(out?.data !== undefined ? { data: out.data } : out?.code ? { data: { code: out.code } } : {}),
      ...(out?.audit ? { audit: out.audit } : {}),
    };
  };

  const opRegistry = createOpRegistry();
  opRegistry
    .register('dispatch', viaTool(concertoTool, 'dispatch'))
    .register('submit', viaTool(concertoTool, 'submit'))
    .register('pending', viaTool(mergeTool, 'pending'))
    .register('merge', viaTool(mergeTool, 'merge'))
    .register('mergeStatus', viaTool(mergeTool, 'status'))
    .register('issues', viaTool(concertoTool, 'issues'))
    .register('repos', viaTool(concertoTool, 'repos'))
    .register('messenger', viaTool(concertoTool, 'messenger'))
    .register('set', viaTool(concertoTool, 'set'))
    .register('pr', viaTool(concertoTool, 'pr'))
    .register('autoMerge', viaTool(concertoTool, 'autoMerge'))
    .register('publish', viaTool(concertoTool, 'publish'))
    .register('linkRemote', viaTool(concertoTool, 'linkRemote'))
    .register('rule', viaTool(concertoTool, 'rule'))
    .register('watch', viaTool(concertoTool, 'watch'))
    .register('authorize', viaTool(concertoTool, 'authorize'))
    .register('unauthorize', viaTool(concertoTool, 'unauthorize'))
    .register('openItems', viaTool(concertoTool, 'openItems'))
    .register('openItemVerify', viaTool(concertoTool, 'openItemVerify'))
    .register('openItemClear', viaTool(concertoTool, 'openItemClear'))
    .register('bindAssignments', viaTool(concertoTool, 'bindAssignments'))
    .register('unmark', unmarkOp)
    .register('plan', planOp)
    .register('jobs', jobsOp)
    .register('capabilities', (args, context) => capabilitiesOp(args, context, hostServices(ctx)))
    .register('seat', (args, context) => seatOp(args, context))
    // 审校高 1：判活必须拿到真实执行器 —— 只传 ctx 时 deps.executor 恒 null，
    // 真实 DSH 宿主里带旧租约的换代一律 ROTATE_LIVENESS_UNKNOWN（missing:E1,E2）。
    .register('rotate', (args, context) => rotateLease(context.dir, args, {
      ctx,
      executor: typeof executorFor === 'function' ? executorFor(context.exec?.agent ?? context.agent ?? null) : null,
    }))
    .register('regress', viaTool(concertoTool, 'regress'))
    .register('promote', viaTool(concertoTool, 'promote'))
    .register('cancel', (args, context) => cancelIssue(context.dir, String(args.id ?? '').trim(), context.agent, {
      removeCopy: args.removeCopy === true, runCommand,
    }));

  // 契约里有、却没注册实现 = 调用时报「未知操作」。这种漏配只会在用户点下去时才暴露，
  // 所以启动时就喊一声（不抛：缺一个 op 不该拖垮整个插件）。
  {
    const unmet = opRegistry.missing();
    if (unmet.length) console.warn(`[concerto] 这些 op 没有实现，调用会失败：${unmet.join('、')}`);
  }
  return opRegistry;
}

export function buildOpTool({ opRegistry, workDir }) {
  return {
    name: 'code_op',
    description:
      'Concerto的规格化操作入口（唯一契约）。派单 / 合并 / 中止 / 台账这批操作在这里用同一份参数表调用，'
      + '与网页右栏、外部 Agent 走 HTTP 时完全一致 —— 换执行器（DSH 子 Agent 或本机 CLI）也不改契约。'
      + '缺必填参数会被逐条点出来；op 不认识时列出全部可用操作。\n\n' + describeOps(),
    parameters: genericSchema(),
    output: reportOutput((_args, value) => textResult(value.report)),
    execute: (args, exec) => (async () => {
      const name = canonicalOp(args?.op);
      if (!name) return { report: `未知操作：${args?.op ?? '（空）'}。可用：${OPS.map((o) => o.name).join('、')}` };
      // messenger 的 work 是「项目查询词」，不是仓库目录：不能走 workDir 预解析，否则
      // 「agent-bench」会被拼成本会话 cwd 下的相对路径，按名字查项目就永远落空。
      const dir = name === 'messenger' ? String(args.work ?? '').trim() : workDir(args.work, exec);
      const res = await opRegistry.run(name, { ...args, work: dir }, { dir, exec, agent: exec?.agent });
      // code 一路带到工具结果：调用方（人或脚本）要按机器码分支，
      // 不该去正则解析中文句子 —— 那是 grape 的 skip 码在做的事。
      return {
        report: res.text,
        ...(res.data?.code ? { code: res.data.code } : {}),
        ...(res.audit ? { audit: res.audit } : {}),
      };
    })().catch(rethrowUnlessLedgerRoot), // #166：副本里写台账 → 结构化拒绝，不是工具异常
  };
}
