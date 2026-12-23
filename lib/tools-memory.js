// lib/tools-memory.js — code_memory 工具的构建（自 tools.js 纯搬家拆出）。
import { basename } from 'node:path';
import { reportOutput } from './toolkit.js';
import { textResult } from './toolkit.js';
import { memoryIndexExecute, MEMORY_TIERS } from './concerto-memory-index.js';
import { queryEvents, readRecentEvents } from './concerto-memory-events.js';
import { queryMemoryBlocks, queryMemoryBlocksMulti, markSessionRecalled, readEventBySeq } from './memory-blocks-read.js';
import { MODES, normalizeMode } from './memory-blocks.js';
import { projectHostSessionLog, sessionProjectionNeeded } from './memory-blocks-store.js';
import { findDshSessionLog, isSafeSessionId } from './session-classify.js';
import {
  listKnowledge, auditKnowledge, promotionCandidates, hardeningCandidates, recurrenceOf, PROMOTE_MIN, PROMOTION_LIMIT, blockedCandidates,
  retrieveKnowledge, verifyKnowledge, recordKnowledgeFeedback, addNegativeKnowledge, externalSearch, createExternalFetcher,
  readKnowledge, buildPublicEntry, writePublicEntry, reconcilePublicKB, defaultRepoName,
} from './concerto-knowledge.js';
import { publicEntryViewToV2 } from './concerto-public-kb.js';
import { isKnowledgeV2Active } from './concerto-knowledge-v2-state.js';

/** #318 懒迁移：按当前/显式 sid 定位宿主日志；缺该 logPath / 索引空 / 过期则补投影一次。失败只记 warning。返回定位到的 logPath。 */
function ensureSessionProjection(dir, sid, warnings) {
  const id = String(sid ?? '').trim();
  if (!id) return '';
  if (!isSafeSessionId(id)) {
    warnings.push(`会话 sid 非法（仅允许单一路径段，拒绝分隔符/.. /绝对路径）：${id}`);
    return '';
  }
  let logPath = '';
  try { logPath = findDshSessionLog(id); } catch { logPath = ''; }
  if (!logPath) return '';
  try {
    if (!sessionProjectionNeeded(dir, logPath)) return logPath;
    projectHostSessionLog(dir, id);
    return logPath;
  } catch (err) {
    warnings.push(`宿主日志自动投影失败（${err?.message ?? err}），已降级`);
    return '';
  }
}

export function buildMemoryTool({ workDir, isWsAuthorized }) {
  return {
    name: 'code_memory',
    description:
      'Concerto 记忆索引：把 .Concerto 下的记忆文件按层列成清单（workspace 跨会话 / session 本会话 / '
      + 'agent 子 Agent / region 区域（已休眠，无生产者）/ legacy 旧 .Concerto），每条给路径、摘要、行数、更新时间。'
      + '只读，不读正文 —— 想看正文再用 read 打开那条路径。'
      + 'scope.kinds 只列某几层；role 按角色过滤（子 Agent 只该看到自己有权限的那几层）。'
      + 'action=recent 读事件热层尾部（默认 3 条，最新在前）；action=query 有块索引（archive/index.jsonl）时走块召回（recall：layer/surface/hops/expand），'
      + 'mode 显式选择检索模式：lexical（默认，关键词，行为不变）/ semantic（向量语义召回，仍受结构过滤与预算约束，embedding 不可用时降级 lexical 并给出 modeRequested/modeUsed/degraded）/ hybrid（词法+语义融合）；'
      + '没有索引或给了 repos（块行无 repo 列）时显式回落 L0 线性扫热冷两层；'
      + 'action=query 带 seq 时按索引登记的 logPath 回取宿主原文（默认小段/元数据仅指针；full/meta/offset 显式取）；'
      + 'action=knowledge 列知识条目（memory/knowledge.json），可按 tags/roles/repos/status 过滤、limit 截断；'
      + '带 q 或 retrieve=true 时走统一检索（负结果缓存→仓库公开知识库→仓库 canonical→本地私有 verified→记忆块/历史事件），按顺序给命中与 degraded/同义词建议。'
      + 'knowledgeOp 进入闭环写侧：verify（唯一验证执行器真实跑命令/测试并落 VerifyRecord）、feedback（命中/失败反馈）、'
      + 'negative（负结果缓存 TTL）、publish（写 docs/knowledge/<id>.md，经现有 worktree/审校/合并链进入主干）、'
      + 'reconcile（公开库对账 + id+hash 投影）、external（外部搜索权限适配器，未 approved 不联网）。'
      + 'recent/query 也收 repos（#33）：按仓库收窄事件，repos 为空的旧事件按「通用」保留；不传 repos = 不过滤。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        work: { type: 'string', description: '工作区根目录；省略时用会话工作区' },
        kinds: { type: 'array', items: { type: 'string', enum: MEMORY_TIERS }, description: '只列这几层（默认全部）' },
        role: { type: 'string', description: '按角色过滤（省略则不过滤，全部可见）' },
        action: { type: 'string', enum: ['recent', 'query', 'knowledge'], description: 'recent=事件尾部；query=按条件查事件（穿透热冷）；knowledge=列知识条目。省略=列记忆文件清单' },
        q: { type: 'string', description: 'query：块召回关键词/自由文本（text 仍兼容，q 优先）；knowledge：触发统一检索的关键词/问题描述' },
        mode: { type: 'string', enum: MODES, description: 'query/knowledge：检索模式，默认 lexical（关键词，行为不变）；semantic（向量语义召回，仍受结构过滤/层/预算约束，embedding 不可用时显式降级 lexical）；hybrid（词法+语义融合）；未知值显式报 INVALID_MODE' },
        layer: { oneOf: [{ type: 'number' }, { type: 'string' }], description: 'query：召回层，默认 L1；显式 layer:2 / "L2" 或 expand 才返回 L2' },
        level: { type: 'string', description: 'knowledge 统一检索：层级过滤（workspace/session 需显式同层查询；repo/factory 不限）' },
        hops: { type: 'number', description: 'query：关系扩展跳数，上限 1（0 关闭）' },
        expand: { oneOf: [{ type: 'boolean' }, { type: 'string' }], description: 'query：显式 L2 展开；带字符串时按目标筛选' },
        full: { type: 'boolean', description: 'query：命中行按全文长度计预算（仍是索引行，不含正文）；带 seq 时取整条原文（仍受 MAX_RECALL_BYTES 总预算）' },
        surface: { type: 'string', description: 'query：取哪一面（默认 current）' },
        sid: { type: 'string', description: 'query：按会话 sid 过滤' },
        seq: { type: 'number', description: 'query：按 seq 回取宿主原文（命中行给出的 seq 指针；只走索引登记的 logPath）' },
        logPath: { type: 'string', description: 'query + seq：显式收窄到一份已在档案索引登记的绝对 logPath；未登记路径被拒' },
        meta: { type: 'boolean', description: 'query + seq：显式回取 request/header、system/message 等元数据（默认只给指针）' },
        offset: { type: 'number', description: 'query + seq：分段起始字节偏移（默认 0），配合 TRUNCATED 的 nextOffset 续取' },
        since: { type: 'string', description: 'query：起始时间（ISO，含）' },
        until: { type: 'string', description: 'query：截止时间（ISO，含）' },
        issue: { type: 'string', description: 'query：issue 号精确匹配' },
        text: { type: 'string', description: 'query：text/summary 子串（大小写不敏感）' },
        tags: { type: 'array', items: { type: 'string' }, description: 'knowledge：按 tag 过滤（有交集即可）' },
        roles: { type: 'array', items: { type: 'string' }, description: 'knowledge：按来源角色过滤（有交集即可）' },
        repos: { type: 'array', items: { type: 'string' }, description: '按 repo 过滤（knowledge/recent/query 通用，有交集即可；事件 repos 为空 = 通用，仍命中）。query 给 repos 时显式回落旧线性扫' },
        blame: { type: 'string', description: 'knowledge：按归因过滤，`lead/dispatch` 或只写 `lead`' },
        status: { type: 'string', description: 'knowledge：active/stale；省略=全部' },
        limit: { type: 'number', description: 'recent 默认 3；query 块召回默认 20（≤32KB 封顶），旧线性扫默认 50；knowledge 不限' },
        retrieve: { type: 'boolean', description: 'knowledge：显式走统一检索（等价于给 q）' },
        includeDraft: { type: 'boolean', description: 'knowledge 统一检索：显式包含本地 draft 条目（默认只召回 verified）' },
        knowledgeOp: {
          type: 'string',
          enum: ['list', 'retrieve', 'verify', 'feedback', 'negative', 'publish', 'reconcile', 'external'],
          description: 'knowledge：list（默认列表）/ retrieve（统一检索）/ verify（验证并回写）/ feedback（命中或失败反馈）/ negative（负结果缓存）/ publish（写公开知识条目）/ reconcile（公开库对账）/ external（外部搜索权限适配器）',
        },
        id: { type: 'string', description: 'knowledge：条目 id（verify/feedback/publish 必填）' },
        command: { type: 'string', description: 'verify：要真实执行的命令' },
        testId: { type: 'string', description: 'verify：node --test 的测试文件（必须落在 cwd 内）' },
        timeoutMs: { type: 'number', description: 'verify：超时毫秒（默认 60000）' },
        cwd: { type: 'string', description: 'verify：执行命令的工作目录（必须落在当前工作区内，默认 work）' },
        outcome: { type: 'string', enum: ['hit', 'fail'], description: 'feedback：hit=命中加分，fail=误导/失败计数' },
        evidence: { type: 'string', description: 'negative：负结果证据' },
        ttlMs: { type: 'number', description: 'negative：TTL 毫秒（默认 7 天）' },
        confirm: { type: 'boolean', description: 'publish：跨项目发布需要显式确认' },
        crossProject: { type: 'boolean', description: 'retrieve：允许跨仓库读 shareable 条目；publish：声明跨项目发布' },
        fingerprint: { oneOf: [{ type: 'string' }, { type: 'object' }], description: 'knowledge 统一检索：指纹精确匹配（字符串或对象）' },
        path: { type: 'string', description: 'knowledge 统一检索：路径提示；negative：作用域 folders' },
        folders: { type: 'array', items: { type: 'string' }, description: 'knowledge 统一检索：目录提示（与 path 一起做 scope.folders 匹配）' },
        env: { type: 'object', description: 'knowledge 统一检索：当前环境（os/runtime/sandbox/network/versions）' },
        targets: { type: 'array', items: { type: 'string' }, description: 'external：外部搜索目标 URL 列表' },
        approved: { type: 'boolean', description: 'external：用户已批准外部搜索（缺省 false，不调用 fetcher、不联网）' },
        online: { type: 'boolean', description: 'external：是否允许联网（默认 true）' },
        maxQueries: { type: 'number', description: 'external：最大结果条数' },
        repo: { type: 'string', description: 'publish：目标仓库名（默认取主工作树仓库名）' },
      },
      required: [],
    },
    output: reportOutput((_args, value) => textResult(value.report)),
    execute: (args, exec) => (async () => {
      const dir = workDir(args.work, exec);
      // 记忆索引会把别的会话/子 Agent 的记忆摘要吐出来 —— 只对授权清单里的工作区开放。
      if (!isWsAuthorized(dir)) {
        return { report: `## Concerto 记忆索引\n\n${dir} 不在授权工作区清单（~/.dsh/coordinate/workspaces.json）里，也不是其中任一根的子目录，拒绝读取。请先在面板或 concerto authorize 授权该目录。` };
      }
      const fmtEvent = (e) => `- ${String(e.ts ?? '').slice(0, 16).replace('T', ' ')}${e.issue ? ` #${e.issue}` : ''}${e.role ? ` [${e.role}]` : ''}｜${e.summary ?? e.text ?? ''}`;
      if (args.action === 'recent') {
        const events = readRecentEvents(dir, args.limit, { scope: 'workspace', repos: Array.isArray(args.repos) ? args.repos.filter(Boolean) : undefined });
        if (!events.length) return { report: `## 最近活动\n\n${dir} 还没有记忆事件。结算后会自动追加。` };
        return { report: ['## 最近活动（事实）', '', ...events.map(fmtEvent)].join('\n') };
      }
      if (args.action === 'query') {
        // #294：本会话已召回 → 下一轮 dynamicText 注入 R1 目录（只置布尔，不落盘）。
        markSessionRecalled(exec?.agent?.session?.header?.id ?? exec?.agent?.session?.header?.cwd);
        const repos = Array.isArray(args.repos) ? args.repos.filter(Boolean) : [];
        const needle = args.q ?? args.text;
        const warnings = [];
        let queryMode = 'lexical';
        if (args.mode !== undefined && args.mode !== null && args.mode !== '') {
          try {
            queryMode = normalizeMode(args.mode);
          } catch (err) {
            if (err?.code === 'INVALID_MODE') {
              return { report: `## 记忆查询\n\nINVALID_MODE：${err.message}` };
            }
            throw err;
          }
        }
        const explicitSid = String(args.sid ?? '').trim();
        if (args.sid !== undefined && args.sid !== null && args.sid !== '' && !isSafeSessionId(explicitSid)) {
          return { report: `## 记忆查询\n\nSID_INVALID：sid 必须是单一路径段（拒绝空串、/、\\、..、盘符等），收到 ${JSON.stringify(String(args.sid))}。` };
        }
        if (args.seq !== undefined && args.seq !== null && args.seq !== '') {
          let res;
          try {
            const scope = {};
            if (explicitSid) {
              // 显式 sid 才精确收窄：先懒迁该会话日志，再按 sid（及其已登记 logPath）回取。
              const pinned = ensureSessionProjection(dir, explicitSid, warnings);
              scope.sid = explicitSid;
              if (pinned) scope.logPath = pinned;
            } else {
              // 不把当前会话 sid/logPath 注入回取调用：范围交给 read 层按已登记索引全量判定，
              // 跨会话同 seq 由 read 层报 SEQ_AMBIGUOUS；当前会话日志仍可懒投影进索引，不改变范围。
              const curSid = String(exec?.agent?.session?.header?.id ?? '').trim();
              if (curSid) ensureSessionProjection(dir, curSid, warnings);
            }
            res = readEventBySeq(dir, {
              seq: args.seq, surface: args.surface, sid: explicitSid || undefined, logPath: args.logPath,
              full: args.full, meta: args.meta, offset: args.offset,
            }, scope);
          } catch (err) {
            res = {
              ok: false, code: 'ARCHIVE_UNREADABLE', message: `档案读不出（${err?.message ?? err}）`,
              layer: 'L0', surface: args.surface ?? 'current', degraded: 'L0 only',
            };
          }
          const lines = [];
          if (res.ok) {
            const head = `layer: ${res.layer}｜surface: ${res.surface}｜seq: ${res.seq}｜sid: ${res.sid || '未知'}${res.type ? `｜type: ${res.type}` : ''}`
              + `｜offset: ${res.offset}/${res.totalBytes}B`
              + `${res.truncated ? `｜truncated: ${res.truncated}｜nextOffset: ${res.nextOffset}` : ''}`
              + `${res.meta && res.withheld ? '｜meta: withheld' : ''}`;
            lines.push(`## 记忆原文回取（seq ${res.seq}）`, '', head, '');
            if (res.meta && res.withheld) lines.push(res.note ?? '元数据事件默认只给指针；显式 meta:true 才回取原文。');
            else lines.push(res.text ?? '');
            if (res.truncated) {
              lines.push('', `> TRUNCATED：nextOffset=${res.nextOffset}，remainingSeq=${(res.remainingSeq ?? [res.seq]).join(',')}；按 offset=${res.nextOffset} 续取（整条带 full:true）。`);
            }
          } else {
            lines.push(`## 记忆原文回取（seq ${args.seq}）`, '',
              `layer: ${res.layer ?? 'L0'}｜surface: ${res.surface ?? (args.surface ?? 'current')}${res.degraded ? `｜degraded: "${res.degraded}"` : ''}`,
              '', `${res.code}：${res.message}`);
          }
          if (warnings.length) lines.push('', ...warnings.map((w) => `> ⚠ ${w}`));
          return { report: lines.join('\n') };
        }
        // 非 seq 的块召回：当前/显式会话的日志懒投影进索引（不改写召回范围）。
        const blockSid = explicitSid || String(exec?.agent?.session?.header?.id ?? '').trim();
        ensureSessionProjection(dir, blockSid, warnings);
        // 块行不含正文也不带 repo 列（I1）：给了 repos 就退回旧线性扫，保住「按仓库收窄」语义，
        // 不把调用方限定过的结果集悄悄放大成全仓库。
        let blocks = null;
        if (!repos.length) {
          try {
            const blockArgs = {
              q: needle, issue: args.issue, sid: args.sid, since: args.since, until: args.until,
              layer: args.layer, hops: args.hops, expand: args.expand, full: args.full, surface: args.surface,
              limit: args.limit,
            };
            // 默认 lexical 走原同步路径（行为/报告格式与旧版完全一致）；semantic/hybrid 走异步多模式入口。
            blocks = queryMode === 'lexical'
              ? queryMemoryBlocks(dir, blockArgs)
              : await queryMemoryBlocksMulti(dir, { ...blockArgs, mode: queryMode });
          } catch (err) {
            if (err?.code === 'INVALID_MODE') return { report: `## 记忆查询\n\nINVALID_MODE：${err.message}` };
            warnings.push(`块索引不可用（${err?.code ?? err?.message}），已降级为 L0 线性扫`);
            blocks = null;
          }
        } else if (queryMode !== 'lexical') {
          warnings.push(`mode=${queryMode} 不适用（块行无 repo 列，已回落旧线性扫）`);
        }
        if (blocks) {
          const modeBit = blocks.modeRequested
            ? `｜mode requested=${blocks.modeRequested} used=${blocks.modeUsed}`
            : '';
          const head = `layer: ${blocks.layer}｜surface: ${blocks.surface}${blocks.degraded ? `｜degraded: "${blocks.degraded}"` : ''}${modeBit}`
            + `${blocks.truncated ? `｜truncated: ${blocks.truncated}` : ''}${Array.isArray(blocks.remainingSeq) && blocks.remainingSeq.length ? `｜remainingSeq: ${blocks.remainingSeq.join(',')}` : ''}`;
          const out = ['## 记忆查询（块索引）', '', head, ''];
          const ptrFmt = (p) => `seq ${p.seq} ${p.kind ?? ''}${Number(p.len) ? `(${p.len}B)` : ''}`;
          for (const h of blocks.hits) {
            const cols = h.columns ?? {};
            const line = fmtEvent({ ts: h.ts ?? cols.ts, issue: cols.issue, role: cols.role, summary: h.preview });
            const l2 = Array.isArray(h.l2) ? h.l2 : [];
            const drill = l2.length ? `｜工具调用 ${l2.length} 个：${l2.map(ptrFmt).join(', ')}` : '';
            const sidTag = cols.sid ? `｜sid ${cols.sid}` : '';
            out.push(`${line}｜seq ${h.seq}${sidTag}｜[${h.layer} ${h.kind}] ${h.path ?? `${h.block}:${h.line}`}${drill}`);
          }
          const hasPointers = Array.isArray(blocks.l2Pointers) && blocks.l2Pointers.length;
          if (blocks.hits.length && (hasPointers || blocks.hits.some((h) => Array.isArray(h.l2) && h.l2.length))) {
            out.push('', `> 下钻入口：code_memory query${needle ? ` q="${needle}"` : ''} layer:2（或 expand=<callId|turn.step|seq>）`);
          }
          if (hasPointers) out.push('', `L2 指针（一跳扩展）：${blocks.l2Pointers.map((p) => `${ptrFmt(p)} @${p.block}:${p.line}`).join('；')}`);
          if (Array.isArray(blocks.catalog) && blocks.catalog.length) out.push('', `catalog：${blocks.catalog.join(', ')}`);
          // 块行不含正文（I1）：旧 text 子串命中的是 L0 摘要事件（events.jsonl 的 text/summary），
          // 归档存在时也要扫一遍，否则这类既有查询会被索引路径静默吞掉。
          const legacy = needle !== undefined && needle !== null && needle !== ''
            ? queryEvents(dir, { since: args.since, until: args.until, issue: args.issue, text: needle, limit: args.limit, repos, sid: args.sid })
            : [];
          if (legacy.length) {
            out.push('', '## L0 摘要事件命中（旧 text 子串；块行不含正文）', '',
              'layer: L0｜surface: current｜degraded: "L0 only"（events.jsonl 的 text/summary 子串匹配）', '',
              ...legacy.map(fmtEvent));
          }
          if (!blocks.hits.length && !legacy.length && !blocks.truncated) out.push('没有命中（块索引可见）。');
          if (blocks.truncated) {
            out.push('', `> TRUNCATED：还有命中未返回，remainingSeq=${(blocks.remainingSeq ?? []).join(',') || '（已截断）'}；可按 seq 回取或用 since/until/sid 收窄查询。`);
          }
          const warns = [...new Set([...warnings, ...(blocks.warnings ?? []), ...(Array.isArray(legacy.warn) ? legacy.warn : [])])];
          if (warns.length) out.push('', ...warns.map((w) => `> ⚠ ${w}`));
          return { report: out.join('\n') };
        }
        const events = queryEvents(dir, {
          since: args.since, until: args.until, issue: args.issue, text: needle, limit: args.limit, repos, sid: args.sid,
        });
        if (queryMode !== 'lexical') warnings.push(`mode=${queryMode} 无可用块索引，已回落 L0 线性扫`);
        // 非法 since/until 已在 queryEvents 里被忽略，这里把提示显式回给 Agent，别静默当「没命中」。
        const allWarns = [...warnings, ...(Array.isArray(events.warn) ? events.warn : [])];
        const warns = allWarns.length ? ['', ...[...new Set(allWarns)].map((w) => `> ⚠ ${w}`)] : [];
        const why = repos.length ? '（块索引无 repo 列，repos 过滤回落旧线性扫）' : '（archive/index.jsonl 不存在，回落旧线性扫）';
        const l0 = `layer: L0｜surface: current｜degraded: "L0 only"${why}`;
        if (!events.length) return { report: ['## 记忆查询', '', l0, '', '没有命中（已扫热层 + 冷层 archive）。', ...warns].join('\n') };
        return { report: ['## 记忆查询（热层 + 冷层）', '', l0, '', ...events.map(fmtEvent), ...warns].join('\n') };
      }
      // 知识条目：主管结单前查「是不是已经有同类经验」，避免重复提炼。
      if (String(args.action ?? '').trim() === 'knowledge') {
        const needle = String(args.q ?? '').trim();
        const kOp = String(args.knowledgeOp ?? '').trim();
        const isRetrieve = kOp === 'retrieve' || (!kOp && (args.retrieve === true || needle));

        // ---- 闭环写侧（#325）：唯一验证执行器 / 反馈 / 负结果 / 公开库 / 外搜权限适配器 ----
        if (kOp === 'verify') {
          const id = String(args.id ?? '').trim();
          if (!id) return { report: `## 知识验证\n\nKNOWLEDGE_NOT_FOUND：必须给 id。` };
          const res = await verifyKnowledge(dir, {
            id, command: args.command, testId: args.testId, cwd: args.cwd ? String(args.cwd) : dir,
            timeoutMs: args.timeoutMs, query: needle || undefined,
          });
          if (!res.record) {
            return { report: `## 知识验证 · ${id}\n\n${res.code}：验证未执行，未写入 VerifyRecord。` };
          }
          const lines = [
            `## 知识验证 · ${id}`, '',
            `结果：${res.ok ? 'verified' : res.code === 'TARGET_CHANGED'
              ? '未写入（TARGET_CHANGED：条目内容在验证期间被改动，状态未改、未置 stale）'
              : `stale（${res.code}）`}｜exitCode: ${res.record.exitCode}｜record: ${res.record.id}`,
            `command: ${res.record.command}｜runner: ${res.record.runner}｜at: ${res.record.at}`,
            `outputHash: ${res.record.outputHash}`,
          ];
          if (Array.isArray(res.expired) && res.expired.length) {
            lines.push(`作废负结果（与本次查询/条目相关）：${res.expired.join(', ')}`);
          }
          return { report: lines.join('\n') };
        }
        if (kOp === 'feedback') {
          const id = String(args.id ?? '').trim();
          if (!id) return { report: `## 知识反馈\n\nKNOWLEDGE_NOT_FOUND：必须给 id。` };
          const outcome = args.outcome === 'fail' ? 'fail' : 'hit';
          const res = await recordKnowledgeFeedback(dir, id, { outcome });
          if (!res.ok) return { report: `## 知识反馈 · ${id}\n\n${res.code}：未找到条目。` };
          return {
            report: `## 知识反馈 · ${id}\n\n已记录 ${outcome}：hits=${res.item.hits}｜failures=${res.item.feedback?.failures ?? 0}`,
          };
        }
        if (kOp === 'negative') {
          if (!needle) return { report: `## 负结果缓存\n\nQUERY_REQUIRED：必须给 q。` };
          const res = await addNegativeKnowledge(dir, {
            query: needle,
            scope: {
              repos: Array.isArray(args.repos) ? args.repos.filter(Boolean) : undefined,
              tags: Array.isArray(args.tags) ? args.tags.filter(Boolean) : undefined,
              folders: String(args.path ?? '').trim() ? [String(args.path).trim()] : undefined,
            },
            evidence: String(args.evidence ?? ''),
            ttlMs: args.ttlMs,
          });
          if (!res.ok) return { report: `## 负结果缓存\n\n${res.code}` };
          return {
            report: [
              `## 负结果缓存`, '',
              `已写入 ${res.item.id}｜query: ${needle}｜过期 ${res.item.negative.expiresAt}｜证据：${res.item.negative.evidence || '（无）'}`,
            ].join('\n'),
          };
        }
        if (kOp === 'publish') {
          const id = String(args.id ?? '').trim();
          const item = (await readKnowledge(dir)).items.find((x) => x.id === id);
          if (!item) return { report: `## 发布公开知识 · ${id}\n\nKNOWLEDGE_NOT_FOUND：未找到条目。` };
          const repo = String(args.repo ?? (Array.isArray(args.repos) ? args.repos[0] : '') ?? '').trim() || defaultRepoName(dir);
          const confirm = args.confirm === true;
          const built = buildPublicEntry(item, { repo, confirm, crossProject: args.crossProject === true, root: dir });
          if (!built.ok) {
            return {
              report: [`## 发布公开知识 · ${id}`, '', '拒绝发布：', ...built.errors.map((e) => `- ${e.code}：${e.msg}`)].join('\n'),
            };
          }
          const payload = isKnowledgeV2Active(dir) ? publicEntryViewToV2(built.entry) : built.entry;
          const written = await writePublicEntry(dir, payload, { repo, confirm });
          if (!written.ok) {
            return {
              report: [`## 发布公开知识 · ${id}`, '', '写入被拒：', ...written.errors.map((e) => `- ${e.code}：${e.msg}`)].join('\n'),
            };
          }
          return {
            report: [
              `## 发布公开知识 · ${id}`, '',
              `已写入 ${written.path}（id=${written.id}｜hash=${written.hash}）`,
              '文件落在当前工作树/检出目录；沿用现有 worktree→审校→合并链进入主干（不新增管理角色/审批层）。',
            ].join('\n'),
          };
        }
        if (kOp === 'reconcile') {
          const res = await reconcilePublicKB(dir);
          return {
            report: [
              '## 公开知识库对账', '',
              `投影 ${res.projection.length} 条（id+hash）｜冲突 ${res.conflicts.length} 条｜告警 ${res.warnings.length} 条`,
              ...res.conflicts.map((c) => `- 冲突 ${c.id}｜repo ${c.repoHash}｜local ${c.localHash}（本地已标 stale/conflict）`),
              ...res.warnings.map((w) => `- ⚠ ${w.code}：${w.msg}`),
            ].join('\n'),
          };
        }
        if (kOp === 'external') {
          const targets = Array.isArray(args.targets) ? args.targets.filter(Boolean) : [];
          // 生产 fetcher：超时/响应大小上限/scheme·host 白名单都在 createExternalFetcher 里；
          // 只对已批准的 URL 做 GET，query 放进 q 参数；结果一律 unverified。
          const fetcher = createExternalFetcher();
          const res = await externalSearch({
            query: needle, targets, maxQueries: args.maxQueries,
            approved: args.approved === true, online: args.online !== false, fetcher,
          });
          const lines = ['## 外部搜索（trust: unverified）', ''];
          if (!res.executed) {
            lines.push(`未执行：${res.reason}${res.degraded ? `｜degraded: ${res.degraded}` : ''}`);
          } else {
            lines.push(`已执行｜targets: ${res.requested.targets.join(', ') || '（无）'}｜结果 ${res.results.length} 条${res.degraded ? `｜degraded: ${res.degraded}` : ''}`);
          }
          for (const r of res.results) lines.push(`- ${r.title}｜${r.url}｜${r.snippet}`);
          lines.push('', '外部来源本地复现前一律 unverified；未 approved 不调用 fetcher、不联网。');
          return { report: lines.join('\n') };
        }

        if (isRetrieve) {
          let retrieveMode = 'lexical';
          if (args.mode !== undefined && args.mode !== null && args.mode !== '') {
            try {
              retrieveMode = normalizeMode(args.mode);
            } catch (err) {
              if (err?.code === 'INVALID_MODE') {
                return { report: `## 知识统一检索 · ${basename(dir)}\n\nINVALID_MODE：${err.message}` };
              }
              throw err;
            }
          }
          const out = await retrieveKnowledge(dir, {
            query: needle,
            mode: retrieveMode,
            tags: Array.isArray(args.tags) ? args.tags.filter(Boolean) : undefined,
            repos: Array.isArray(args.repos) ? args.repos.filter(Boolean) : undefined,
            limit: Number(args.limit) > 0 ? Number(args.limit) : undefined,
            includeDraft: args.includeDraft === true,
            issue: String(args.issue ?? '').trim() || undefined,
            fingerprint: args.fingerprint,
            path: String(args.path ?? '').trim() || undefined,
            folders: Array.isArray(args.folders) ? args.folders.filter(Boolean) : undefined,
            role: String(args.role ?? '').trim() || undefined,
            roles: Array.isArray(args.roles) ? args.roles.filter(Boolean) : undefined,
            level: String(args.level ?? '').trim() || undefined,
            env: args.env && typeof args.env === 'object' ? args.env : undefined,
            crossProject: args.crossProject === true,
          });
          const modeBit = out.modeRequested && out.modeRequested !== 'lexical'
            ? `｜mode requested=${out.modeRequested} used=${out.modeUsed}${out.modeDegraded ? ` degraded: ${out.modeDegraded}` : ''}`
            : '';
          const head = `## 知识统一检索 · ${basename(dir)}${modeBit}`;
          if (out.excluded) {
            return {
              report: [
                head, '',
                `layer 顺序：${out.layers.join(' → ')}`,
                '',
                '**已排除**：负结果缓存命中（未过期）。本次不再搜索其它层。',
                ...out.negatives.map((n) => `- ${n.id}｜query: ${n.query}｜过期 ${n.expiresAt}｜证据：${n.evidence || '（无）'}`),
                ...(out.warnings.length ? ['', ...out.warnings.map((w) => `> ⚠ ${w.code}${w.id ? ` ${w.id}` : ''}${w.msg ? `：${w.msg}` : ''}`)] : []),
              ].join('\n'),
            };
          }
          const lines = [head, '', `layer 顺序：${out.layers.join(' → ')}｜repo: ${out.repo}`];
          if (out.degraded) lines.push(`degraded: "${out.degraded}"（没有任何 verified 命中）`);
          if (out.hits.length) {
            lines.push('', `共 ${out.hits.length} 条（按层顺序，layer 越靠前越权威）`);
            for (const h of out.hits) {
              lines.push(`- [${h.layer}/${h.kind ?? 'entry'}] ${h.id}｜${h.title ?? ''}${h.status ? `｜${h.status}` : ''}｜${h.preview ?? ''}`);
            }
          } else {
            lines.push('', '没有命中。');
          }
          if (out.suggestions.length) lines.push('', `同义词/标签建议：${out.suggestions.join('、')}`);
          if (out.warnings.length) lines.push('', ...out.warnings.map((w) => `> ⚠ ${w.code}${w.id ? ` ${w.id}` : ''}${w.msg ? `：${w.msg}` : ''}`));
          return { report: lines.join('\n') };
        }
        const roles = [
          ...(Array.isArray(args.roles) ? args.roles : []),
          ...(String(args.role ?? '').trim() ? [String(args.role).trim()] : []),
        ].filter(Boolean);
        const res = await listKnowledge(dir, {
          tags: Array.isArray(args.tags) ? args.tags.filter(Boolean) : undefined,
          roles: roles.length ? roles : undefined,
          repos: Array.isArray(args.repos) ? args.repos.filter(Boolean) : undefined,
          blame: String(args.blame ?? '').trim() || undefined,
          status: String(args.status ?? '').trim() || undefined,
          limit: Number(args.limit) > 0 ? Number(args.limit) : undefined,
        });
        // 归宿校验（#72）：@gate 指向不存在的判据 = 假闸，必须点名。
        // 必须在「没有匹配条目」提前 return 之前算：否则任意一次过滤撞空（例如按 #gate 过滤而还没人打过这个 tag）
        // 就把假闸藏起来了，正是本单要消灭的静默失效。
        const audit = await auditKnowledge(dir);
        const cands = await promotionCandidates(dir);
        const hardening = await hardeningCandidates(dir);
        const blocked = await blockedCandidates(dir);
        const blockedLines = blocked.length ? [
          '',
          `## 预算拒写候选（${blocked.length}）`,
          '',
          '规则层预算满没记住的教训（有界、到期自动出队；腾出预算后重新采集可落成规则）：',
          ...blocked.map((k) => `- ${k.id}｜issue#${k.source?.[0]?.issue ?? '?'}｜到期 ${k.expiresAt}｜${k.gate ? `@gate:${k.gate}` : (k.nongate ? `@nongate:${k.nongate}` : '未声明归宿')}｜${k.rule}`),
        ] : [];
        const candLines = [
          '',
          `## 升格候选`,
          '',
          `复发 ≥${PROMOTE_MIN} 且 @nongate:、归因已确认（asserted/signal）的经验 —— 反复翻车又机器判不了，值得铸单写成判据（code_op {op:"promote", knowledge:"<id>"}）；固定可见，最多列 ${PROMOTION_LIMIT} 条，按复发降序：`,
          ...(cands.length
            ? cands.map((c) => `- ${c.id}｜复发 ${recurrenceOf(c)}${c.recurrenceLowerBound ? '（下界）' : ''}｜${c.rule}`)
            : ['（无候选：需要复发 ≥2、@nongate: 归宿、归因已确认且未在升格中）']),
        ];
        const auditLines = [];
        if (audit.invalidGate.length || audit.weakGate.length || audit.unverifiedGate?.length || audit.unclassified) {
          auditLines.push('', '## 归宿校验', '', `未声明归宿：${audit.unclassified} 条（旧存量，不算错）。`);
          if (audit.invalidGate.length) {
            auditLines.push('', '**@gate 指向不存在的判据**（判据 id 见 code_constraints action=list）：');
            for (const b of audit.invalidGate) auditLines.push(`- ${b.id}｜@gate:${b.gate}｜${b.rule}`);
          }
          if (audit.weakGate.length) {
            auditLines.push('', '**@gate 指向的判据负例重放不红（已自动退回 @nongate 候选）**：');
            for (const b of audit.weakGate) auditLines.push(`- ${b.id}｜@gate:${b.gate}（${b.level}${b.reason ? `，${b.reason}` : ''}）｜${b.rule}`);
          }
          if (audit.unverifiedGate?.length) {
            auditLines.push('', '**@gate 无法验证（重放跑不起来 / 缺夹具 / 正例失败 / 降级写回失败，条目未改写）**：');
            for (const b of audit.unverifiedGate) auditLines.push(`- ${b.id}｜@gate:${b.gate}（${b.level}${b.reason ? `，${b.reason}` : ''}）｜${b.rule}`);
          }
        }
        const hardeningLines = hardening.length ? [
          '',
          `## 把闸变硬候选（${hardening.length}）`,
          '',
          '判据负例重放不红被退回 @nongate 的条目：闸仍是软的，补夹具/加固后可重新挂 @gate：',
          ...hardening.map((h) => `- ${h.evidenceId}｜@gate:${h.gate}｜${h.reason}｜${h.rule}`),
        ] : [];
        // 归因统计（#92）：unknownShare 低于 0.2 之前才允许后续上 LLM 精判。
        const blameLines = [
          '', '## 归因统计', '',
          `unknownShare：${audit.unknownShare.toFixed(2)}（归不出来的占比；<0.2 才允许上 LLM 精判）`,
          ...Object.entries(audit.byBlame ?? {}).map(([k, v]) => `- ${k}：${v} 条`),
        ];
        if (audit.invalidBlame?.length) {
          blameLines.push('', '**@blame 写法无效**（角色/阶段不在闭集或缺证据，条目已入库但没归上）：');
          for (const b of audit.invalidBlame) blameLines.push(`- ${b.id}｜${b.invalidBlame}｜${b.rule}`);
        }
        if (!res.items.length) {
          return {
            report: [
              `## 知识条目 · ${basename(dir)}`,
              '',
              res.corrupt ? 'knowledge.json 解析失败（已留 .bad 备份），当前为空。' : '没有匹配的知识条目。',
              ...blameLines,
              ...auditLines,
              ...hardeningLines,
              ...candLines,
              ...blockedLines,
            ].join('\n'),
          };
        }
        const lines = [`## 知识条目 · ${basename(dir)}`, '', `共 ${res.items.length} 条${res.corrupt ? '（knowledge.json 曾解析失败，已留 .bad 备份）' : ''}`, ''];
        for (const k of res.items) {
          const tags = k.tags.length ? k.tags.map((t) => `#${t}`).join(' ') : '无 tag';
          const from = k.source.find((s) => s.issue);
          const dest = k.gate ? `｜@gate:${k.gate}` : (k.nongate ? `｜@nongate:${k.nongate}` : '');
          const who = k.blame ? `｜blame ${k.blame.role}/${k.blame.stage}(${k.blame.source})` : '';
          const sig = k.signal ? `｜signal ${k.signal.kind}/${k.signal.code}` : '';
          lines.push(`- ${k.rule}｜${tags}｜hits ${k.hits}｜${k.status}${from ? `｜issue#${from.issue}` : ''}${dest}${who}${sig}`);
        }
        // 归宿校验/归因统计段已在上方算好，两条路径共用同一份。
        lines.push(...blameLines, ...auditLines, ...hardeningLines, ...candLines, ...blockedLines);
        return { report: lines.join('\n') };
      }
      const kinds = Array.isArray(args.kinds) ? args.kinds.filter(Boolean) : undefined;
      const role = String(args.role ?? '').trim() || undefined;
      const res = memoryIndexExecute({ ws: dir, scope: kinds?.length ? { kinds } : undefined, role });
      if (!res.ok) return { report: `记忆索引扫描失败（${res.error ?? 'UNKNOWN'}）。` };
      const entries = res.entries ?? [];
      if (!entries.length) {
        return { report: `## Concerto 记忆索引\n\n${dir} 下还没有记忆文件。派单结算后会自动写入。` };
      }
      const byTier = new Map();
      for (const e of entries) {
        if (!byTier.has(e.tier)) byTier.set(e.tier, []);
        byTier.get(e.tier).push(e);
      }
      const lines = [`## Concerto 记忆索引 · ${basename(dir)}`, '', `共 ${entries.length} 条${res.dropped ? `（角色过滤掉 ${res.dropped} 条）` : ''}`, ''];
      for (const tier of MEMORY_TIERS) {
        const group = byTier.get(tier);
        if (!group?.length) continue;
        lines.push(`### ${tier}（${group.length}）`);
        for (const e of group) {
          const when = new Date(e.mtimeMs).toISOString().slice(0, 16).replace('T', ' ');
          lines.push(`- ${e.path}｜${e.lines} 行｜${when}｜${e.summary}`);
        }
        lines.push('');
      }
      return { report: lines.join('\n') };
    })(),
  };
}
