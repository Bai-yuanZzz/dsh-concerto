// lib/tools-op.js — code_op 工具与三入口共用的 opRegistry（自 tools.js 纯搬家拆出）。
// 契约在 lib/ops.js，实现只写一次：code_op 工具 / code_studio·code_merge 工具 / 网页右栏 HTTP
// 都走这份实现，外部 Agent（CLI、别的 harness）走 HTTP op=run 也是同一条路。
import { genericSchema, createOpRegistry, describeOps, canonicalOp, OPS } from './ops.js';
import { reportOutput, textResult } from './toolkit.js';
import { getIssue } from './studio-store.js';
import { unmarkChildren, unmarkForIssue, unmarkOne } from './session-roles.js';

/**
 * `code_op op=unmark` 的实现（#151 / #175）：抹除过期会话登记的唯一机器入口。
 *
 * 过去会话名被死单占住时，人只能等 24h TTL 或手改 `marks.json` —— 而 `MARK_NAME_TAKEN`
 * 的文案却让人「unmark 后再绑」。这里把那个动作做成可执行 op，并且**带归属校验**：
 * - `id`（issue 号）**必填**：会话名是全局键，只给 `sessionId`/`name` 无从校验它属于哪张单，
 *   所以那种调用直接拒。期望身份 = `(issue.id, issue.worktree 回推的仓根)`；
 * - 给了 `sessionId`/`name` ⇒ 路由到 `unmarkOne`：**只抹点名那个键**，同单其它 childId 不动（#175 I6）；
 * - 没给 ⇒ 路由到 `unmarkForIssue`：只抹这张单在账本上的 childId / reviewerChildId / auditorChildId；
 * - 多目标**一起成功或一起失败**：任一归属不符就整批不删（`unmarkChildren` 在同一把锁内
 *   先全量校验再删），不会留下「删了一半」的现场。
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
  const expect = { issue: issueId, repo: String(issue?.worktree ?? '').trim() || dir };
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
    if (error?.code === 'MARK_OWNERSHIP_UNKNOWN' || error?.code === 'MARK_OWNERSHIP_MISMATCH') {
      // 整批未落地（unmarkChildren 先全量校验），report 里不需要交代「删了一半」。
      return { ok: false, text: error.message, data: { code: error.code } };
    }
    if (error?.code === 'MARKS_CONFIRM_UNKNOWN') {
      // #179：抹除写口已提交（rename 成功）、读回没确认 —— 这不是「抹除失败」，也不许让人重放：
      // 盘上大概率已经删干净了。说成「可能已抹除，请复核」，别把它混进上面的归属拒。
      return {
        ok: true,
        text: `会话登记可能已抹除，但读回没确认（${error.code}）：写口已提交、盘上大概率已生效，`
          + `不要重放这次抹除，读一次 marks.json 复核（${issueId}）。`,
        data: { code: error.code, committed: true },
      };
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
  return {
    ok: true,
    text: `已抹除会话登记：${removed.join('、')}。${explicit.length ? '同单其它 childId 键未动。' : ''}`,
  };
}

export function buildOpRegistry({ studioTool, mergeTool, cancelIssue, runCommand }) {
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
    };
  };

  const opRegistry = createOpRegistry();
  opRegistry
    .register('dispatch', viaTool(studioTool, 'dispatch'))
    .register('submit', viaTool(studioTool, 'submit'))
    .register('pending', viaTool(mergeTool, 'pending'))
    .register('merge', viaTool(mergeTool, 'merge'))
    .register('mergeStatus', viaTool(mergeTool, 'status'))
    .register('issues', viaTool(studioTool, 'issues'))
    .register('repos', viaTool(studioTool, 'repos'))
    .register('messenger', viaTool(studioTool, 'messenger'))
    .register('set', viaTool(studioTool, 'set'))
    .register('pr', viaTool(studioTool, 'pr'))
    .register('autoMerge', viaTool(studioTool, 'autoMerge'))
    .register('publish', viaTool(studioTool, 'publish'))
    .register('linkRemote', viaTool(studioTool, 'linkRemote'))
    .register('rule', viaTool(studioTool, 'rule'))
    .register('watch', viaTool(studioTool, 'watch'))
    .register('authorize', viaTool(studioTool, 'authorize'))
    .register('unauthorize', viaTool(studioTool, 'unauthorize'))
    .register('openItems', viaTool(studioTool, 'openItems'))
    .register('openItemVerify', viaTool(studioTool, 'openItemVerify'))
    .register('openItemClear', viaTool(studioTool, 'openItemClear'))
    .register('bindAssignments', viaTool(studioTool, 'bindAssignments'))
    .register('unmark', unmarkOp)
    .register('regress', viaTool(studioTool, 'regress'))
    .register('promote', viaTool(studioTool, 'promote'))
    .register('cancel', (args, context) => cancelIssue(context.dir, String(args.id ?? '').trim(), context.agent, {
      removeCopy: args.removeCopy === true, runCommand,
    }));

  // 契约里有、却没注册实现 = 调用时报「未知操作」。这种漏配只会在用户点下去时才暴露，
  // 所以启动时就喊一声（不抛：缺一个 op 不该拖垮整个插件）。
  {
    const unmet = opRegistry.missing();
    if (unmet.length) console.warn(`[code-studio] 这些 op 没有实现，调用会失败：${unmet.join('、')}`);
  }
  return opRegistry;
}

export function buildOpTool({ opRegistry, workDir }) {
  return {
    name: 'code_op',
    description:
      '工作室的规格化操作入口（唯一契约）。派单 / 合并 / 中止 / 台账这批操作在这里用同一份参数表调用，'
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
      return { report: res.text, ...(res.data?.code ? { code: res.data.code } : {}) };
    })(),
  };
}
