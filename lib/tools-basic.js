// lib/tools-basic.js — code_brief / code_check / code_state 三个工具的构建（自 tools.js 纯搬家拆出）。
// builder 接收 createTools 解析过默认值后的 deps（workDir / runCommand 等注入件），工具语义与原文件完全一致。
import { basename } from 'node:path';
import { reportOutput, textResult } from './toolkit.js';
import { buildPacket } from './packet.js';
import { runChecks, tail } from './runner.js';
import { loadIssues, STATUSES } from './concerto-store.js';
import { readHeartbeatState } from './concerto-heartbeat.js';
import { outcomeOf } from './concerto-outcome.js';
import { computeMetrics } from './concerto-metrics.js';
import { readAllEvents } from './concerto-memory-events.js';

export function buildBriefTool({ workDir }) {
  return {
    name: 'code_brief',
    description:
      '组装实现 Agent 的任务上下文包并原样返回：目标、相关文件内容摘录、契约、约束、验收标准。'
      + '把返回的 packet 完整交给实现 Agent，它就能开工不必自己再猜要读哪些文件。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        work: { type: 'string', description: '仓库名或目录；省略时用会话工作区' },
        objective: { type: 'string', description: '这一步要达成什么' },
        source_paths: { type: 'array', items: { type: 'string' }, description: '需要参考/修改的路径（会摘录内容）' },
        contracts: { type: 'array', items: { type: 'string' }, description: '契约/接口边界说明' },
        constraints: { type: 'array', items: { type: 'string' }, description: '约束（不许做什么）' },
        acceptance: { type: 'array', items: { type: 'string' }, description: '验收标准（人工判据）' },
        notes: { type: 'array', items: { type: 'string' }, description: '其它说明' },
      },
      required: [],
    },
    output: reportOutput((_args, value) => textResult(value.packet)),
    execute: (args, exec) => (async () => {
      const dir = workDir(args.work, exec);
      const packet = await buildPacket({
        dir,
        objective: args.objective,
        sourcePaths: args.source_paths,
        contracts: args.contracts,
        constraints: args.constraints,
        acceptance: args.acceptance,
        notes: args.notes,
      });
      return { packet };
    })(),
  };
}

export function buildCheckTool({ workDir }) {
  return {
    name: 'code_check',
    description:
      '自动机器门：按给定命令逐条跑（fmt/lint/typecheck/build/test…），返回每条的 exit code 与输出尾部。'
      + '全部成功才算 PASS。技术总监被禁了 shell，这是唯一跑命令的窄通道——命令由你按仓库实际情况给出，'
      + '只读回执、不改文件。VERIFY 阶段先跑它，通过后才派 reviewer。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        work: { type: 'string', description: '仓库名或目录；省略时用会话工作区' },
        commands: { type: 'array', items: { type: 'string' }, description: '验收命令列表，例如 ["npm run lint","npm test"]' },
        timeout_ms: { type: 'number', description: '每条命令超时（毫秒），默认 600000' },
      },
      required: ['commands'],
    },
    output: reportOutput((_args, value) => textResult(value.report)),
    execute: (args, exec) => (async () => {
      const commands = Array.isArray(args.commands) ? args.commands.map((c) => String(c ?? '').trim()).filter(Boolean) : [];
      if (!commands.length) return { report: 'commands 为空：至少给一条验收命令。' };
      const dir = workDir(args.work, exec);
      // 门自己出错（路径不存在、spawn 抛、模块内 bug）不能变成一句光秃秃的异常：
      // 抛出去等于「门没跑」，模型会当成「还没验」继续往下走。改成 FAIL 回执 + 原因，
      // 与「命令失败」区分开（ERROR 而不是 exit N），谁看都知道是门坏了不是代码坏了。
      let passed = false;
      let results = [];
      try {
        ({ passed, results } = await runChecks(commands, { cwd: dir, timeoutMs: Number(args.timeout_ms) || 600000 }));
      } catch (error) {
        return {
          report: [
            '## 机器门：ERROR ❌（门自己没跑起来，不是代码失败）', '',
            `仓库：${dir}`, '',
            `原因：${error instanceof Error ? error.message : String(error)}`, '',
            '命令未执行或未跑完 —— 不要当成 PASS 放行，先修门或换命令重跑。',
          ].join('\n'),
        };
      }
      const lines = [`## 机器门：${passed ? 'PASS ✅' : 'FAIL ❌'}`, '', `仓库：${dir}`, ''];
      for (const r of results) {
        const status = r.timedOut ? 'TIMEOUT' : (r.code === 0 ? 'ok' : `exit ${r.code}`);
        lines.push(`### \`${r.command}\` → ${status}`, '');
        const out = tail(`${r.stdout ?? ''}${r.stderr ? `\n${r.stderr}` : ''}`, 3000).trim();
        if (out) lines.push('```', out, '```', '');
      }
      return { report: lines.join('\n') };
    })(),
  };
}

export function buildStateTool({ workDir }) {
  return {
    name: 'code_state',
    description: '账本视图：列出该仓库的 issue 按状态分组（REVIEW/RUNNING/READY/FAILED/DONE 优先，其余状态照实列），用来判断下一步该派谁、该合谁。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { work: { type: 'string', description: '仓库名或目录；省略时用会话工作区' } },
      required: [],
    },
    output: reportOutput((_args, value) => textResult(value.report)),
    execute: (args, exec) => (async () => {
      const dir = workDir(args.work, exec);
      const data = await loadIssues(dir);
      const issues = data.issues;
      const list = Array.isArray(issues) ? issues : [];
      // S7 心跳报告的最小消费方：面板/信使之外，主 Agent 读台账时也能看到最近一条心跳。
      const hbTail = (() => {
        try {
          const last = readHeartbeatState(dir).heartbeats.at(-1);
          if (!last) return '无心跳记录';
          const first = String(last.text ?? '').split('\n')[0].replace(/^\[心跳[^\]]*\]\s*/, '');
          return `[心跳 ${last.at}] ${first}`;
        } catch { return '无心跳记录'; }
      })();
      if (!list.length) return { report: `仓库 ${dir} 尚无 issue。\n${hbTail}` };
      const byStatus = {};
      for (const t of list) (byStatus[String(t.status ?? 'READY').toUpperCase()] ??= []).push(t);
      const lines = [`## Issue 台账 · ${basename(dir)}`, '', `共 ${list.length} 单${data.queue === true ? '｜仓库串行（queue:true）' : ''}`, ''];
      // 显示顺序：待合并区优先，其余按 STATUSES 全量（APPROVING 手写进去也看得见），
      // 再兜住账本里任何不认识的 status —— 否则一单会从台账视图里凭空消失。
      const order = [...new Set(['REVIEW', 'RUNNING', 'READY', 'FAILED', 'DONE', ...STATUSES, ...Object.keys(byStatus)])];
      for (const status of order) {
        const group = byStatus[status];
        if (!group?.length) continue;
        lines.push(`### ${status}（${group.length}）`);
        for (const t of group.sort((a, b) => (parseInt(a.id, 10) || 0) - (parseInt(b.id, 10) || 0))) {
          const wt = t.worktree ? `｜副本 ${t.worktree}` : '';
          const ch = t.childId ? `｜会话 ${t.childId}` : '';
          const tg = Array.isArray(t.tags) && t.tags.length ? `｜${t.tags.join(',')}` : '';
          // 进度只带尾部一条：面板要的是「干到哪了」，不是整条流水。
          const last = Array.isArray(t.progress) && t.progress.length ? t.progress[t.progress.length - 1] : null;
          const pg = last?.text ? `｜进度 ${last.text}` : '';
          // 报告里引用了仓库里查不到的 commit → 报告本身不可信，直接在台账视图里挂出来。
          const ghosts = [...(Array.isArray(t.reportUnverified) ? t.reportUnverified : []), ...(Array.isArray(t.reviewUnverified) ? t.reviewUnverified : [])];
          const ghost = ghosts.length ? `｜⚠ 报告引用了不存在的提交 ${ghosts.join(',')}` : '';
          // #194：审校结论要能看出「审的是哪棵树」—— headSha 前 7 位 + 干净/脏。
          // #201：三态，同 code_merge status：只有 dirty===false 才敢说「干净」。
          const rv = t.review ?? {};
          const rvSha = String(rv.headSha ?? rv.sha ?? '').trim().slice(0, 7);
          const rvTree = rv.dirty === false ? ' 干净' : rv.dirty === true ? ' 脏树' : ' 干净未证';
          const rvNote = rv.verdict
            ? `｜审校 ${rv.verdict}${rvSha ? `@${rvSha}${rvTree}` : ''}`
            : '';
          // #369：测试闸的处置也得看得见 ——「本地跑过」还是「让位给 CI」不能只活在回执里。
          // 读合并闸自己落的证据（`gate.test` / `gate.trace`），不重算、也不靠 gateHits（让位不算命中）。
          const gt = t.gate?.test ?? null;
          const gtDelegated = gt?.code === 'TEST_DELEGATED_TO_CI'
            || (Array.isArray(t.gate?.trace) && t.gate.trace.some((x) => x?.result === 'TEST_DELEGATED_TO_CI'));
          const gtNote = gtDelegated
            ? '｜测试闸 交CI'
            : gt?.ranOn === 'merge-tree' ? '｜测试闸 本地' : '';
          // #256：终态还要看出「为什么结束」。关单理由缺失时用读模型推断的 kind 并标 (推断)，
          // 一眼分清「合进主干的 DONE」和「判了不做的 DONE」。GAP 只报机械上说不通的组合。
          // 这里不跑 git 探 mergeCommit 可达性（245 单 × 子进程太贵），ORPHAN_MERGE 留给对账脚本。
          const out = outcomeOf(t);
          const reasonNote = out.kind === 'open'
            ? ''
            : `｜关单 ${out.closedReason || `${out.kind}(推断)`}`;
          const gapNote = out.gaps.length ? `｜⚠ GAP ${out.gaps.join(',')}` : '';
          lines.push(`- #${t.id} ${t.title ?? ''}${tg}${ch}${wt}${rvNote}${gtNote}${reasonNote}${pg}${ghost}${gapNote}`);
        }
        lines.push('');
      }
      lines.push(hbTail);
      // #326 结果指标：从台账 + 事件重算，缺字段显式 unknown，不读报告自报。
      const m = computeMetrics({ issues: list, events: readAllEvents(dir) });
      const fmt = (x) => (x.unknown ? 'unknown' : String(x.value));
      lines.push(`## 结果指标｜规则净增 ${fmt(m.rulesNetAdded)}｜注入字符 ${fmt(m.injectedChars)}｜闸命中 ${fmt(m.gateHits)}｜闸误杀 ${fmt(m.gateFalseKills)}｜缺陷逃逸 ${fmt(m.defectEscapes)}｜返工轮次 ${fmt(m.reworkRounds)}`);
      return { report: lines.join('\n') };
    })(),
  };
}
