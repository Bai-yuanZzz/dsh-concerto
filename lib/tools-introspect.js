// lib/tools-introspect.js — code_kb / code_map / code_review / code_constraints / code_role_heartbeat
// 五个内省型工具的构建（自 tools.js 纯搬家拆出）。
import { basename } from 'node:path';
import { existsSync } from 'node:fs';
import { reportOutput, textResult } from './toolkit.js';
import { renderMap } from './map.js';
import { renderReview } from './review.js';
import * as kb from './kb.js';
import { BUILTIN, loadConstraints, checkDiff, formatReport } from './concerto-constraints.js';
import { heartbeat, roleDir } from './concerto-roles.js';
import { sessionIdOf } from './concerto-workspace.js';
import { readSessionWatermark, watermarkLine } from './concerto-watermark.js';

export function buildKbTool({ workDir }) {
  return {
    name: 'code_kb',
    description:
      '代码范例库：把「写对了的代码」沉淀成可检索范例，写代码前按语义（ollama 向量，失败退词法）'
      + '挑出最贴近的几条注入上下文。action：status 看库统计 / add 新增一条 / fill 补齐缺失向量 / '
      + 'search 检索（给定 query）。范例存 <repo>/.Concerto/kb/index.json。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        work: { type: 'string', description: '仓库名或目录；省略时用会话工作区' },
        action: { type: 'string', enum: ['status', 'add', 'fill', 'search'], description: '要执行的操作' },
        text: { type: 'string', description: 'add：范例代码正文' },
        tags: { type: 'array', items: { type: 'string' }, description: 'add：用途标签，如 ["retry","idempotent"]' },
        source: { type: 'string', description: 'add：来源（文件路径或说明）' },
        query: { type: 'string', description: 'search：用一段目标代码/意图去检索相似范例' },
        limit: { type: 'number', description: 'search：返回几条，默认 3' },
      },
      required: ['action'],
    },
    output: reportOutput((_args, value) => textResult(value.report)),
    execute: (args, exec) => (async () => {
      const dir = workDir(args.work, exec);
      const action = String(args.action ?? 'status');
      if (action === 'add') {
        const entry = await kb.add(dir, { text: args.text, tags: args.tags ?? [], source: args.source ?? '' });
        return { report: `已入库：${entry.id}${entry.vec ? '（已向量化）' : '（未向量化，检索走词法）'}。\n库：${kb.kbDir(dir)}` };
      }
      if (action === 'fill') {
        const r = await kb.fill(dir);
        return { report: `补齐向量：成功 ${r.embedded}，失败 ${r.failed}，共 ${r.total} 条。` };
      }
      if (action === 'search') {
        const query = String(args.query ?? '').trim();
        if (!query) return { report: 'search 需要给 query。' };
        const { mode, hits } = await kb.search(dir, query, { limit: Number(args.limit) || 3 });
        if (!hits.length) return { report: `未命中范例（mode=${mode}）。库：${kb.kbDir(dir)}` };
        const lines = [`## 代码范例（mode=${mode}）`, ''];
        for (const { entry, score } of hits) {
          lines.push(`### ${entry.id} · score=${score.toFixed(3)}${entry.tags?.length ? ` · ${entry.tags.join(',')}` : ''}`);
          if (entry.source) lines.push(`来源：${entry.source}`);
          lines.push('```', entry.text, '```', '');
        }
        return { report: lines.join('\n') };
      }
      const s = await kb.status(dir);
      const lines = [`## 代码范例库 · ${s.dir}`, '', `共 ${s.total} 条，已向量化 ${s.withVec} 条。`];
      if (s.tags.length) lines.push(`标签：${s.tags.join('、')}`);
      return { report: lines.join('\n') };
    })(),
  };
}

export function buildMapTool({ workDir }) {
  return {
    name: 'code_map',
    description:
      '依赖图：扫描工作区内各包清单（package.json / go.mod / Cargo.toml / pyproject.toml / '
      + 'requirements.txt / pom.xml），建内部依赖有向图、列外部依赖、找循环依赖。改一处前先看会牵动谁，'
      + '或在切分/合并包前检查有没有环。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        work: { type: 'string', description: '仓库根目录（会递归找各子包）；省略时用会话工作区' },
        max_depth: { type: 'number', description: '递归搜索深度上限，默认 5' },
      },
      required: [],
    },
    output: reportOutput((_args, value) => textResult(value.report)),
    execute: (args, exec) => (async () => {
      const dir = workDir(args.work, exec);
      const { report } = await renderMap(dir, { maxDepth: Number(args.max_depth) || 5 });
      return { report };
    })(),
  };
}

export function buildReviewTool({ workDir }) {
  return {
    name: 'code_review',
    description:
      '静态审校：把 reviewer 十二项检查里「能机器判」的项自动扫一遍——待办标记、调试输出残留、'
      + 'debugger、显式 any、空 catch、超长文件/函数、硬编码密钥正则。另含 probeScan（WARN）：'
      + 'test/*.test.mjs 与 lib/** 里「计数型断言无正控」的可疑清单（同文件有 assertProbe( 豁免）。派 reviewer 子 Agent 前先跑它，'
      + '廉价问题就地暴露，让人工审校专注语义级判断。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        work: { type: 'string', description: '仓库名或目录；省略时用会话工作区' },
      },
      required: [],
    },
    output: reportOutput((_args, value) => textResult(value.report)),
    execute: (args, exec) => (async () => {
      const dir = workDir(args.work, exec);
      const { report } = await renderReview(dir);
      return { report };
    })(),
  };
}

export function buildConstraintsTool({ workDir, isWsAuthorized }) {
  return {
    name: 'code_constraints',
    description:
      '审计判据引擎：把「什么算踩线」做成可跑、可测、不依赖模型的判据层（合并闸已接线，合并前自动跑一遍）。'
      // 条数在运行时从 BUILTIN 取（#407）：工具描述是给人/模型看的当前状态，手抄一个数字只会过期。
      + `action=list 列三层合并后的判据（内置 ${BUILTIN.length} 条 + docs/constraints.md + rules.json 派生）；`
      + 'action=check 跑 diff 判定，返回 `VERDICT: PASS|FAIL|WARN|UNKNOWN` 报告与 verdict。'
      + 'UNKNOWN 表示「判不了」（git 跑不动 / 找不到基线分支），不是通过——合并闸会按 CONSTRAINT_UNVERIFIED 拒。'
      + 'git / 文件失败不抛，转成 UNKNOWN + reason。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'check'], description: 'list（默认）=列判据；check=跑 diff 判定' },
        work: { type: 'string', description: '仓库名或目录；省略时用会话工作区' },
        dir: { type: 'string', description: 'check：直接指定仓库目录（优先于 work）' },
        scope: {
          description: 'check：该 issue 声明的写域，数组或逗号串；空=跳过 outside-write-scope',
          oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }],
        },
        declaredDeletes: {
          description: 'check：任务书已声明的删除路径，数组或逗号串',
          oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }],
        },
        base: { type: 'string', description: 'check：基线，默认取 main/master 与 HEAD 的 merge-base；都找不到则 UNKNOWN' },
        head: { type: 'string', description: 'check：对比目标，默认 WORKTREE（工作区）' },
      },
      required: [],
    },
    output: reportOutput((_args, value) => textResult(value.report)),
    execute: (args, exec) => (async () => {
      const action = String(args.action ?? 'list').trim() || 'list';
      const dir = String(args.dir ?? '').trim() || workDir(args.work, exec);
      if (!existsSync(dir)) return { ok: false, report: `目录不存在：${dir}` };
      if (!isWsAuthorized(dir)) {
        return { ok: false, report: `${dir} 不在授权工作区清单（~/.dsh/coordinate/workspaces.json）里，也不是其中任一根的子目录，拒绝读取。请先在面板或 concerto authorize 授权该目录。` };
      }
      if (action === 'check') {
        const result = checkDiff(dir, {
          scope: args.scope,
          declaredDeletes: args.declaredDeletes,
          base: args.base,
          head: args.head,
        });
        // #217：回执里带上判据用的是哪份归因表（report 里也有一行 `表源: …`，
        // 这里给结构化字段，免得调用方去正则报告）。
        return {
          report: formatReport(result),
          verdict: result.verdict,
          ...(result.tableSource ? { tableSource: result.tableSource } : {}),
        };
      }
      const { items, warnings } = loadConstraints(dir);
      const lines = [`## 审计判据 · ${basename(dir)}`, '', `共 ${items.length} 条`, ''];
      lines.push('| id | level | 来源 | 判据 |');
      lines.push('|---|---|---|---|');
      for (const it of items) {
        const when = String(it.when ?? '').replace(/\|/g, '\\|').slice(0, 60);
        lines.push(`| \`${it.id}\` | ${it.level} | ${it.source ?? ''} | ${when} |`);
      }
      for (const w of warnings) lines.push('', `> ! ${w}`);
      return { report: lines.join('\n') };
    })(),
  };
}

export function buildRoleHeartbeatTool({ workDir, watermark, config = {} }) {
  const watermarkConfig = watermark ?? config?.watermark ?? {};
  return {
    name: 'code_role_heartbeat',
    description:
      '写一次主管（director）锚点：更新 .Concerto/memory/roles/<role>/state.md，'
      + '缺省值从 issue 台账现算（delta=自上次心跳后变更单数、state=各状态计数、'
      + 'risk=REVIEW 超 24h / FAILED / 审校 FAIL 的单号、next=待合并区最老一单）。'
      + '传 decision 时另追加一行到 decisions.md（超 500 行轮转到 .1）。'
      + '换会话后 systemPrompt 会注入这份锚点 + 台账摘要，主管不必靠对话流水接续。'
      + '回执会报当前会话水位（按 tokensPerMB 把字节数估成 token 量级，只提示不阻断；'
      + '换模型/宿主/压缩比都要重标 tokensPerMB）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        work: { type: 'string', description: '仓库名或目录；省略时用会话工作区' },
        role: { type: 'string', description: '角色层，默认 director' },
        delta: { type: 'string', description: '上次心跳后的变化摘要；省略=自上次心跳以来新增/变更的 issue 数' },
        state: { type: 'string', description: '当前阶段/未决说明；省略=各状态计数' },
        risk: { type: 'string', description: '风险；省略=REVIEW 超 24h / FAILED / 审校 FAIL 的单号' },
        next: { type: 'string', description: '下一步；省略=待合并区最老一单 #id 标题' },
        decision: { type: 'string', description: '可选：追加一条拆单/取舍判据到 decisions.md' },
      },
      required: [],
    },
    output: reportOutput((_args, value) => textResult(value.report)),
    execute: (args, exec) => (async () => {
      const dir = workDir(args.work, exec);
      const role = String(args.role ?? '').trim() || 'director';
      const sid = sessionIdOf(exec?.agent);
      const wm = readSessionWatermark({ sid, ...watermarkConfig });
      const result = await heartbeat(dir, {
        role,
        delta: args.delta,
        state: args.state,
        risk: args.risk,
        next: args.next,
        decision: args.decision,
        sid,
        watermark: wm,
      });
      const lines = [result.block, '', `已写：${roleDir(dir, role)}/state.md`];
      if (result.wroteDecision) lines.push(`已追加决策：${result.wroteDecision}`);
      const wmLine = watermarkLine(wm);
      if (wmLine) lines.push(wmLine);
      else if (wm.state === 'ambiguous') lines.push(`水位读不到（未标定：AMBIGUOUS，候选 ${wm.candidates?.length ?? 0} 处）`);
      else lines.push(`水位：读不到（未标定：${wm.reason ?? wm.state}；searchedRoot：${wm.searchedRoot ?? ''}）`);
      return { report: lines.join('\n') };
    })(),
  };
}
