// lib/tools-concerto-bind.js — concerto bindAssignments / openItems / openItemVerify / openItemClear
// 各 action 的实现（自 tools.js 的 concerto 工具里纯搬家拆出）。deps 是 createTools 注入件。
import { loadIssues } from './concerto-store.js';
import { readOpenCheckSync, verifyOpenItem, clearOpenItem } from './concerto-open-items.js';
import { checkPanelToken } from './concerto-panel-token.js';
import { asScheduling } from './concerto-scheduling.js';

export async function bindAssignmentsAction({ deps, args, dir }) {
  const { getScheduler, config, ctx } = deps;
  // 一次性扫描：BH assignment 出现后把它绑到 issue 上（建副本 / 写 childId / 登记会话）。
  // ponytail: 不做常驻轮询；要自动跟单就挂到 watcher tick 里调 runBindAssignments(dir, { dryRun })。
  //
  // getScheduler() 的公开形状没规定必须是包装实例（#272）：裸适配器也收，在这里一次归位。
  // 以前这里直接调 capabilities()：裸对象没这方法就 TypeError，返回裸 caps 又被读成
  // CAPABILITIES_FAILED —— 把「传进来的形状不对」说成「调度能力探测失败」。
  const scheduler = asScheduling(typeof getScheduler === 'function' ? getScheduler() : null);
  if (!scheduler) {
    return {
      ok: false,
      code: 'UNAVAILABLE',
      report: `UNAVAILABLE：调度适配器没建起来（宿主没有 botharness 服务，或初始化期抛错被 catch —— 见启动日志），发现不了 assignment。${dir} 的台账照旧可用。`,
    };
  }
  // caps 也走归一包装（#269）：探测抛错是「适配器故障」，与「这档本来就没有 discover 能力」不同因，
  // 回执要能看出是哪一种，不能再并成一句「没有 botharness 服务（或没初始化）」。
  const capsResult = scheduler.capabilities();
  if (!capsResult?.ok) {
    return {
      ok: false,
      code: capsResult?.code ?? 'CAPABILITIES_FAILED',
      report: `${capsResult?.code ?? 'CAPABILITIES_FAILED'}：调度能力探测失败（${capsResult?.reason ?? '未知原因'}）—— 这是适配器故障，不是「没有 assignment」。${dir} 的台账照旧可用。`,
    };
  }
  const caps = capsResult.value;
  if (!caps?.discover) {
    return {
      ok: false,
      code: 'UNAVAILABLE',
      report: `UNAVAILABLE：调度档 kind=${scheduler.kind ?? '未知'} 没有 discover 能力（agent 档在自己的 dispatch 里派单；bot 档要 botharness.listAssignments），发现不了 assignment。${dir} 的台账照旧可用。`,
    };
  }
  // botSlug：先看配置；没有就问 botharness 要已注册 bot 列表（拿不到就如实报，不瞎猜）。
  const slugs = [];
  const explicit = String(config?.botSlug ?? '').trim();
  if (explicit) slugs.push(explicit);
  else {
    const core = ctx?.get?.('botharness');
    try {
      const registry = core?.registry;
      const owner = typeof registry?.list === 'function' ? registry : core;
      const lister = typeof registry?.list === 'function' ? registry.list : (core?.listBots ?? core?.bots);
      const rows = typeof lister === 'function' ? lister.call(owner) : lister;
      if (Array.isArray(rows)) {
        for (const b of rows) {
          const slug = String(b?.slug ?? b?.id ?? b?.name ?? b ?? '').trim();
          if (slug) slugs.push(slug);
        }
      }
    } catch { /* 下面统一报 NO_BOT_SLUG */ }
  }
  if (!slugs.length) {
    return {
      ok: false,
      code: 'NO_BOT_SLUG',
      report: 'NO_BOT_SLUG：配置里没有 botSlug，botharness 也没给出已注册 bot 列表；无法列出 assignment（可用 config.botSlug 指定）。',
    };
  }
  const dryRun = args.dryRun === true || args.dryRun === 'true';
  // 同一会话被多个 bot 列出来时只算一条。
  //
  // getScheduler() 给的是 #269 的归一包装（lib/concerto-scheduling.js）：discover 抛错变成
  // ok:false + DISCOVER_FAILED，不再和「没有 assignment」同形。只有 ok:true + 空数组才是无作业。
  const seen = new Set();
  const found = [];
  const failed = [];
  for (const slug of slugs) {
    const discovered = await scheduler.discover(slug);
    if (!discovered?.ok) {
      failed.push({ slug, code: discovered?.code ?? 'DISCOVER_FAILED', reason: discovered?.reason ?? '' });
      continue;
    }
    for (const row of discovered.value) {
      if (!row?.sessionId || seen.has(row.sessionId)) continue;
      seen.add(row.sessionId);
      found.push({ ...row, botSlug: slug });
    }
  }
  // 一个 bot 发现失败就整单作罢：部分发现当成完整结果，等于把漏掉的那些作业静默丢掉。
  if (failed.length) {
    const lines = ['## bindAssignments（发现失败）', '', `仓库：${dir}`, `bot：${slugs.join(', ')}`, ''];
    for (const f of failed) lines.push(`- 发现失败：${f.reason || f.code}（${f.code}） · bot=${f.slug}`);
    // 健康 bot 已经发现的那几条也要报数：整单作罢不等于「0 条作业」，data.found 更不能硬写 0。
    lines.push('', found.length
      ? `这次一条都没绑：另有 ${found.length} 条来自健康 bot 的发现结果未处理（整单作罢是为了不把一半结果当成全部）。服务报错不等于「没有作业」。`
      : '这次一条都没绑：服务报错不等于「没有作业」，别把失败读成 0 条。');
    return {
      ok: false,
      code: failed[0].code,
      report: lines.join('\n'),
      data: { code: failed[0].code, found: found.length, bound: 0, skipped: [], failed, dryRun },
    };
  }
  const lines = [`## bindAssignments（${dryRun ? 'dryRun：只列出' : '发现并绑定'}）`, '', `仓库：${dir}`, `bot：${slugs.join(', ')}`, `发现 ${found.length} 条`, ''];
  let bound = 0;
  const skipped = [];
  for (const row of found) {
    if (dryRun) {
      lines.push(`- #${row.issueId} ← ${row.sessionId}（${row.botSlug}）${row.title ? ` ${row.title}` : ''}`);
      continue;
    }
    if (!caps.bind) {
      skipped.push({ issueId: row.issueId, sessionId: row.sessionId, reason: 'BIND_UNAVAILABLE' });
      lines.push(`- #${row.issueId} ← ${row.sessionId}：跳过 BIND_UNAVAILABLE（dispatch 没挂 bindExisting）`);
      continue;
    }
    let result;
    try {
      result = await scheduler.bind({ id: row.issueId, repoDir: dir }, row.sessionId);
    } catch (error) {
      result = { ok: false, code: 'BIND_THREW', reason: String(error?.message ?? error) };
    }
    if (result?.ok) {
      const info = result.value ?? {};
      bound += 1;
      lines.push(`- #${row.issueId} ← ${row.sessionId}：已绑${info.reused ? '（复用副本）' : ''} → ${info.worktree ?? ''}`.trimEnd());
    } else {
      skipped.push({ issueId: row.issueId, sessionId: row.sessionId, reason: result?.code ?? 'UNKNOWN' });
      lines.push(`- #${row.issueId} ← ${row.sessionId}：跳过 ${result?.code ?? 'UNKNOWN'} — ${result?.reason ?? ''}`.trimEnd());
    }
  }
  lines.push('', `汇总：发现 ${found.length} / 已绑 ${bound} / 跳过 ${skipped.length}${dryRun ? '（dryRun，未绑定）' : ''}`);
  return { ok: true, report: lines.join('\n'), data: { found: found.length, bound, skipped, dryRun } };
}

export async function openItemsAction({ args, dir }) {
  const v = readOpenCheckSync(dir);
  if (!v.total) return { report: `待办清零：${dir} 下没有 open.json 条目。`, data: v };
  const lines = [
    `## 待办（共 ${v.total}：变 ${v.changed} / 未核 ${v.unverified} / 挂久 ${v.stale} / 单已合 ${v.readyToClear}；比对 ${v.checkedAt || '未跑过'}）`,
    '',
  ];
  for (const it of v.items) {
    const tags = [it.state, it.verifiedAt ? '已验证' : '未验证', it.stale ? '挂久' : '', it.link ? `单:${it.link}` : ''].filter(Boolean);
    lines.push(`- [${it.key}] ${it.title || it.key}${it.seq ? ` (#${it.seq})` : ''} · ${tags.join(' · ')}${it.reason ? ` — ${it.reason}` : ''}`);
  }
  return { report: lines.join('\n'), data: v };
}

export async function openItemVerifyClearAction({ action, args, dir }) {
  // 待办只能由用户在面板上销账：凭「面板页面拿得到、Agent/MCP 拿不到」的进程内令牌判，
  // 不看会话身份 —— 面板 iframe 带 ?sid= 会解析出活 Agent，MCP 入口又完全没有身份，
  // exec.agent 两头都判错（issue #46 第一版就栽在这）。
  if (!checkPanelToken(args?.panelToken)) {
    return {
      ok: false,
      code: 'USER_ONLY',
      report: '这条只能由你在面板点（Agent 与 MCP 都没有面板令牌）。若你认为该清了，提醒用户去面板点「已验证 / 清理」。',
    };
  }
  const key = String(args.key ?? '').trim();
  if (!key) return { ok: false, code: 'MISSING_KEY', report: '要传 key（待办条目的 key）。先 openItems 看有哪些。' };
  const r = action === 'openItemVerify'
    ? await verifyOpenItem(dir, key, { by: 'panel' })
    : await clearOpenItem(dir, key, { by: 'panel' });
  if (!r.ok) {
    const why = r.code === 'NOT_VERIFIED'
      ? '这条还没被用户验过，按设计不许清：先去面板点「已验证」。'
      : (r.message ?? r.code ?? '失败');
    return { ok: false, code: r.code, report: `没动 ${key}：${why}` };
  }
  return { report: action === 'openItemVerify'
    ? `已记「用户验证过」：${key}（条目还在待办里，现在可以清了）`
    : `已清理并留档：${key}` };
}

/**
 * #396/#398：判据输入改动摘要（谁在什么时候把判据范围挪到哪儿）。台账里没有 trail 就返回空串 ——
 * 存量单不该凭空多出一句「改 0 次」的噪声。
 */
function writeScopeAuditNote(item) {
  // `kind:'initial'` = 首次把判据输入写上，不是「改过」（见 `writeScopeGate`），列表里不再念它。
  const trail = (Array.isArray(item?.writeScopeAudit) ? item.writeScopeAudit : [])
    .filter((entry) => entry?.kind !== 'initial');
  if (!trail.length) return '';
  const last = trail[trail.length - 1] ?? {};
  const show = (list) => (Array.isArray(list) && list.length ? list.join(',') : '（空）');
  // #398：`fields` 说这一笔记了哪些判据输入（`write_scope` / `folders` / `declaredDeletes`）。
  const fields = Array.isArray(last.fields) && last.fields.length ? last.fields : ['write_scope'];
  const declared = last.declaredDeletes && typeof last.declaredDeletes === 'object' ? last.declaredDeletes : null;
  const bits = [];
  if (fields.includes('write_scope')) bits.push(`write_scope ${show(last.from)} → ${show(last.to)}`);
  if (fields.includes('folders')) bits.push('folders 变了（它派生写域）');
  if (declared) bits.push(`declaredDeletes ${show(declared.from)} → ${show(declared.to)}`);
  return `（判据输入（合并闸读的台账字段）改 ${trail.length} 次，最近 ${last.at ?? '?'} by ${last.by ?? '?'}：${bits.join('；') || show(last.from)}`
    + `${last.reason ? `，理由：${last.reason}` : ''}）`;
}

export async function issuesAction({ dir }) {
  const { issues } = await loadIssues(dir);
  if (!issues.length) return { report: `尚无 issue 记录（一实体一文件，落点是 ${dir}/.Concerto/issues/<id>.json）。` };
  const lines = ['## Issue 台账', ''];
  for (const item of issues) {
    lines.push(`- #${String(item.id).replace(/^#/, '')} [${item.status ?? 'READY'}] ${item.title ?? ''}${Array.isArray(item.tags) && item.tags.length ? ` [${item.tags.join(',')}]` : ''}${writeScopeAuditNote(item)}`);
  }
  return { report: lines.join('\n') };
}
