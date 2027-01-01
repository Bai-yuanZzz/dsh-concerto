// lib/tools.js — 12 个 DSH 工具的构建与注册（brief/check/state/merge/kb/map/review/concerto/memory/role-heartbeat/constraints/op）。
// 分层纪律：只读注入的 env，不直接注册到 ctx（注册由 index 做）；
// 宿主服务与 index 内部助手（executorFor/orchestratorFor/workDir/watcher 全家）一律经 createTools(env) 注入。
// 各工具的构建拆在同目录 tools-*.js，本文件只做解构 + 默认值 + 组装。
import { runCommand as defaultRunCommand } from './runner.js';
import { isAuthorizedWorkspaceOrChild } from './concerto-workspaces.js';
import { buildMemoryTool } from './tools-memory.js';
import { buildBriefTool, buildCheckTool, buildStateTool } from './tools-basic.js';
import { buildMergeTool } from './tools-merge.js';
import {
  buildKbTool, buildMapTool, buildReviewTool, buildConstraintsTool, buildRoleHeartbeatTool,
} from './tools-introspect.js';
import { buildLetterTool } from './tools-letter.js';
import { buildConcertoTool } from './tools-concerto.js';
import { buildOpRegistry, buildOpTool } from './tools-op.js';
import { demoPart1 } from './tools-demo.js';
import { withLedgerAgent } from './concerto-store.js';

export function createTools(env) {
  const {
    ctx,
    executorFor,
    makeMemoryFor,
    trackConcertoChild,
    makeSemanticRoute,
    CONCERTO_CHILDREN,
    cancelIssue,
    workDir,
    buildIssuePrompt,
    rulesForRole,
    resolveIssueDir,
    listRepos,
    ensureConcerto,
    sessionConcertoDir,
    loadSessionGithub,
    loadSessionToken,
    saveSessionGithub,
    runScan,
    runGithubSync,
    ensureWatcher,
    summarizeScan,
    formatGithubResults,
    // 可注入：demo 环境没有全局授权清单，传 () => true 跳过校验；
    // 默认用真实清单（#140：副本是授权根的子目录，须按「根或其子目录」判定，否则 code_constraints 在副本上自检被拒）。
    isAuthorizedWorkspace: isWsAuthorized = isAuthorizedWorkspaceOrChild,
    // 调度适配器（#64）：不传拿不到就如实报 UNAVAILABLE，模块顶层不 import，避免循环依赖。
    getScheduler,
    config = {},
    // 可注入：测试里把 git 换成假的（regress 要读 merge commit）。默认就是模块里那个 runner。
    runCommand: runCommandImpl = defaultRunCommand,
  } = env;
  const runCommand = runCommandImpl;

  // 注入件包：各模块 builder 只按需解构，工具语义与原 tools.js 完全一致。
  const deps = {
    ctx, executorFor, makeMemoryFor, trackConcertoChild, makeSemanticRoute, CONCERTO_CHILDREN,
    cancelIssue, workDir, buildIssuePrompt, rulesForRole, resolveIssueDir, listRepos,
    ensureConcerto, sessionConcertoDir, loadSessionGithub, loadSessionToken, saveSessionGithub,
    runScan, runGithubSync, ensureWatcher, summarizeScan, formatGithubResults,
    isWsAuthorized, getScheduler, config, runCommand,
  };

  // 工具实例先建出来：注册表要拿它们的 execute 当实现，tools 数组也要注册同一批实例。
  const briefTool = buildBriefTool(deps);
  const checkTool = buildCheckTool(deps);
  const stateTool = buildStateTool(deps);
  const concertoTool = buildConcertoTool(deps);
  const mergeTool = buildMergeTool(deps);
  // ctx 只给能力实测用（op=capabilities 要对着宿主服务求交）；无宿主入口（hub/MCP）传来 undefined，
  // probe 侧据此判 sandbox 缺失 —— 那是事实，不是降级。
  const opRegistry = buildOpRegistry({ concertoTool, mergeTool, cancelIssue, runCommand, ctx, executorFor });
  const opTool = buildOpTool({ opRegistry, workDir });

  const tools = [
    briefTool, checkTool, stateTool,
    buildKbTool(deps), buildMapTool(deps), buildReviewTool(deps), concertoTool, mergeTool,
    buildMemoryTool(deps), buildRoleHeartbeatTool(deps), buildConstraintsTool(deps), opTool,
    buildLetterTool(deps),
  ];

  // #493：会话身份随调用链透传 —— 任何工具的台账写入（progress / set / dependsWake…）都过同一持租者闸。
  for (const tool of tools) {
    const run = tool.execute;
    if (typeof run !== 'function') continue;
    tool.execute = (args, exec) => withLedgerAgent(exec?.agent, () => run(args, exec));
  }

  return {
    tools,
    concertoTool,
    mergeTool,
    opRegistry,
    buildBriefTool: () => briefTool,
    buildCheckTool: () => checkTool,
    buildStateTool: () => stateTool,
    buildMergeTool: () => mergeTool,
    buildKbTool: () => buildKbTool(deps),
    buildMapTool: () => buildMapTool(deps),
    buildReviewTool: () => buildReviewTool(deps),
    buildConcertoTool: () => concertoTool,
    buildMemoryTool: () => buildMemoryTool(deps),
    buildRoleHeartbeatTool: () => buildRoleHeartbeatTool(deps),
    buildConstraintsTool: () => buildConstraintsTool(deps),
    buildOpTool: () => opTool,
    buildLetterTool: () => buildLetterTool(deps),
  };
}

if (process.argv[1]?.endsWith('tools.js')) {
  await demoPart1(createTools);
}
