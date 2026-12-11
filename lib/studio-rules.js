/**
 * dsh-agent-team-autonomy / studio-rules —— 工作区规则层（.coordinate/memory/rules.json）。
 *
 * 与「记忆」的区别：记忆是流水（这次干了什么），规则是**长期约束**（以后都得这么做）。
 * 场景：用户在对话里提醒技术总监「别再长时间卡住」，总监用 code_studio action=rule 把它
 * 写进这里；之后同一个工作区里所有（或指定角色的）Agent 开局都按 scope 过滤读回。
 *
 * 一条规则形状：
 *   { id, text, scope:{kind:'all'|'roles'|'session', roles?:string[]}, tags:string[],
 *     createdBy:string, createdAt:string, source:string }
 *   - kind='all'     全 Agent 生效
 *   - kind='roles'   仅 scope.roles 里列出的角色（tech-lead/planner/implementer/reviewer/security/test/maintenance/merger）
 *   - kind='session' 不进 rules.json（写进该会话自己的 memory.md，见 studio-memory）；这里只是识别
 *   角色固有纪律（跟角色绑死、跨项目都成立）应写进任务单或技能手册（skills/agent-team-autonomy/SKILL.md），不是这里。
 *
 * 限制：单条 ≤200 字；同文去重；超过 MAX_RULES 条时最老的滚进 rules.archive.json。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 exports.default）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { CODE_STUDIO_DIR, MEMORY_DIR } from './studio-workspace.js';

export const RULES_FILE = 'rules.json';
export const RULES_SCHEMA = 1;
export const MAX_TEXT = 200;
export const MAX_RULES = 50;
/** 单个 tag 的长度上限：只截数量的话单行宽度无上界，注入裁剪就不可预测。 */
export const MAX_TAG = 12;
/**
 * 每会话注入的规则块字符预算。**由 rulesSectionText 现场裁剪，不靠常数估算**：
 * 超预算时从最老的自动规则（source 以 `lesson:` 开头）开始不注入，手工规则永不丢，
 * 末尾如实说明有几条没进去。被裁的规则仍留在 rules.json，只是这次不注入。
 * 手算过三次全错（1967 / 1980 / 实际 2010），所以这里不再有「取 N 的依据」算式。
 */
export const SECTION_MAX_CHARS = 2000;
/**
 * 自动准入（`@nongate:` 教训自动落成的规则）在 rules.json 里的条数上限。
 * 只防文件无限膨胀，**不承担注入预算职责**（那是 SECTION_MAX_CHARS 的事）。
 * 手工 code_op rule add 不受这个子集上限约束，只受 MAX_RULES。
 */
export const AUTO_RULES_MAX = 5;

/** 自动准入的规则：source 以 `lesson:` 开头（由 studio-experience 的 @nongate 写入）。 */
export function isAutoRule(rule) {
  return String(rule?.source ?? '').startsWith('lesson:');
}

export function rulesPath(workspaceRoot) {
  return join(workspaceRoot, CODE_STUDIO_DIR, MEMORY_DIR, RULES_FILE);
}
export function archivePath(workspaceRoot) {
  return join(workspaceRoot, CODE_STUDIO_DIR, MEMORY_DIR, 'rules.archive.json');
}

const ALL_ROLES = ['tech-lead', 'planner', 'implementer', 'reviewer', 'security', 'test', 'maintenance', 'merger', 'worker'];

function emptyDoc() {
  return { version: RULES_SCHEMA, rules: [], updatedAt: '' };
}

function readJson(file, fallback) {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return v && typeof v === 'object' ? v : fallback;
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file, obj) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  try {
    renameSync(tmp, file);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* 忽略 */ }
    throw error;
  }
}

/**
 * 读 rules.json（缺/坏 → 空）。
 * 保留文档里的其它字段（`disabledFactoryRules` 等）：这里若只挑三个字段返回，
 * 任何一次 addRule/removeRule 回写都会把用户删过出厂规则的记录一并抹掉（删过的会复活）。
 */
export function loadRules(workspaceRoot) {
  const doc = readJson(rulesPath(workspaceRoot), emptyDoc());
  return {
    ...doc,
    version: Number(doc.version) || RULES_SCHEMA,
    rules: Array.isArray(doc.rules) ? doc.rules.filter((r) => r && typeof r.text === 'string') : [],
    updatedAt: String(doc.updatedAt ?? ''),
  };
}

/**
 * 回执可核对事实（#181）：这次命令落在哪个 root、哪个文件、现在共几条、注入块多少字符。
 * root 是**调用方会话自己的工作区根** —— 规则层 per-workspace，视图跟人走；
 * 不报落点，两个会话就会对「规则层现状」各说各话。
 */
export function rulesReceipt(workspaceRoot, opts = {}) {
  const root = resolve(workspaceRoot);
  return {
    root,
    file: rulesPath(root),
    total: loadRules(root).rules.length,
    // 与视图同源：给了 role 就是「本会话实际会注入的那块」的长度，不是文件全量块。
    injectedChars: rulesSectionText(root, opts).length,
  };
}

/** 一条规则的 range 说明（坏数据兜得住：roles 不是数组时当「角色范围未知」而不是崩）。 */
export function ruleScopeLabel(rule) {
  const scope = rule?.scope;
  if (scope?.kind !== 'roles') return '全 Agent';
  const roles = Array.isArray(scope.roles) ? scope.roles.map((r) => String(r)) : [];
  return roles.length ? `仅 ${roles.join('/')}` : '角色范围未知';
}

/** 归一化 scope 入参：'all' | 'tech-lead,reviewer' | {kind,roles} */
export function normalizeScope(scope) {
  if (scope && typeof scope === 'object') {
    const kind = String(scope.kind ?? 'all');
    if (kind === 'roles') {
      const roles = (Array.isArray(scope.roles) ? scope.roles : []).map((r) => String(r).trim()).filter((r) => ALL_ROLES.includes(r));
      return roles.length ? { kind: 'roles', roles: Array.from(new Set(roles)) } : { kind: 'all' };
    }
    if (kind === 'session') return { kind: 'session' };
    return { kind: 'all' };
  }
  const s = String(scope ?? '').trim().toLowerCase();
  if (!s || s === 'all') return { kind: 'all' };
  if (s === 'session') return { kind: 'session' };
  const roles = s.split(/[,，\s]+/).map((r) => r.trim()).filter((r) => ALL_ROLES.includes(r));
  return roles.length ? { kind: 'roles', roles: Array.from(new Set(roles)) } : { kind: 'all' };
}

function normText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
}
/** 去重键：比对时不看空白差异（中文里多一个空格不该算两条）。 */
export function dedupeKey(text) {
  return normText(text).replace(/\s+/g, '').toLowerCase();
}
function normTags(tags) {
  if (!tags) return [];
  const arr = Array.isArray(tags) ? tags : String(tags).split(/[,，\s]+/);
  return Array.from(new Set(arr.map((t) => String(t).trim().slice(0, MAX_TAG)).filter(Boolean))).slice(0, 6);
}

/**
 * 加一条规则。同文（归一化后相同）去重：已存在则只更新 scope/tags，不重复加。
 *
 * 谁能改谁的 scope：判在这里，不靠调用方自觉（#78）。自动准入（`@nongate:` 采集，
 * source 以 `lesson:` 开头）撞上人工规则时**不许**改它的 scope/tags —— 否则一条
 * `scope:roles:[reviewer]` 的人工纪律会被自动路径悄悄放大成全员。反过来自动撞自动、
 * 人撞任何都是正常收敛。判据只有这一处：调用点各写一个 if 就是复发形态。
 *
 * @returns {{ok:boolean, rule?:object, duplicate?:boolean, kept?:'manual', error?:string, rotated?:number}}
 */
export function addRule(workspaceRoot, input = {}) {
  return { ...addRuleCore(workspaceRoot, input), ...rulesReceipt(workspaceRoot) };
}

/** 实际写入逻辑；root/file/total/injectedChars 由 addRule 统一附加（#181）。 */
function addRuleCore(workspaceRoot, input = {}) {
  const text = normText(input.text);
  if (!text) return { ok: false, error: '规则内容为空' };
  const scope = normalizeScope(input.scope);
  if (scope.kind === 'session') {
    // session 级不该进 rules.json —— 调用方应改写 sessions/<sid>/memory.md。
    return { ok: false, error: "scope=session 的规则请写进会话记忆（appendSessionMemory），不进 rules.json" };
  }
  const doc = loadRules(workspaceRoot);
  const key = dedupeKey(text);
  const existed = doc.rules.find((r) => dedupeKey(r.text) === key);
  if (existed) {
    // 资格判定：自动来的不许改人工规则的 scope/tags。人工规则 = source 不以 `lesson:` 开头
    // （含老存量里 source 为空/undefined 的条目 —— 那些全是人手写的）。
    const incomingAuto = String(input.source ?? '').startsWith('lesson:');
    if (incomingAuto && !isAutoRule(existed)) {
      return { ok: true, rule: existed, duplicate: true, kept: 'manual' };
    }
    existed.scope = scope;
    if (input.tags !== undefined) existed.tags = normTags(input.tags);
    doc.updatedAt = new Date().toISOString();
    writeJsonAtomic(rulesPath(workspaceRoot), doc);
    return { ok: true, rule: existed, duplicate: true };
  }
  const rule = {
    id: `r-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`,
    text,
    scope,
    tags: normTags(input.tags),
    createdBy: String(input.createdBy ?? ''),
    createdAt: new Date().toISOString(),
    source: String(input.source ?? ''),
  };
  doc.rules.push(rule);
  // 超限滚档：先按「自动准入子集上限」挑，再按总量挑；同类里最老（按 createdAt）先走。
  const byCreated = (a, b) => String(a.createdAt).localeCompare(String(b.createdAt));
  const overflow = [];
  const autos = doc.rules.filter(isAutoRule).sort(byCreated);
  if (autos.length > AUTO_RULES_MAX) {
    overflow.push(...autos.slice(0, autos.length - AUTO_RULES_MAX));
  }
  // 总量超限时自动的先于手工的滚档（自动规则是机器写的，价值密度低于人手写的）。
  const evicted = new Set(overflow.map((r) => r.id));
  const rest = doc.rules.filter((r) => !evicted.has(r.id));
  if (rest.length > MAX_RULES) {
    const order = [...rest].sort((a, b) => (isAutoRule(b) ? 1 : 0) - (isAutoRule(a) ? 1 : 0) || byCreated(a, b));
    overflow.push(...order.slice(0, rest.length - MAX_RULES));
  }
  let rotated = 0;
  if (overflow.length) {
    const ids = new Set(overflow.map((r) => r.id));
    doc.rules = doc.rules.filter((r) => !ids.has(r.id));
    rotated = overflow.length;
    const arc = readJson(archivePath(workspaceRoot), { version: RULES_SCHEMA, rules: [] });
    arc.rules = Array.isArray(arc.rules) ? arc.rules : [];
    arc.rules.push(...overflow);
    arc.updatedAt = new Date().toISOString();
    writeJsonAtomic(archivePath(workspaceRoot), arc);
  }
  doc.updatedAt = new Date().toISOString();
  writeJsonAtomic(rulesPath(workspaceRoot), doc);
  return { ok: true, rule, rotated };
}

/** 删一条：按 id 或按文本（归一化后相同）。删掉的出厂规则（有 factoryId，不看 source）记进 disabledFactoryRules，下次启动不再补回。 */
export function removeRule(workspaceRoot, idOrText) {
  return { ...removeRuleCore(workspaceRoot, idOrText), ...rulesReceipt(workspaceRoot) };
}

function removeRuleCore(workspaceRoot, idOrText) {
  const doc = loadRules(workspaceRoot);
  const needle = String(idOrText ?? '').trim();
  if (!needle) return { ok: false, error: '需要 id 或规则文本' };
  const before = doc.rules.length;
  const key = dedupeKey(needle);
  const removed = doc.rules.filter((r) => r.id === needle || dedupeKey(r.text) === key);
  doc.rules = doc.rules.filter((r) => !removed.includes(r));
  if (doc.rules.length === before) return { ok: false, error: '没找到匹配的规则' };
  // 「删了就记一笔」：出厂规则若只从 rules.json 里消失，下次启动迁移会把它当缺项补回来，
  // 用户永远删不掉一条规则。判据是**身份**（有 factoryId 记 id），不看 source —— 迁移层会给
  // 「用户手写但同文」的条目补盖 factoryId（source 仍是 chat），按 source 判会漏记、删了又复活。
  // 已知上限：source:'factory' 但没有 factoryId 的条目（#95 时代正文被改写过）无法归因到哪条出厂
  // 规则（身份没盖过、原文也已不相等），删除时不记账 —— 下次启动出厂正文会被补回。不迁移老数据。
  // 上游过滤只判非空，不保证 factoryId 是字符串（手改 rules.json 的坏数据，如 123）；这里 String() 收敛，
  // 别对任意 truthy 值直接调 .trim()，否则一条坏数据就让整个 removeRule 抛 TypeError、规则删不掉。
  const factoryGone = removed.filter((r) => String(r.factoryId ?? '').trim());
  if (factoryGone.length) {
    const keys = new Set(Array.isArray(doc.disabledFactoryRules) ? doc.disabledFactoryRules.map(String) : []);
    for (const r of factoryGone) keys.add(String(r.factoryId).trim());
    doc.disabledFactoryRules = Array.from(keys).slice(-500);
  }
  doc.updatedAt = new Date().toISOString();
  writeJsonAtomic(rulesPath(workspaceRoot), doc);
  return { ok: true, removed: before - doc.rules.length };
}

/** 列规则；role 给了就只列对该角色生效的（all + roles 含 role）。 */
export function listRules(workspaceRoot, opts = {}) {
  const role = String(opts.role ?? '').trim();
  return { ...listRulesCore(workspaceRoot, opts), ...rulesReceipt(workspaceRoot, role ? { role } : {}) };
}

/** total 是**文件里**的总条数，rules 是按 role 过滤后本会话看到的（#181：两者不一致必须能说清）。 */
function listRulesCore(workspaceRoot, opts = {}) {
  const doc = loadRules(workspaceRoot);
  const role = String(opts.role ?? '').trim();
  const rules = !role ? doc.rules : doc.rules.filter((r) => ruleAppliesTo(r, role));
  return { ok: true, rules, total: doc.rules.length };
}

/** 一条规则对某角色是否生效。 */
export function ruleAppliesTo(rule, role) {
  const scope = rule?.scope ?? { kind: 'all' };
  if (scope.kind === 'all') return true;
  if (scope.kind === 'roles') return Array.isArray(scope.roles) && scope.roles.includes(role);
  return false;
}

/**
 * 组装要注入系统提示词的规则块（纯函数）。role 提供时按 scope 过滤。
 * @param {string} workspaceRoot
 * @param {{role?:string, maxRules?:number}} [opts]
 * @returns {string}
 */
export function rulesSectionText(workspaceRoot, opts = {}) {
  const role = String(opts.role ?? '').trim();
  const doc = loadRules(workspaceRoot);
  let rules = role ? doc.rules.filter((r) => ruleAppliesTo(r, role)) : doc.rules;
  if (!rules.length) return '';
  const max = Number(opts.maxRules) > 0 ? Number(opts.maxRules) : MAX_RULES;
  const shown = rules.slice(-max);
  const header = [
    '## 工作区规则（.coordinate/memory/rules.json）',
    '以下是本工作区的长期纪律，必须遵守；与当前代码/指令冲突时以本条为准并向用户确认。',
    '',
  ];
  const lineOf = (r) => {
    const tag = Array.isArray(r.tags) && r.tags.length ? ` [${r.tags.join(',')}]` : '';
    // scope 走 ruleScopeLabel：rules.json 被手改坏（roles 缺失/非数组）时这里不许崩，
    // 否则注入块算不出来 → 连 `rule remove` 这个唯一的修剪出口都跟着抛（#181 审校）。
    const label = ruleScopeLabel(r);
    const scopeNote = r?.scope?.kind === 'roles' ? `（${label}）` : '';
    return `- ${r.text}${tag}${scopeNote}`;
  };
  // 预算在这里现场裁，不靠上游算常数：超 SECTION_MAX_CHARS 就从最老的自动规则开始不注入。
  // 手工规则（人手写的）永不丢；被裁的规则仍留在 rules.json，只是这次不注入。
  // 自动规则裁完仍超（手工规则自己就超预算）→ 显式告警并指人去删，但不替他删。
  const kept = [...shown];
  // 被 maxRules 先挤掉的那批也要算进 dropped：slice(-max) 砍掉的是最老的若干条，
  // 它们既不在 kept 也不在 dropped，说明行的数字就会少报（两条消失路径只有一条有提示）。
  const dropped = rules.slice(0, Math.max(0, rules.length - shown.length));
  const overflowNote = (n) => `- （另有 ${n} 条自动规则因每会话预算未注入，见 .coordinate/memory/rules.json）`;
  const manualOverNote = (n) => `- （工作区规则共 ${n} 条，已超出每会话预算：手工规则不可自动裁剪，请运行 code_op rule remove 精简。）`;
  const render = () => {
    const body = kept.map(lineOf);
    const notes = [];
    if (dropped.length) notes.push(overflowNote(dropped.length));
    // 先按「无告警」量长，再决定要不要加手工超限告警（告警本身也算进块里）。
    // 只在没有自动规则可裁时提示，否则会白丢一条自动规则去给告警腾地方。
    const base = [...header, ...body, ...notes].join('\n');
    // 「共 N 条」用工作区真实总数（doc.rules.length），不是 maxRules 截断后的 shown.length：
    // 调用方传小 maxRules 时告警会把 20 条说成 3 条，人按这个数字去删会删不够。
    if (base.length > SECTION_MAX_CHARS && !kept.some(isAutoRule)) notes.push(manualOverNote(doc.rules.length));
    return [...header, ...body, ...notes].join('\n');
  };
  let text = render();
  while (text.length > SECTION_MAX_CHARS) {
    // 候选：最老的自动规则。全剩手工规则还不合预算就只能如实超（不丢人手写的），由上面那行告警指人处理。
    const autos = kept.filter(isAutoRule);
    if (!autos.length) break;
    const oldest = autos.reduce((a, b) => (String(b.createdAt).localeCompare(String(a.createdAt)) < 0 ? b : a));
    kept.splice(kept.indexOf(oldest), 1);
    dropped.push(oldest);
    text = render();
  }
  return text;
}

// ---------------------------------------------------------------------------
// 自检：node lib/studio-rules.js
// ---------------------------------------------------------------------------
if (process.argv[1] && process.argv[1].endsWith('studio-rules.js')) {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const assert = (c, m) => { if (!c) throw new Error(`studio-rules demo FAIL: ${m}`); };
  const ws = await mkdtemp(join(tmpdir(), 'cs-rules-'));
  try {
    // 空
    assert(listRules(ws).total === 0, 'empty rules');
    assert(rulesSectionText(ws) === '', 'empty section text');

    // 加 all 规则
    const a = addRule(ws, { text: '不要长时间卡在一个工具调用上，超过 3 分钟先回报', scope: 'all', tags: ['纪律'], createdBy: 'tech-lead' });
    assert(a.ok && !a.duplicate, 'add all rule');
    assert(listRules(ws).total === 1, 'one rule');

    // 同文去重（只更新 scope）
    const a2 = addRule(ws, { text: '  不要长时间卡在一个工具调用上，超过  3 分钟先回报  ', scope: 'tech-lead,reviewer' });
    assert(a2.duplicate === true, 'dedupe same text');
    assert(listRules(ws).total === 1, 'still one rule');
    assert(a2.rule.scope.kind === 'roles' && a2.rule.scope.roles.includes('reviewer'), 'scope updated on dedupe');

    // 角色过滤
    addRule(ws, { text: '提交前必须跑 node --check', scope: 'implementer,test' });
    const forReviewer = listRules(ws, { role: 'reviewer' });
    const forImplementer = listRules(ws, { role: 'implementer' });
    assert(forReviewer.rules.every((r) => ruleAppliesTo(r, 'reviewer')), 'reviewer filtered');
    assert(forImplementer.rules.some((r) => r.text.includes('node --check')), 'implementer sees own rule');
    assert(!forReviewer.rules.some((r) => r.text.includes('node --check')), 'reviewer does NOT see implementer rule');

    // 注入文本按 role 过滤
    const secImpl = rulesSectionText(ws, { role: 'implementer' });
    assert(secImpl.includes('node --check') && secImpl.includes('工作区规则'), 'section text for implementer');
    const secSec = rulesSectionText(ws, { role: 'security' });
    assert(!secSec.includes('node --check'), 'security does not see implementer-only rule');

    // session 级拒绝进 rules.json
    const s = addRule(ws, { text: '这次只改登录', scope: 'session' });
    assert(!s.ok, 'session scope rejected from rules.json');

    // 空文本拒绝
    assert(!addRule(ws, { text: '   ' }).ok, 'empty text rejected');

    // 超长截断
    const longAdd = addRule(ws, { text: 'x'.repeat(500) });
    assert(longAdd.rule.text.length === MAX_TEXT, 'text truncated to MAX_TEXT');

    // 删除
    const del = removeRule(ws, '提交前必须跑 node --check');
    assert(del.ok && del.removed === 1, 'remove by text');
    assert(!listRules(ws).rules.some((r) => r.text.includes('node --check')), 'removed rule gone');

    // 超过 MAX_RULES 滚动归档
    const ws2 = await mkdtemp(join(tmpdir(), 'cs-rules2-'));
    for (let i = 0; i < MAX_RULES + 5; i++) addRule(ws2, { text: `规则 ${i}` });
    const doc2 = loadRules(ws2);
    assert(doc2.rules.length === MAX_RULES, `capped at ${MAX_RULES}`);
    assert(existsSync(archivePath(ws2)), 'archive written when overflow');
    const arc = readJson(archivePath(ws2), { rules: [] });
    assert(arc.rules.length === 5, 'overflow 5 archived');
    await rm(ws2, { recursive: true, force: true });

    console.log('studio-rules: demo OK');
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
}
