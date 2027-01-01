/**
 * concerto / concerto-roles —— 主管（director）角色层锚点。
 *
 * 落盘：<ws>/.Concerto/memory/roles/<role>/{state.md,decisions.md}
 * 读取全部是同步的：systemPrompt.section 的 text 回调不能 await，
 * 所以账本也直接同步读 issues.json（与 concerto-store.loadIssues 同形状、同旧目录回退）。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 exports.default）。
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { withFileLock, writeFileAtomicAsync } from './fs-lock.js';
import { dirname, join } from 'node:path';
import { sanitizeId } from './concerto-workspace.js';
import { watermarkAnchorLine } from './concerto-watermark.js';
import { markOf, runtimeDir, sessionIdOf } from './session-roles.js';
import { reviewIdentityOf } from './concerto-review-identity.js';

const CONCERTO_DIR = '.Concerto';
const STATE_MAX_LINES = 200;
const DECISION_MAX_LINES = 500;

/**
 * 角色卡（纯数据，不含行为）：派单时塞进任务书的那几段。
 *
 * 只有 messenger 一张 —— 别的角色还没落地，别在这里预造空壳（YAGNI）。
 * 以 `docs/scheduling-architecture.md` §6.8 为准，改这里必须同步改文档。
 * 信使是唯一不碰代码的角色：价值全在**不越权**上，所以 `denied` 比 `tools` 更重要。
 */
export const ROLE_CARDS = {
  messenger: {
    role: 'messenger',
    name: '信使（L0，唯一不碰代码的角色）',
    duties: [
      '理解用户这句话要什么、属于哪个项目（不确定就问一句，不猜）',
      '把它写成信件 envelope（见 docs/scheduling-architecture.md 第 6 节）投给对应项目主管',
      '收集主管的回话，汇总成用户能读的一段话',
      '登记 `roles/messenger/state.md`（每项目状态、未决事项、欠账）',
    ],
    forbidden: [
      '不判断任务粒度、不拆单、不估算工作量——那是主管的事',
      '不读代码、不做技术判断、不评价方案好坏',
      '不自行扩大或缩小用户需求范围；范围不清 → 回问用户一句',
      '不替主管承诺完成时间或结果',
      '不因为「自己觉得简单」就跳过投递，直接回答技术问题',
    ],
    context: ['roles/messenger/state.md', '最近 N 条对话尾部', '项目清单（名字 + 一句话描述）'],
    tools: { letter: ['send', 'inbox', 'reply'], state: ['read', 'write'] },
    /** 没有的东西：最小权限的另一半。 */
    denied: ['shell', '写文件', '派单权（code_op dispatch）'],
  },
};

/**
 * 把角色卡渲染成可贴进任务书开头的纯文本。
 * 没有卡的角色（worker 等）返回 '' —— 派单层据此决定不前置。
 * @param {string} role
 * @returns {string}
 */
export function roleCardText(role) {
  const card = ROLE_CARDS[String(role ?? '').trim()];
  if (!card) return '';
  const list = (title, items) => (Array.isArray(items) && items.length
    ? `${title}：\n${items.map((s) => `- ${s}`).join('\n')}` : '');
  return [
    `你是 ${card.name}。`,
    list('职责', card.duties),
    list('禁止', card.forbidden),
    card.tools && Object.keys(card.tools).length
      ? `可用工具：${Object.entries(card.tools).map(([k, v]) => `${k}(${(Array.isArray(v) ? v : []).join('/')})`).join('；')}` : '',
    list('没有的东西', card.denied),
    card.context?.length ? `上下文：${card.context.join('、')}` : '',
  ].filter(Boolean).join('\n');
}

export function roleDir(root, role = 'director') {
  return join(root, CONCERTO_DIR, 'memory', 'roles', sanitizeId(role || 'director'));
}

function statePath(root, role) { return join(roleDir(root, role), 'state.md'); }
function decisionsPath(root, role) { return join(roleDir(root, role), 'decisions.md'); }

function readText(file) {
  try { return readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch { return ''; }
}

async function atomicWrite(file, text) {
  // #204：手写的 tmp + 裸 rename + unlink 收尾换成全仓唯一原语（共享冲突在预算内重试）。
  await writeFileAtomicAsync(file, text);
}

/** 读主管锚点；文件不存在/读失败一律返回 ''，绝不抛。 */
export function readRoleState(root, role = 'director') {
  return readText(statePath(root, role));
}

/**
 * 原子写 state.md；超 200 行只留最后 200 行。
 * 读取侧刻意不解析格式：state.md 是给人/模型看的，不是结构化数据库。
 */
export async function writeRoleState(root, role = 'director', text = '') {
  const lines = String(text ?? '').split(/\r?\n/);
  const kept = lines.length > STATE_MAX_LINES ? lines.slice(-STATE_MAX_LINES) : lines;
  const body = kept.join('\n').replace(/\s+$/, '');
  await atomicWrite(statePath(root, role), body ? `${body}\n` : '');
  return body;
}

/** 追加一条决策；单行化，超过 500 行先轮转到 decisions.md.1。 */
export function appendDecision(root, role = 'director', line = '') {
  const one = String(line ?? '').replace(/\s+/g, ' ').trim();
  if (!one) return '';
  const file = decisionsPath(root, role);
  mkdirSync(dirname(file), { recursive: true });
  const existing = readText(file);
  const count = existing ? existing.split(/\r?\n/).filter((row) => row !== '').length : 0;
  const separator = existing && !existing.endsWith('\n') ? '\n' : '';
  if (count >= DECISION_MAX_LINES) {
    const archive = `${file}.1`;
    try { unlinkSync(archive); } catch { /* 首次轮转没有旧档 */ }
    renameSync(file, archive);
  }
  appendFileSync(file, `${count >= DECISION_MAX_LINES ? '' : separator}${one}\n`, 'utf8');
  return one;
}

function readLedger(root) {
  // #163：优先一实体一文件布局（issues/_meta.json + issues/<id>.json）。
  const dir = join(root, CONCERTO_DIR, 'issues');
  if (existsSync(dir) && statSync(dir).isDirectory()) {
    const issues = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json') || name === '_meta.json') continue;
      try {
        const row = JSON.parse(readText(join(dir, name)));
        if (row && typeof row === 'object' && String(row.id ?? '').trim()) issues.push(row);
        // 缺 id 的行不静默吞：留一行 warn（否则「锚点里少了一单」永远查不出原因）。
        else console.warn(`[concerto-roles] 台账实体缺 id，跳过：${name}`);
      } catch (error) {
        // #162：不许静默降级 —— 坏实体必须留证据（文件名 + 原因）。
        // 与 concerto-store 的差别是**有意的**：那边是写路径，改名留档（`.bad-<ts>`）顺手就做；
        // 这里是纯读路径，**读不许产生写**（主管锚点/派单读一次台账就改名 = 读路径成了写者，
        // 可能和持锁的写者撞车）。所以这里只 warn，留档交给下一次写路径或人。
        console.warn(`[concerto-roles] 台账实体读不了，跳过：${name}（${error?.message ?? error}）`);
      }
    }
    return issues;
  }
  const candidates = [join(root, CONCERTO_DIR, 'issues.json')];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const raw = JSON.parse(readText(file));
      if (Array.isArray(raw)) return raw;
      if (Array.isArray(raw?.issues)) return raw.issues;
    } catch { /* 坏台账按空表处理：锚点不能阻塞派单 */ }
    return []; // 本目录台账存在但不可用，不再回退旧目录，避免展示过期单
  }
  return [];
}

function statusOf(issue) {
  return String(issue?.status ?? 'READY').toUpperCase();
}

function charSlice(text, max) {
  return Array.from(String(text ?? '')).slice(0, max).join('');
}

function issueTime(issue) {
  for (const value of [issue?.updatedAt, issue?.createdAt]) {
    const time = Date.parse(value);
    if (Number.isFinite(time)) return time;
  }
  return 0;
}

const STATUS_COUNT_ORDER = ['RUNNING', 'REVIEW', 'APPROVING', 'READY', 'DONE', 'FAILED'];

export function ledgerDigest(root, { limit = 30 } = {}) {
  const issues = readLedger(root);
  if (!issues.length) return '';
  const counts = Object.fromEntries(STATUS_COUNT_ORDER.map((status) => [status, 0]));
  for (const issue of issues) {
    const status = statusOf(issue);
    counts[status] = (counts[status] ?? 0) + 1;
  }
  const countLine = STATUS_COUNT_ORDER.map((status) => `${status} ${counts[status] ?? 0}`).join(' / ');
  const priority = { APPROVING: 0, REVIEW: 0, FAILED: 1, RUNNING: 2, READY: 3, DONE: 4 };
  const rows = [...issues]
    .sort((a, b) => (priority[statusOf(a)] ?? 9) - (priority[statusOf(b)] ?? 9)
      || (parseInt(a?.id, 10) || 0) - (parseInt(b?.id, 10) || 0)
      || String(a?.id ?? '').localeCompare(String(b?.id ?? '')))
    .slice(0, Math.max(0, Number(limit) || 0))
    .map((issue) => [`#${issue.id}`, statusOf(issue), charSlice(issue.title ?? '', 40)].filter(Boolean).join(' '));
  return [countLine, ...rows].join('\n');
}

export function roleStateSectionText(root, role = 'director', { ledgerLimit = 30 } = {}) {
  if (!root) return '';
  const state = readRoleState(root, role).trim();
  const digest = ledgerDigest(root, { limit: ledgerLimit }).trim();
  if (!state && !digest) return '';
  const parts = [];
  if (state) parts.push('### 主管锚点（上次收尾）', state);
  if (digest) parts.push('### 台账摘要', digest);
  return parts.join('\n\n');
}

function stateStamp(text) {
  const match = String(text ?? '').match(/^- 更新：(\S+)/m);
  const time = match ? Date.parse(match[1]) : NaN;
  return Number.isFinite(time) ? time : 0;
}

function statusCountLine(issues) {
  const counts = Object.fromEntries(STATUS_COUNT_ORDER.map((status) => [status, 0]));
  for (const issue of issues) {
    const status = statusOf(issue);
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return STATUS_COUNT_ORDER.map((status) => `${status} ${counts[status] ?? 0}`).join(' / ');
}

function riskLine(issues, now) {
  const staleReview = issues
    .filter((issue) => statusOf(issue) === 'REVIEW' && issueTime(issue) && now - issueTime(issue) > 24 * 60 * 60 * 1000)
    .map((issue) => `#${issue.id}`);
  const failed = issues.filter((issue) => statusOf(issue) === 'FAILED').map((issue) => `#${issue.id}`);
  const reviewFailed = issues
    .filter((issue) => String(issue?.review?.verdict ?? '').toUpperCase() === 'FAIL')
    .map((issue) => `#${issue.id}`);
  // 判据闸跑过并被判 FAIL 的单：合并闸把这一枪写进 issue.gate（见 mergeWorkspace）。
  const constraintFailed = issues
    .filter((issue) => !['DONE', 'FAILED'].includes(statusOf(issue))
      && String(issue?.gate?.verdict ?? '').toUpperCase() === 'FAIL')
    .map((issue) => `#${issue.id}`);
  // 等人点头的单：合并闸判 APPROVING（高危/敏感告警）就停在这。
  const approving = issues.filter((issue) => statusOf(issue) === 'APPROVING').map((issue) => `#${issue.id}`);
  const groups = [];
  if (approving.length) groups.push(`APPROVING ${approving.join('、')}`);
  if (staleReview.length) groups.push(`REVIEW>24h ${staleReview.join('、')}`);
  if (failed.length) groups.push(`FAILED ${failed.join('、')}`);
  if (reviewFailed.length) groups.push(`审校FAIL ${reviewFailed.join('、')}`);
  if (constraintFailed.length) groups.push(`判据FAIL ${constraintFailed.join('、')}`);
  return groups.length ? groups.join('；') : '无';
}

function nextLine(issues) {
  const oldest = issues
    // 与 pendingMerges 同口径：REVIEW 或 APPROVING（等人放行）且副本还在，才是真能合的单
    .filter((issue) => ['REVIEW', 'APPROVING'].includes(statusOf(issue)) && issue.worktree)
    .sort((a, b) => (parseInt(a?.id, 10) || 0) - (parseInt(b?.id, 10) || 0))[0];
  return oldest ? `#${oldest.id} ${charSlice(oldest.title ?? '', 40)}` : '无';
}

/**
 * 租约读取（#489）：state.md 第二行 `- 更新：<ISO> · 会话 <sid>` 里的 sid 就是该角色的持租者。
 * 没这一行、或写成 `-`（老状态/换代前）→ ''，视为没有租约。
 */
export function leaseHolderOf(root, role = 'director') {
  const text = readRoleState(root, role);
  const match = text.match(/^- 更新：.*·\s*会话\s+(\S+)/m);
  const sid = match ? match[1].trim() : '';
  return sid && sid !== '-' ? sid : '';
}

function leaseError(code, message, detail = {}) {
  const error = new Error(`${message}（${code}）`);
  error.code = code;
  Object.assign(error, detail);
  return error;
}

/** 换代墓碑读侧：只认 `settled===true` + `childId`，其余字段是扩展（kind/rotatedTo/rotationId）。 */
function rotatedTombstones() {
  const dir = runtimeDir();
  let names = [];
  try { names = readdirSync(dir).filter((name) => /^settled-.*\.jsonl$/.test(name)); } catch { return []; }
  const rows = [];
  for (const name of names) {
    let text = '';
    try { text = readFileSync(join(dir, name), 'utf8'); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row && row.settled === true && typeof row.childId === 'string' && row.childId.trim()) rows.push(row);
    }
  }
  return rows;
}

/**
 * 调用者对应的租约角色（#493）：身份来源唯一 —— 复用审校身份判定 `reviewIdentityOf`
 * （marks + 宿主会话头），不另造解析。
 *   - 根会话（会话头 parentSession 为空且非 subagent 派生）→ 'director'；
 *   - marks 显式登记 director（#490 换代侧登记继任者）→ 'director'；
 *   - worker / reviewer / auditor / 判不出身份 → ''（不是租约角色，不据此拒写）。
 */
function declaredRoleOf(agent) {
  const sid = String(sessionIdOf(agent) ?? '').trim();
  if (!sid) return '';
  if (reviewIdentityOf(agent).role === 'main') return 'director';
  const marked = String(markOf(sid)?.role ?? '').trim();
  if (marked === 'director' || marked === 'main') return 'director';
  return '';
}

/**
 * 持租者闸（#489）：台账只有持租者能写。
 *   - 无会话 sid（CLI / headless merge，没有引擎身份）→ 放行；
 *   - sid 在墓碑 `kind:'rotated'` 里（已换代的会话，含老根）→ LEASE_ROTATED_AWAY {holder, you, rotationId}；
 *   - 调用者声明了 role、该 role 有租约且持租者不是自己 → LEASE_NOT_HOLDER {holder, you, rotationId}；
 *   - 没有声明 role / 该 role 没有租约 / 就是持租者 → 放行。
 * @param {string} root
 * @param {object} [agent] `exec.agent`
 */
export function assertLeaseHolder(root, agent) {
  const sid = String(sessionIdOf(agent) ?? '').trim();
  if (!sid) return;
  const rotated = rotatedTombstones().find((row) => row.kind === 'rotated' && row.childId === sid);
  if (rotated) {
    throw leaseError('LEASE_ROTATED_AWAY', `会话 ${sid} 已换代退出（接任者 ${rotated.rotatedTo ?? ''}），不能再写这份台账`, {
      holder: rotated.rotatedTo ?? '', you: sid, rotationId: rotated.rotationId ?? '',
    });
  }
  const role = declaredRoleOf(agent);
  if (!role) return;
  const holder = leaseHolderOf(root, role);
  if (!holder || holder === sid) return;
  const rotation = rotatedTombstones().find((row) => row.kind === 'rotated' && row.rotatedTo === holder);
  throw leaseError('LEASE_NOT_HOLDER', `角色 ${role} 的持租者是 ${holder}，当前会话 ${sid} 不是持租者`, {
    holder, you: sid, rotationId: rotation?.rotationId ?? '',
  });
}

/**
 * 写一次心跳：算默认值 → 覆盖 state.md → 可选追加 decisions.md。
 * 返回写下的块与当时的账本快照，供工具层做回执。
 *
 * 租约（#489）：
 *   - 常规写入：该 role 已有租约且持租者不是 sid → 不写盘，抛 LEASE_NOT_HOLDER {holder, you}；
 *     没有租约（首代/老状态）→ 放行，并把 sid 写成持租者。
 *   - 换代 CAS：带 expectOldSid 时在锁内比对「当前租约仍是 expectOldSid」且「sid 已在 marks 持该 role」
 *     （两者同时成立才翻写），否则抛 ROTATE_LEASE_MOVED {holder, newSid}；带 expectOldSid 不走常规持租者拒。
 */
export async function heartbeat(root, {
  role = 'director', delta, state, risk, next, decision, sid, watermark, now = new Date(),
  expectOldSid, rotationId, agent,
} = {}) {
  const leaseRole = role || 'director';
  const newSid = String(sid ?? '').trim();
  const leaseLock = `${statePath(root, leaseRole)}.lock`;
  const write = async () => {
    const issues = readLedger(root);
    const before = readRoleState(root, role);
    const since = stateStamp(before);
    const nowTime = now instanceof Date ? now.getTime() : Date.parse(now);
    const changed = Number.isFinite(nowTime)
      ? issues.filter((issue) => issueTime(issue) > since).length
      : issues.length;
    const lines = [
      `# 主管锚点 · ${leaseRole}`,
      `- 更新：${(now instanceof Date ? now : new Date(now)).toISOString()} · 会话 ${newSid || '-'}`,
      `- delta：${String(delta ?? changed)}`,
      `- state：${String(state ?? statusCountLine(issues))}`,
      `- risk：${String(risk ?? riskLine(issues, Number.isFinite(nowTime) ? nowTime : Date.now()))}`,
      `- next：${String(next ?? nextLine(issues))}`,
    ];
    const wmLine = watermarkAnchorLine(watermark, now);
    if (wmLine) lines.push(wmLine);
    const block = lines.join('\n');
    await writeRoleState(root, role, block);
    const wroteDecision = decision ? appendDecision(root, role, decision) : '';
    return { block, wroteDecision, issues: issues.length, watermark };
  };
  if (expectOldSid === undefined) {
    // #493：读 holder → 写 与换代 CAS 共用同一把锁（锁名同一处派生），读写之间没有并发窗口。
    mkdirSync(dirname(statePath(root, leaseRole)), { recursive: true });
    return withFileLock(leaseLock, async () => {
      const holder = leaseHolderOf(root, leaseRole);
      if (holder && holder !== newSid) {
        throw leaseError('LEASE_NOT_HOLDER', `角色 ${leaseRole} 的持租者是 ${holder}，当前会话 ${newSid || '（无）'} 不是持租者，心跳未写盘`, {
          holder, you: newSid,
        });
      }
      return write();
    });
  }
  // 换代 CAS：锁内比对后再翻写，避免两个候选同时认为自己是接班人。
  // 新会话的租约角色由 reviewIdentityOf 判（根会话 → director），或 marks 显式持该角色；#490 换代时带 agent 或先 markChild 登记 director。
  mkdirSync(dirname(statePath(root, leaseRole)), { recursive: true });
  const oldSid = String(expectOldSid ?? '').trim();
  return withFileLock(leaseLock, async () => {
    const current = leaseHolderOf(root, leaseRole);
    const markedRole = String(markOf(newSid)?.role ?? '').trim();
    const agentRole = agent && String(sessionIdOf(agent) ?? '').trim() === newSid ? declaredRoleOf(agent) : '';
    if (current !== oldSid || !newSid || (markedRole !== leaseRole && agentRole !== leaseRole)) {
      throw leaseError('ROTATE_LEASE_MOVED', `换代失败：角色 ${leaseRole} 的租约当前是 ${current || '（无）'}（期望 ${oldSid || '（无）'}），或会话 ${newSid || '（无）'} 不持该角色（marks=${markedRole || '无'}，身份=${agentRole || '无'}）`, {
        holder: current, newSid, you: newSid, rotationId: rotationId ?? '', expected: oldSid, marked: markedRole,
      });
    }
    return write();
  });
}

// ---------------------------------------------------------------------------
// 自检：node lib/concerto-roles.js
// ---------------------------------------------------------------------------
async function demo() {
  const assert = (cond, msg) => { if (!cond) throw new Error(`demo failed: ${msg}`); };
  const { mkdtemp, rm, unlink } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { upsertIssue } = await import('./concerto-store.js');
  const root = await mkdtemp(join(tmpdir(), 'concerto-roles-'));
  try {
    assert(roleStateSectionText(root) === '', 'empty workspace → empty section');
    assert(readRoleState(root) === '', 'missing state → empty string');
    const state = '# 主管锚点 · director\n- state：REVIEW 1';
    await writeRoleState(root, 'director', state);
    assert(readRoleState(root, 'director').trim() === state, 'write then read');
    await upsertIssue(root, { id: '23', title: '角色层锚点', status: 'REVIEW' });
    const section = roleStateSectionText(root);
    assert(section.includes('主管锚点（上次收尾）') && section.includes(state), 'state in section');
    assert(section.includes('台账摘要') && section.includes('#23 REVIEW'), 'digest in section');
    await unlink(statePath(root, 'director'));
    const fallback = roleStateSectionText(root);
    assert(!fallback.includes('主管锚点（上次收尾）'), 'missing state omits anchor');
    assert(fallback.includes('### 台账摘要') && fallback.includes('#23'), 'missing state keeps digest');
    appendDecision(root, 'director', '拆单：\n角色层与工具层分开');
    assert(readText(decisionsPath(root, 'director')).trim() === '拆单： 角色层与工具层分开', 'decision one-line');

    // 心跳的 risk 行接判据与 APPROVING：两种待办各出现一行，且整块保持 ≤10 行。
    await upsertIssue(root, { id: '31', title: '等人点头', status: 'APPROVING' });
    await upsertIssue(root, { id: '32', title: '判据没过', status: 'REVIEW', gate: { verdict: 'FAIL', code: 'CONSTRAINT_FAILED' } });
    const beat = await heartbeat(root, { role: 'director' });
    assert(/APPROVING #31/.test(beat.block), '心跳 risk 报 APPROVING: ' + beat.block);
    assert(/判据FAIL #32/.test(beat.block), '心跳 risk 报判据FAIL: ' + beat.block);
    assert(beat.block.split('\n').length <= 10, '心跳块 ≤10 行');
    assert(readRoleState(root, 'director').includes('APPROVING #31'), '心跳落盘');

    // 角色卡：信使只做四件、五条禁则，且明确没有 shell / 写文件 / 派单权。
    const messenger = ROLE_CARDS.messenger;
    assert(messenger.duties.length === 4, '信使职责四条');
    assert(messenger.forbidden.length === 5, '信使禁则五条');
    assert(messenger.tools.letter.join(',') === 'send,inbox,reply', '信使只有信件三件套');
    assert(messenger.denied.includes('shell') && messenger.denied.some((d) => d.includes('派单')), '信使无 shell / 无派单权');

    // 角色卡渲染：派单层把这段贴在任务书开头；没卡的角色（worker）不前置。
    const card = roleCardText('messenger');
    assert(card.startsWith('你是 信使'), '卡片以身份开头: ' + JSON.stringify(card.slice(0, 20)));
    assert(card.includes('- 不判断任务粒度、不拆单、不估算工作量'), '卡片带禁则原文');
    assert(card.includes('letter(send/inbox/reply)'), '卡片带可用工具');
    assert(roleCardText('worker') === '' && roleCardText('') === '' && roleCardText(null) === '', '无卡角色渲染为空串');

    // 心跳角色是参数不是硬编码：messenger 也写得进自己的 state.md。
    const beatM = await heartbeat(root, { role: 'messenger' });
    assert(beatM.block.includes('messenger'), '心跳块带角色名');
    assert(readRoleState(root, 'messenger').includes('# 主管锚点 · messenger'), '信使心跳落盘');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  console.log('demo OK');
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('concerto-roles.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
