/**
 * concerto / concerto-rotate —— 持租者换代（`code_op rotate`，#490）。
 *
 * 四步固定顺序，每步成功即覆写 `runtime/rotations/<rotationId>/state.json`：
 *   S1 preflight（判活闸 + 草稿 handoff）
 *   S2 spawn    （ensureSession）
 *   S3 move     （marks 改指 newSid + 老 sid 落 rotated 墓碑）
 *   S4 announce （heartbeat CAS → upsertSession → promptSession 投一次手册）
 *
 * 硬约束：不 export default；不调 sessionMetrics / decodeSessionLog（只走 B1 的 readSessionWatermark）。
 * 依赖全部走 deps 注入（测试用的假件），缺省值是真实现。
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { classify as realClassify, logClassify as realLogClassify } from './session-classify.js';
import { ensureSession as realEnsureSession, promptSession as realPromptSession } from './concerto-sessions.js';
import { appendSettledTombstone as realAppendSettledTombstone, markChild as realMarkChild, markOf, updateMarksFile, isTombstoned } from './session-roles.js';
import { heartbeat as realHeartbeat, leaseHolderOf } from './concerto-roles.js';
import { upsertSession as realUpsertSession } from './concerto-workspace.js';
import { mutateLedger as realMutateLedger, loadIssues } from './concerto-store.js';
import { readSessionWatermark, watermarkLine, watermarkAnchorLine } from './concerto-watermark.js';
import { writeFileAtomic } from './fs-lock.js';

/** 会话 id 的合法形状（`isSafeSessionId` 的宽松版：rotate 自己造 id 时过一遍）。 */
export function isSafeNewSid(value) {
  const sid = String(value ?? '').trim();
  if (!sid || sid.length > 128) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(sid);
}

const shortHash = (text) => createHash('sha1').update(String(text)).digest('hex').slice(0, 10);

/** rotationId = rotate:<targetType>:<targetKey>:<oldSid> 的短哈希（稳定，不随重跑变）。 */
export function rotationIdOf(targetType, targetKey, oldSid) {
  return `rot-${shortHash(`rotate:${targetType}:${targetKey}:${oldSid}`)}`;
}

/** rotations 根：<repoRoot>/.Concerto/runtime/rotations（preset 按目录计数派生代数）。 */
export function rotationsRoot(root) {
  return join(root, '.Concerto', 'runtime', 'rotations');
}

function statePath(root, rotationId) {
  return join(rotationsRoot(root), rotationId, 'state.json');
}

function handoffPath(root, rotationId) {
  return join(rotationsRoot(root), rotationId, 'handoff.json');
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeAtomic(file, value) {
  // 同进程撞名 / rename 抢占用 fs-lock 的写入器（pid+时间戳取名、mkdir 重试、rename 重试、读回校验）。
  writeFileAtomic(file, JSON.stringify(value, null, 2));
}

const STEP_ORDER = ['preflight', 'spawn', 'move', 'announce', 'done'];

function stepRank(step) {
  const i = STEP_ORDER.indexOf(String(step ?? ''));
  return i < 0 ? -1 : i;
}

/** 某角色所有已完成换代的边（newSid → oldSid）；代数沿链数。 */
function doneRotationEdges(root, role) {
  const edges = new Map();
  try {
    for (const name of readdirSync(rotationsRoot(root))) {
      const st = readJson(join(rotationsRoot(root), name, 'state.json'));
      if (!st || st.step !== 'done' || st.role !== role || !st.newSid) continue;
      edges.set(String(st.newSid), String(st.oldSid ?? ''));
    }
  } catch { /* 没有 rotations 目录 = 没有换代记录 */ }
  return edges;
}

function generationAlong(edges, sid) {
  let gen = 1;
  let cur = String(sid ?? '');
  const seen = new Set();
  while (cur && edges.has(cur) && !seen.has(cur) && gen <= 100) {
    seen.add(cur);
    cur = edges.get(cur);
    gen += 1;
  }
  return gen;
}

/**
 * 找同一个目标上还没走完的换代现场。重跑时 holder 可能已被 S4 的 CAS 从 oldSid 翻成
 * newSid（审校高 1）：所以按 target 搜，并认 old / new 两侧的 sid。
 * includeDone=true（显式带 step 重跑某一步）时也认已完成的记录；待续现场优先于已完成记录。
 */
function findPendingRotation(root, targetType, targetKey, holder, includeDone = false) {
  if (!holder) return null;
  let names = [];
  try { names = readdirSync(rotationsRoot(root)); } catch { return null; }
  let best = null;
  for (const name of names) {
    const st = readJson(join(rotationsRoot(root), name, 'state.json'));
    if (!st || !st.step) continue;
    if (st.step === 'done' && !includeDone) continue;
    if (st.targetType !== targetType || String(st.targetKey ?? '') !== String(targetKey)) continue;
    if (String(st.oldSid ?? '') !== holder && String(st.newSid ?? '') !== holder) continue;
    const rank = st.step === 'done' ? -2 : stepRank(st.step);
    if (!best || rank > best.rank || (rank === best.rank && String(st.at ?? '') > String(best.state.at ?? ''))) {
      best = { rotationId: name, state: st, rank };
    }
  }
  return best;
}

/* ------------------------------------------------------------------ 读租约 */

/**
 * 读租约并判活：`{sid, at, verdict, evidence, watermark}`。
 * role 无持租者 → verdict:'none'。classify 判活见 lib/session-classify.js:488。
 */
export async function readLease(root, role, deps = {}) {
  const sid = String(leaseHolderOf(root, role) ?? '').trim();
  if (!sid) return { sid: '', verdict: 'none', at: new Date().toISOString(), evidence: null, watermark: null };
  const classify = deps.classify ?? realClassify;
  const executor = deps.executor ?? null;
  const result = await classify(executor, sid, {
    root, sid: deps.selfSid ?? '', layer: 'rotate',
  });
  const wm = (deps.readWatermark ?? readSessionWatermark)({ sid, ...(deps.watermarkOpts ?? {}) });
  return {
    sid,
    verdict: result?.verdict ?? 'unknown',
    evidence: result?.evidence ?? null,
    watermark: wm,
    at: new Date().toISOString(),
  };
}

/* ------------------------------------------------------------------ 闸表 */

const GATE_MESSAGES = {
  alive: '老会话还活着（alive），不能换代；确实要换请带 force=true + operator。',
  resumable: '老会话是 resumable —— 能续跑的不是尸体，不能换代；确实要换请带 force=true + operator。',
  unknown: '判活 UNKNOWN，判不了就不换代；确实要换请带 force=true + operator。',
};

function missingEvidence(evidence) {
  let inputs = {};
  try { inputs = JSON.parse(evidence?.inputs ?? '{}'); } catch { /* 证据读不出就按全缺 */ }
  const missing = [];
  if (!inputs?.e1?.inLive && !inputs?.gone?.inGone) missing.push('E1');
  if (!inputs?.end) missing.push('E2');
  return missing;
}

/* ------------------------------------------------------------------ 能力前置 */

/** S1 就探：sessionController / workspaceRegistry 缺什么都没动。全名用 DEPS 的形状：`session.prompt` 等。 */
export function missingRotationCapabilities(ctx) {
  const controller = safeGet(ctx, 'sessionController');
  const registry = safeGet(ctx, 'workspaceRegistry');
  const missing = [];
  if (typeof controller?.resolveAgent !== 'function') missing.push('session.resolveAgent');
  if (typeof controller?.create !== 'function') missing.push('session.create');
  if (typeof controller?.prompt !== 'function') missing.push('session.prompt');
  if (typeof registry?.create !== 'function') missing.push('workspace.create');
  return missing;
}

function safeGet(ctx, name) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(name) : (ctx?.[name] ?? null);
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ objectives */

function issueObjectives(issues) {
  return (issues ?? [])
    .filter((row) => String(row?.status ?? '') !== 'DONE')
    .map((row) => `#${row.id} ${String(row.title ?? '').trim()}`.trim());
}

function anchorNextLine(root, role) {
  try {
    const text = readFileSync(join(root, '.Concerto', 'memory', 'roles', sanitizeRole(role), 'state.md'), 'utf8');
    const line = text.split(/\r?\n/).find((l) => /^\s*-\s*next\s*[：:]/.test(l));
    return line ? line.replace(/^\s*-\s*next\s*[：:]\s*/, '').trim() : '';
  } catch {
    return '';
  }
}

function sanitizeRole(role) {
  return String(role ?? '').trim().replace(/[^A-Za-z0-9_.-]/g, '_') || 'director';
}

/* ------------------------------------------------------------------ 默认依赖 */

/** 判活用的父会话 id：老会话自己的 mark（typed 不算身份）→ 调用方给的 parentId。 */
function livenessParentId(sid, deps = {}) {
  const mark = markOf(sid);
  const fromMark = mark?.provenance === 'typed' ? '' : String(mark?.parentId ?? '').trim();
  return fromMark || String(deps.parentId ?? '').trim() || undefined;
}

/* ------------------------------------------------------------------ 主入口 */

/**
 * `code_op rotate` 的实现。返回 `{ok, code, text, data}`。
 * @param {string} root 仓库根（主工作树）
 * @param {{role?:string, id?:string, newSid?:string, force?:boolean, operator?:string, step?:string}} args
 * @param {object} deps 注入依赖（classify/ensureSession/promptSession/markChild/appendSettledTombstone/
 *   heartbeat/upsertSession/mutateLedger/readWatermark/ctx/executor/now/…）
 */
export async function rotate(root, args = {}, deps = {}) {
  const dir = String(root ?? '').trim();
  const now = typeof deps.now === 'function' ? deps.now : () => new Date();
  const ctx = deps.ctx ?? null;
  const roleArg = String(args.role ?? '').trim();
  const idArg = String(args.id ?? '').trim().replace(/^#/, '');
  const force = args.force === true;
  const operator = String(args.operator ?? '').trim();
  // step=<preflight|spawn|move|announce>：从该步起强制重做（补落卡住的那一步；之前的按 state 跳过）
  const rerunFromStep = String(args.step ?? '').trim();
  const fail = (code, detail = '', data = {}) => ({ ok: false, code, text: `${code}${detail ? '：' + detail : ''}`, data: { code, ...data } });

  if (rerunFromStep && !['preflight', 'spawn', 'move', 'announce'].includes(rerunFromStep)) {
    return fail('ROTATE_BAD_STEP', 'step 只能是 preflight / spawn / move / announce');
  }

  /* ------------------------------ 目标与 rotationId */
  let targetType = '';
  let targetKey = '';
  let oldSid = '';
  let role = roleArg;
  let issue = null;
  if (idArg) {
    targetType = 'issue';
    targetKey = idArg;
    const ledger = await (deps.loadIssues ?? loadIssues)(dir);
    issue = (ledger.issues ?? []).find((row) => String(row.id) === idArg) ?? null;
    if (!issue) return fail('ROTATE_NO_TARGET', `台账里没有 #${idArg}`);
    oldSid = String(issue.childId ?? '').trim();
    if (!oldSid) return fail('ROTATE_NO_LEASE', `#${idArg} 没有 childId，没有可换代的租约`);
    if (!role) role = String(markOf(oldSid)?.role ?? '').trim();
  } else if (roleArg) {
    targetType = 'role';
    targetKey = roleArg;
    oldSid = String(leaseHolderOf(dir, roleArg) ?? '').trim();
  } else {
    return fail('ROTATE_NO_TARGET', '需要 role=<角色名> 或 id=<issue号> 之一');
  }
  /* ------------------------------ 定位换代现场（首次 / 续跑） */
  let rotationId = rotationIdOf(targetType, targetKey, oldSid);
  let stateFile = statePath(dir, rotationId);
  let saved = readJson(stateFile);
  if (!saved) {
    const pending = findPendingRotation(dir, targetType, targetKey, oldSid, Boolean(rerunFromStep));
    if (pending) {
      rotationId = pending.rotationId;
      stateFile = statePath(dir, rotationId);
      saved = pending.state;
    }
  }
  if (saved?.oldSid) oldSid = String(saved.oldSid);
  if (!role) role = String(saved?.role ?? '').trim() || String(markOf(oldSid)?.role ?? '').trim();
  let state = saved ?? { rotationId, step: '', newSid: '', at: '', failures: [], role, oldSid, targetType, targetKey };
  let done = stepRank(state.step);

  const targetArg = targetType === 'issue' ? `id=${targetKey}` : `role=${role || roleArg}`;
  // 失败回执必须带下一步重跑命令（审校高 1 / 设计 H5）。
  const failStep = (code, detail, step, extra = {}) => {
    const out = fail(code, detail, { step, rotationId, ...extra });
    out.data.retry = `code_op rotate ${targetArg} step=${step}`;
    out.text += `\n下一步：重跑 ${out.data.retry}`;
    return out;
  };

  const rerunFrom = rerunFromStep ? stepRank(rerunFromStep) : -1;

  const saveState = (step) => {
    state = { ...state, step, at: now().toISOString() };
    state.at = now().toISOString();
    try { writeAtomic(stateFile, state); } catch { /* 落不了盘也继续：state 只在回执里 */ }
    done = stepRank(step);
  };

  const stepDone = (name) => {
    const rank = stepRank(name);
    if (rerunFrom >= 0 && rank >= rerunFrom) return false; // 显式从某步起跑：该步和它之后的都重跑
    return done >= rank;
  };

  /* ------------------------------ S1 preflight */
  if (!stepDone('preflight')) {
    // 能力闸：缺一个就不动
    const missing = ctx ? missingRotationCapabilities(ctx) : (deps.missingCapabilities ?? []);
    if (missing.length) {
      return fail('OP_DEGRADED', `rotate 缺能力：${missing.join('、')}`, { missing });
    }
    // 判活（role 目标读 lease；issue 目标用 classify 判 childId）
    let verdict = 'none';
    let evidence = null;
    let watermark = null;
    if (oldSid) {
      verdict = deps.verdict ?? null;
      evidence = deps.evidence ?? null;
      if (!verdict || !evidence) {
        const oldMark = markOf(oldSid);
        const classified = await (deps.classify ?? realClassify)(deps.executor ?? null, oldSid, {
          root: dir, sid: deps.selfSid ?? '', layer: 'rotate',
          parentId: livenessParentId(oldSid, deps),
          sessionRoot: deps.sessionRoot,
          typed: oldMark?.provenance === 'typed',
        });
        verdict = classified?.verdict ?? 'unknown';
        evidence = classified?.evidence ?? null;
        // H3 / 审校高 2：判活必须留痕（与 watcher 同通道、同参数），证据写进既有 .Concerto/tool-gate.log。
        (deps.logClassify ?? realLogClassify)(dir, evidence);
      }
      watermark = (deps.readWatermark ?? readSessionWatermark)({ sid: oldSid, ...(deps.watermarkOpts ?? {}) });
    }
    // 闸：force 才放行；force 必须带 operator
    if (verdict !== 'none' && verdict !== 'dead') {
      if (force && !operator) return fail('ROTATE_OPERATOR_REQUIRED', 'force=true 必须同时给 operator=<操作者>');
      if (!force) {
        if (verdict === 'alive') return fail('ROTATE_LEASE_LIVE', GATE_MESSAGES.alive, {});
        if (verdict === 'resumable') return fail('ROTATE_LEASE_RESUMABLE', GATE_MESSAGES.resumable, {});
        const miss = missingEvidence(evidence);
        return fail('ROTATE_LIVENESS_UNKNOWN', `${GATE_MESSAGES.unknown}（missing:${miss.join(',') || 'E1'}）`, { missing: miss });
      }
    }
    // 目标 newSid
    const newSid = String(args.newSid ?? state.newSid ?? `session-rotate-${rotationId}-1`).trim();
    if (!isSafeNewSid(newSid)) return fail('ROTATE_BAD_SID', `newSid 形状不合法：${newSid}`);
    state.newSid = newSid;

    // 草稿 handoff（objectives / watermark / risk / next）
    const ledger = await (deps.loadIssues ?? loadIssues)(dir);
    const objectives = [...new Set([
      ...issueObjectives(ledger.issues),
      ...(anchorNextLine(dir, role) ? [anchorNextLine(dir, role)] : []),
    ])].slice(0, 20);
    const wmLine = watermarkLine(watermark);
    const anchorLine = watermarkAnchorLine(watermark, now());
    const handoff = {
      rotationId, role, oldSid, newSid, targetType, targetKey,
      objectives,
      // 保留完整 watermark（含 state）：heartbeat 的 watermarkAnchorLine 要求 state==='measured'，
      // 裁成 4 字段会让水位锚点行恒空（C19 假绿）。
      watermark: watermark ?? null,
      watermarkLine: wmLine,
      watermarkAnchorLine: anchorLine,
      verdict,
      risk: verdict === 'unknown' ? 'UNKNOWN' : (force ? `force(${operator})` : 'dead'),
      next: objectives[0] ?? '',
      at: now().toISOString(),
    };
    try { writeAtomic(handoffPath(dir, rotationId), handoff); } catch { /* 草稿落不了盘不影响主流程 */ }
    state.objectives = objectives;
    state.handoff = handoff;
    deps.onStep?.('preflight', { rotationId, oldSid, newSid });
    saveState('preflight');
  } else if (!state.handoff) {
    // 断点续跑：handoff 草稿可能在盘上
    state.handoff = readJson(handoffPath(dir, rotationId)) ?? null;
    state.objectives = state.handoff?.objectives ?? [];
  }

  /* ------------------------------ S2 spawn */
  if (!stepDone('spawn')) {
    const newSid = state.newSid;
    if (!newSid) return fail('ROTATE_SPAWN_FAILED', 'state.newSid 为空（preflight 没写成功）', { step: 'spawn' });
    // 审校高 2：issue 目标必须起在副本里（cwd 与 marks.worktree 都取 issue/worktree），
    // 否则新写者拿不到副本写闸、写盘基准落主工作树。
    const cwd = String(deps.cwd ?? '').trim()
      || String(issue?.worktree ?? '').trim()
      || String(oldSid ? markOf(oldSid)?.worktree : '').trim()
      || String(state.newSid ? markOf(state.newSid)?.worktree : '').trim()
      || String(deps.worktree ?? '').trim()
      || dir;
    const res = await (deps.ensureSession ?? realEnsureSession)(ctx, {
      sessionId: newSid, cwd, title: `接管 · ${role || targetType + ':' + targetKey}`,
    });
    if (!res?.ok) {
      state.failures = [...(state.failures ?? []), { step: 'spawn', at: now().toISOString(), error: String(res?.error ?? 'UNKNOWN') }];
      try { writeAtomic(stateFile, state); } catch { /* ignore */ }
      return failStep('ROTATE_SPAWN_FAILED', String(res?.error ?? 'UNKNOWN'), 'spawn');
    }
    deps.onStep?.('spawn', { rotationId, newSid });
    saveState('spawn');
  }

  /* ------------------------------ S3 move */
  if (!stepDone('move')) {
    const newSid = state.newSid;
    const oldMark = oldSid ? markOf(oldSid) : null;
    // 断点续跑：老 mark 可能已被上一次 move 摘掉，此时从已经写好的新 mark 继承写域/标签，
    // 避免重跑把 writeScope / label / worktree 冲成空。
    const prevMark = oldMark ?? (state.newSid ? markOf(state.newSid) : null);
    const writeScope = Array.isArray(prevMark?.writeScope) ? prevMark.writeScope : [];
    const markRole = role || String(prevMark?.role ?? '').trim() || 'director';
    const label = targetType === 'issue'
      ? (String(prevMark?.label ?? '').trim() || `issue:${targetKey}`)
      : `role:${markRole}`;
    const info = {
      role: markRole,
      label,
      writeScope,
      parentId: deps.parentId ?? prevMark?.parentId ?? '',
      worktree: String(deps.worktree ?? '').trim()
        || String(prevMark?.worktree ?? '').trim()
        || String(issue?.worktree ?? '').trim(),
      issue: issue ? String(issue.id) : String(prevMark?.issue ?? ''),
      repo: deps.repo ?? prevMark?.repo ?? '',
    };
    try {
      await (deps.markChild ?? realMarkChild)(newSid, info);
      if (deps.markRoleOwner) await deps.markRoleOwner(newSid, oldSid, info);
      else if (oldSid && oldMark?.role === info.role) {
        try {
          updateMarksFile((marks) => {
            const row = marks?.[oldSid];
            if (row && row.role === info.role) delete marks[oldSid];
            return marks;
          });
        } catch { /* 老键摘不掉不致命：墓碑会挡住它 */ }
      }
    } catch (error) {
      state.failures = [...(state.failures ?? []), { step: 'move', at: now().toISOString(), error: String(error?.message ?? error) }];
      try { writeAtomic(stateFile, state); } catch { /* ignore */ }
      return failStep('ROTATE_MARK_FAILED', String(error?.message ?? error), 'move');
    }
    if (oldSid) {
      const already = deps.isTombstoned ? deps.isTombstoned(oldSid) : isTombstoned(oldSid);
      if (!already) {
        const tomb = {
          kind: 'rotated', rotatedTo: newSid, rotationId,
          role: markRole,
          watermark: state.handoff?.watermark ?? null,
          objectives: state.objectives ?? [],
          operator: operator || '',
          at: now().toISOString(),
        };
        try {
          await (deps.appendSettledTombstone ?? realAppendSettledTombstone)(oldSid, tomb);
        } catch (error) {
          return failStep('ROTATE_TOMBSTONE_FAILED', String(error?.message ?? error), 'move');
        }
      }
    }
    // issue 目标：台账 childId 指向 newSid
    if (targetType === 'issue') {
      try {
        await (deps.mutateLedger ?? realMutateLedger)(dir, (data) => {
          const row = (data.issues ?? []).find((it) => String(it.id) === idArg);
          if (row) { row.childId = newSid; row.updatedAt = now().toISOString(); }
          return true;
        }, deps.mutateOpts);
      } catch (error) {
        return failStep('ROTATE_LEDGER_FAILED', String(error?.message ?? error), 'move');
      }
    }
    deps.onStep?.('move', { rotationId, oldSid, newSid });
    saveState('move');
  }

  /* ------------------------------ S4 announce */
  if (!stepDone('announce')) {
    const newSid = state.newSid;
    const handoff = state.handoff ?? {};
    const wmText = handoff.watermarkLine || watermarkLine(handoff.watermark);
    const objectives = Array.isArray(state.objectives) ? state.objectives : [];

    // heartbeat：只在 role 目标（state.md 是角色锚点）；issue 目标没有锚点可写
    if (targetType === 'role') {
      const cur = String(leaseHolderOf(dir, role) ?? '').trim();
      if (cur !== newSid) {
        try {
          await (deps.heartbeat ?? realHeartbeat)(dir, {
            role,
            sid: newSid,
            expectOldSid: oldSid || undefined,
            rotationId,
            next: objectives[0] ?? '',
            state: 'rotate',
            delta: `rotate ${rotationId}`,
            ...(handoff.watermark ? { watermark: handoff.watermark } : {}),
          });
        } catch (error) {
          if (error?.code === 'ROTATE_LEASE_MOVED') return fail('ROTATE_LEASE_MOVED', `租约已被别人换掉（holder=${error.holder}）`, { rotationId });
          return failStep('ROTATE_ANNOUNCE_FAILED', String(error?.message ?? error), 'announce');
        }
      }
    }

    // upsertSession：新会话的事务记录继承老会话
    try {
      await (deps.upsertSession ?? realUpsertSession)(dir, newSid, {
        inheritFrom: oldSid || undefined,
        title: `接管 · ${role || targetType + ':' + targetKey}`,
        ...(deps.upsertPatch ?? {}),
      });
    } catch (error) {
      return failStep('ROTATE_ANNOUNCE_FAILED', `upsertSession: ${String(error?.message ?? error)}`, 'announce');
    }

    // 手册：投一次，requestId 幂等
    // 代数从已完成换代的链上数（第三次换代是第 3 代，不是硬编码的第 2 代）
    const generation = oldSid ? generationAlong(doneRotationEdges(dir, role), oldSid) + 1 : 1;
    const manual = buildManual({ role, oldSid, newSid, rotationId, generation, handoff, objectives, wmText, root: dir, watermarkAnchor: handoff.watermarkAnchorLine ?? '' });
    try {
      const res = await (deps.promptSession ?? realPromptSession)(ctx, newSid, manual, { requestId: `rotate:${rotationId}` });
      if (res && res.ok === false) {
        return failStep('ROTATE_ANNOUNCE_FAILED', `promptSession: ${String(res.error ?? 'UNKNOWN')}`, 'announce');
      }
    } catch (error) {
      return failStep('ROTATE_ANNOUNCE_FAILED', String(error?.message ?? error), 'announce');
    }
    deps.onStep?.('announce', { rotationId, newSid });
    saveState('done');
  }

  return receipt('done', { rotationId, role, oldSid, newSid: state.newSid, targetType, targetKey, state, handoff: state.handoff });
}

/* ------------------------------------------------------------------ 回执 / 手册 */

function buildManual({ role, oldSid, newSid, rotationId, generation = 1, handoff, objectives, wmText, root, watermarkAnchor }) {
  const lines = [
    `# 接管：${role || '角色'}（${rotationId}）`,
    '',
    `你接替老会话 ${oldSid || '（无）'}，成为 ${role || '目标'} 的第 ${generation} 代持租者。`,
    '',
    '## 现场交接',
    `- 老会话：${oldSid || '（无）'}`,
    `- 旋转单号：${rotationId}`,
    `- 工作区：${root}`,
    '',
    '## 未完结的 objectives',
    ...(objectives.length ? objectives.map((o, i) => `${i + 1}. ${o}`) : ['（无）']),
    '',
    '## 下一步',
    `- next：${handoff?.next || objectives[0] || '（无）'}`,
    '',
  ];
  if (wmText) lines.push('## 水位', wmText, '');
  if (watermarkAnchor) lines.push(watermarkAnchor, '');
  return lines.join('\n');
}

function receipt(step, info) {
  const doneSteps = STEP_ORDER.filter((s) => s !== 'done' && stepRank(s) <= stepRank(info.state?.step ?? step)).join(', ');
  const objectives = Array.isArray(info.state?.objectives) ? info.state.objectives : [];
  const next = nextStep(info.state?.step);
  const target = info.targetType === 'issue' ? `id=${info.targetKey ?? info.state?.targetKey ?? ''}` : `role=${info.role}`;
  const lines = [
    `rotate ${info.rotationId} · role=${info.role || '-'} · old=${info.oldSid || '-'} → new=${info.newSid || '-'}`,
    `已完成步骤：${doneSteps}`,
    `step=${step}`,
    `objectives：${objectives.length} 条`,
    next ? `下一步：code_op rotate ${target} step=${next}` : '下一步：无（已换代完成）',
  ];
  return { ok: true, code: '', text: lines.join('\n'), data: { rotationId: info.rotationId, step: info.state?.step ?? step, steps: doneSteps, ...info } };
}

function nextStep(step) {
  const rank = stepRank(step);
  const next = STEP_ORDER[Math.min(rank + 1, STEP_ORDER.length - 1)];
  return next === 'done' ? '' : next;
}

/**
 * preset 锚点注入用的一行（#490）：`持租者：<sid>（第 N 代，接自 <oldSid>）`。
 * N 从 runtime/rotations 里 role 匹配且 step==='done' 的 state.json 沿 newSid→oldSid 链数出；
 * 当前持租者不在任何一条换代记录里 / 读不到目录 → ''（注入层读不到就不写）。
 */
export function leaseLineText(root, role = 'director') {
  try {
    const sid = String(leaseHolderOf(root, role) ?? '').trim();
    if (!sid) return '';
    const edges = doneRotationEdges(root, role);
    const gen = generationAlong(edges, sid);
    if (gen === 1) return '';
    return `持租者：${sid}（第 ${gen} 代，接自 ${edges.get(sid) || '（无）'}）`;
  } catch {
    return '';
  }
}

/* ------------------------------------------------------------------ demo */

/** 文件尾自检：用假 deps 跑一遍四步，断言顺序与落盘产物（不碰真宿主）。 */
export async function demo() {
  const { mkdtempSync, writeFileSync: w } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'rotate-demo-'));
  const stateDir = join(root, '.Concerto', 'memory', 'roles', 'director');
  mkdirSync(stateDir, { recursive: true });
  w(join(stateDir, 'state.md'), '# 主管锚点\n- 更新：2027-01-01T00:00:00.000Z · 会话 old-1\n', 'utf8');

  const steps = [];
  const tombs = [];
  const calls = [];
  const newSid = 'new-1';
  const res = await rotate(root, { role: 'director', newSid }, {
    classify: async () => ({ verdict: 'dead', evidence: {} }),
    readWatermark: () => ({ state: 'unproven' }),
    loadIssues: async () => ({ issues: [{ id: 1, title: 'a', status: 'READY' }] }),
    markChild: async (sid) => { calls.push(['markChild', sid]); return { role: 'director' }; },
    isTombstoned: () => false,
    appendSettledTombstone: async (sid, info) => { tombs.push({ sid, info }); return true; },
    heartbeat: async (_r, opts) => {
      calls.push(['heartbeat', opts.sid, opts.expectOldSid]);
      w(join(stateDir, 'state.md'), `# 主管锚点\n- 更新：2027-01-01T00:00:00.000Z · 会话 ${opts.sid}\n`, 'utf8');
      return {};
    },
    upsertSession: async (_r, sid, patch) => { calls.push(['upsert', sid, patch.inheritFrom]); return {}; },
    ensureSession: async () => ({ ok: true, sessionId: newSid }),
    promptSession: async (_c, sid) => { calls.push(['prompt', sid]); return { ok: true }; },
    onStep: (name) => steps.push(name),
  });

  if (!res.ok) throw new Error(`rotate demo 失败：${res.code} ${res.text}`);
  if (steps.join(',') !== 'preflight,spawn,move,announce') throw new Error(`步骤顺序不对：${steps.join(',')}`);
  if (!tombs.length || tombs[0].sid !== 'old-1' || tombs[0].info.rotatedTo !== newSid) throw new Error('墓碑没落 / 字段不对');
  if (leaseHolderOf(root, 'director') !== newSid) throw new Error('state.md 第二行不是 newSid');
  if (!leaseLineText(root, 'director').includes('第 2 代')) throw new Error(`leaseLineText 不对：${leaseLineText(root, 'director')}`);
  if (!res.text.includes('objectives：1 条')) throw new Error(`回执没打印 objectives 条数：${res.text}`);
  console.log('rotate demo ok');
}

if (process.argv[1] && /concerto-rotate\.js$/.test(process.argv[1].replace(/\\/g, '/'))) {
  await demo();
}
