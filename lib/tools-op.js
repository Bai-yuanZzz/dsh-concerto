// lib/tools-op.js — code_op 工具与三入口共用的 opRegistry（自 tools.js 纯搬家拆出）。
// 契约在 lib/ops.js，实现只写一次：code_op 工具 / concerto·code_merge 工具 / 网页右栏 HTTP
// 都走这份实现，外部 Agent（CLI、别的 harness）走 HTTP op=run 也是同一条路。
import { genericSchema, createOpRegistry, describeOps, canonicalOp, OPS } from './ops.js';
import { ledgerWriteOwner } from './concerto-store.js';
import { reportOutput, textResult } from './toolkit.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getIssue, upsertIssue, loadIssues } from './concerto-store.js';
import { planOf, parseStageHeadings } from './concerto-plan.js';
import { appendUnmarkAdoption, sessionIdOf, unmarkChildren, unmarkForIssue, unmarkOne } from './session-roles.js';
import { rethrowUnlessLedgerRoot } from './concerto-ledger-root.js';
import { listJobs, jobLine } from './concerto-jobs.js';
import { probeAll, opsCapabilityView, PROBE_KINDS } from './capability-probe.js';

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
  return {
    ok: true,
    text: '能力实测（只读）：\n' + lines.join('\n') + '\n'
      + (blocked.length
        ? '受影响的 op（' + blocked.length + '/' + OPS.length + '）：'
          + blocked.map(([name, value]) => (name + ' ' + (value.code ?? '')).trim()).join('、')
        : 'op 结论：' + OPS.length + ' 条全部放行'),
    data: { probes, ops, ledgerOwner },
  };
}

export function buildOpRegistry({ concertoTool, mergeTool, cancelIssue, runCommand, ctx }) {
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
