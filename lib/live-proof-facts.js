/**
 * live-proof 判据层（纯函数：不做 IO、不 mutate 输入、不用 Date.now()）。
 * 设计：docs/design/c4-live-proof.md §3 / §5。
 *
 * 断言纪律：每一步的 ok 只由直读事实决定（HTTP 状态码 / 文件解析结果 / git 输出 / 账本 revision）。
 * 回执文本（`{ok:true}`）只进 FAIL 的 detail，永远不算证据。
 *
 * probeFacts 输入形状（script 的 IO 层喂进来，测试里直接造夹具）：
 *   state     { ok, status?, code?, candidates:[{base,code}], repos:[{dir,name,count}], issues:[{id,__dir}] }
 *   issues    [{ repo, ledger:{ok, revision, issues:[...], tombstones?} | {ok:false, detail} }]
 *   live      [{ repo, updatedAt, inFlight:[{id}] } | { repo, error:'NO_LIVE_JSON' }]
 *   git       [{ repo, porcelain, copyHead?, isAncestor? }]
 *   tombstones[{ repo, entries:[{kind}] }]
 *   now       毫秒时间戳（由调用方给，判新鲜度用）
 *   opts      { requireHost, ops:[OPS...], issue, expect, rotate, stateMd, receipt, revisionBefore,
 *               staleMs, allowDrift, requireHost }
 * 返回 { verdict, steps:[{id, ok, code, detail, fact}], repos:[{repo, count, code}] }
 */

import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

/** 探针引用的 op 名（H9：从 lib/ops.js 的 OPS 契约表对，不在脚本里抄一份）。 */
export const PROBE_OPS = ['issues', 'pending', 'mergeStatus'];
/** 证据文件头四行（§3.3）。 */
export const EV_HEADER = ['主干', '插件版本', 'DSH 版本', '生成'];
const EV_KEYS = { 主干: 'trunk', 插件版本: 'pluginVersion', 'DSH 版本': 'dshVersion', 生成: 'generatedAt' };
export const WRITE_CHAIN = ['dispatch', 'settle', 'review', 'merge', 'rotate'];

/** 路径比较口径：`\` 与 `/` 等价、盘符小写、去尾斜杠（H7）。 */
export function normPath(p) {
  let s = String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[A-Za-z]:/.test(s)) s = s[0].toLowerCase() + s.slice(1);
  return s;
}

/** 证据脱敏（§3.3 / C10）：盘符绝对路径相对化、40 位 sha 留短、≥32 位 hex 令牌留前 6 位指纹。 */
export function sanitizeEvidence(text, root = '') {
  const rootN = normPath(root);
  let out = String(text ?? '');
  // (?<![\w]) 防止把 URL 的 scheme 当盘符（http:// → p:/）
  out = out.replace(/(?<![\w])[A-Za-z]:[\\/][^\s|)`'"'，；;]*/g, (p) => {
    const n = normPath(p);
    if (rootN && (n === rootN || n.startsWith(`${rootN}/`))) return n.slice(rootN.length).replace(/^\//, '') || '.';
    const parts = n.split('/').filter(Boolean);
    return parts.slice(-2).join('/');
  });
  out = out.replace(/\b[0-9a-f]{40}\b/g, (s) => s.slice(0, 8));
  out = out.replace(/(^|[^0-9a-fA-F])([0-9a-fA-F]{32,})(?=[^0-9a-fA-F]|$)/g, (_, pre, tok) => `${pre}${tok.slice(0, 6)}…`);
  return out;
}

/**
 * 判据主体。纯函数（C16：同一输入两次调用 deepEqual；入参 Object.freeze 不抛）。
 * 返回 { verdict: 'PASS'|'FAIL'|'SKIP_NO_HOST', steps, repos }
 */
export function probeFacts(input = {}) {
  const state = input.state ?? {};
  const ledgers = Array.isArray(input.issues) ? input.issues : [];
  const lives = Array.isArray(input.live) ? input.live : input.live ? [input.live] : [];
  const gits = Array.isArray(input.git) ? input.git : input.git ? [input.git] : [];
  const tomb = Array.isArray(input.tombstones) ? input.tombstones : [];
  const now = Number(input.now ?? 0);
  const opts = input.opts ?? {};
  const steps = [];
  const repos = [];
  const step = (id, ok, code, detail = '', fact = '') => {
    steps.push({ id, ok, code, detail, fact });
  };

  // ① 宿主状态面（L0）
  const candidates = Array.isArray(state.candidates) ? state.candidates : [];
  const candText = candidates.map((c) => `${c.base} → ${c.code}`).join('；') || String(state.error ?? state.code ?? '未知');
  const timedOut = state.code === 'TIMEOUT' || (candidates.length > 0 && candidates.every((c) => c.code === 'TIMEOUT'));
  const stateRepos = Array.isArray(state.repos) ? state.repos : [];
  const hostUp = state.ok === true && stateRepos.length > 0;
  if (!hostUp) {
    const code = timedOut ? 'TIMEOUT' : 'SKIP_NO_HOST';
    step('state', false, code, candText, `status=${state.status ?? '无'} repos=${stateRepos.length}`);
    const verdict = timedOut || opts.requireHost ? 'FAIL' : 'SKIP_NO_HOST';
    return { verdict, steps, repos };
  }
  step('state', true, 'OK', '', `status=${state.status ?? 200} repos=${stateRepos.length}`);

  // ② op 名对齐契约表（H9）
  if (Array.isArray(opts.ops)) {
    const need = PROBE_OPS.concat(opts.rotate ? ['rotate'] : []);
    const have = new Set(opts.ops.map((o) => (typeof o === 'string' ? o : o?.name)));
    const missing = need.filter((n) => !have.has(n));
    if (missing.length) {
      step('ops', false, 'OP_UNKNOWN', `lib/ops.js 契约表缺少：${missing.join(', ')}`, `OPS=${have.size} 条`);
    }
  }

  // ③ 每仓：台账两路交叉核对 + 现场新鲜度 + 工作树漂移
  const stateIssues = Array.isArray(state.issues) ? state.issues : [];
  const staleMs = Number(opts.staleMs ?? 24 * 3600 * 1000);
  for (const r of stateRepos) {
    const repoKey = normPath(r.dir ?? r.repo ?? '');
    const name = String(r.name ?? r.repo ?? repoKey.split('/').filter(Boolean).pop() ?? '?');
    const led = ledgers.find((x) => normPath(x.repo) === repoKey)?.ledger;
    if (!led || led.ok === false || led.error || !Number.isInteger(led.revision)) {
      const why = led?.detail ?? led?.error ?? '未读到 _meta.json（或 revision 不是整数）';
      step('ledger', false, 'LEDGER_UNREADABLE', `${name}：${why}`, `repo=${name}`);
      repos.push({ repo: name, count: Number(r.count ?? 0), code: 'LEDGER_UNREADABLE' });
      continue;
    }
    const diskIssues = Array.isArray(led.issues) ? led.issues : [];
    const stIds = stateIssues
      .filter((i) => normPath(i.__dir ?? i.repo ?? '') === repoKey)
      .map((i) => String(i.id))
      .sort();
    const dkIds = diskIssues.map((i) => String(i.id)).sort();
    const onlyState = stIds.filter((x) => !dkIds.includes(x));
    const onlyDisk = dkIds.filter((x) => !stIds.includes(x));
    if (onlyState.length || onlyDisk.length) {
      step('ledger', false, 'LEDGER_DIVERGENCE',
        `仅 state：${onlyState.join(',') || '-'}；仅磁盘：${onlyDisk.join(',') || '-'}`,
        `repo=${name} state=${stIds.length} disk=${dkIds.length}`);
      repos.push({ repo: name, count: dkIds.length, code: 'LEDGER_DIVERGENCE' });
    } else {
      step('ledger', true, 'OK', '', `repo=${name} revision=${led.revision} issues=${dkIds.length}`);
      repos.push({ repo: name, count: dkIds.length, code: dkIds.length === 0 ? 'EMPTY_REPO' : 'OK' });
    }

    if (dkIds.length > 0) {
      const lv = lives.find((x) => normPath(x.repo) === repoKey);
      if (!lv || lv.error || !lv.updatedAt) {
        step('liveness', false, 'NO_LIVE_JSON', `${name}：${lv?.error ?? '缺 .Concerto/memory/live.json'}`, `repo=${name}`);
      } else {
        const at = Date.parse(lv.updatedAt);
        const ageMs = Number.isFinite(at) ? now - at : Number.POSITIVE_INFINITY;
        const inFlight = Array.isArray(lv.inFlight) ? lv.inFlight.map((x) => String(x.id ?? x)) : [];
        if (ageMs > staleMs) {
          step('liveness', false, 'LIVE_STALE', `${name}：updatedAt=${lv.updatedAt} 超过 ${staleMs}ms`, `inFlight=${inFlight.join(',') || '-'}`);
        } else {
          step('liveness', true, 'OK', '', `updatedAt=${lv.updatedAt} inFlight=${inFlight.join(',') || '-'}`);
        }
      }
    }

    const g = gits.find((x) => normPath(x.repo) === repoKey);
    if (!g || g.porcelain == null) {
      // git 判不了（非 git 目录 / 超时 / git 缺失）不是「干净」：不许 PASS
      step('drift', false, 'GIT_UNVERIFIED', `${name}：git status 读不出（非 git 目录 / 超时 / git 缺失）`, `repo=${name}`);
    } else {
      const porcelain = String(g.porcelain).trim();
      if (porcelain !== '') {
        const lines = porcelain.split(/\r?\n/);
        const draft = lines.slice(0, 5).join(' ; ');
        if (opts.allowDrift) step('drift', true, 'OK', draft, `${name}: allowDrift（${lines.length} 处）`);
        else step('drift', false, 'DRIFT', draft, `${name}: ${lines.length} 个未提交改动`);
      } else {
        step('drift', true, 'OK', '', `${name}: clean`);
      }
    }
  }

  // ④ 写链判据（指定 --issue 才判；expect 之后的下游步骤不判）
  const wantId = opts.issue == null ? '' : String(opts.issue).trim();
  if (wantId !== '') {
    const expect = WRITE_CHAIN.includes(String(opts.expect)) ? String(opts.expect) : 'merge';
    const maxIdx = WRITE_CHAIN.indexOf(expect);
    const gate = (id) => WRITE_CHAIN.indexOf(id) <= maxIdx;
    let found = null;
    for (const led of ledgers) {
      const list = Array.isArray(led?.ledger?.issues) ? led.ledger.issues : [];
      const hit = list.find((i) => String(i.id) === wantId);
      if (hit) { found = { repo: normPath(led.repo), issue: hit, ledger: led.ledger }; break; }
    }
    if (!found) {
      step('dispatch', false, 'NOT_LANDED', `台账里找不到单 #${wantId}`, '');
    } else {
      const issue = found.issue;
      const status = String(issue.status ?? '').toUpperCase();
      const g = gits.find((x) => normPath(x.repo) === found.repo);
      const receipt = opts.receipt ? `回执=${opts.receipt}；` : '';
      if (gate('dispatch')) {
        const landed = Boolean(issue.childId) && !['READY', 'PARKED', ''].includes(status);
        const rev = opts.revisionBefore != null ? `${opts.revisionBefore}→${found.ledger.revision}` : String(found.ledger.revision);
        step('dispatch', landed, landed ? 'OK' : 'NOT_LANDED',
          landed ? '' : `${receipt}revision ${rev}；status=${status} childId=${issue.childId || '-'}`,
          `status=${status} childId=${issue.childId || '-'}`);
      }
      if (gate('settle')) {
        const post = ['REVIEW', 'APPROVING', 'TRIAGING', 'DONE'];
        const reportOk = String(issue.report ?? '').trim() !== '';
        const copyHead = String(g?.copyHead ?? '');
        const copyOk = status === 'DONE' || copyHead !== '';
        const okS = post.includes(status) && reportOk && copyOk;
        step('settle', okS, okS ? 'OK' : 'SETTLE_NOT_LANDED',
          okS ? '' : `status=${status} report=${reportOk ? '有' : '空'} 副本=${copyHead ? copyHead.slice(0, 8) : '无'}`,
          `status=${status} copy=${copyHead.slice(0, 8) || '-'}`);
      }
      if (gate('review')) {
        const okR = issue.review?.verdict === 'PASS';
        step('review', okR, okR ? 'OK' : 'NO_REVIEW_PASS', okR ? '' : `review=${issue.review?.verdict ?? '无'}`, `verdict=${issue.review?.verdict ?? '-'}`);
      }
      if (gate('merge')) {
        const mc = String(issue.mergeCommit ?? '');
        const okM = status === 'DONE' && mc !== '' && g?.isAncestor === true;
        step('merge', okM, okM ? 'OK' : 'MERGE_NOT_LANDED',
          okM ? '' : `status=${status} mergeCommit=${mc ? mc.slice(0, 8) : '无'} 祖先=${g?.isAncestor === true ? '是' : (g?.isAncestor === false ? '否' : '未判')}`,
          `mergeCommit=${mc.slice(0, 8)}`);
      }
      if (opts.rotate && gate('rotate')) {
        const repoEntries = tomb.filter((t) => normPath(t.repo) === found.repo).flatMap((t) => t.entries ?? []);
        const ledgerEntries = Array.isArray(found.ledger.tombstones) ? found.ledger.tombstones : [];
        const rotated = ledgerEntries.concat(repoEntries).some((t) => String(t?.kind) === 'rotated');
        const sidLine = typeof opts.stateMd === 'string' ? String(opts.stateMd.split(/\r?\n/)[1] ?? '').trim() : '';
        const okRot = rotated && sidLine !== '';
        step('rotate', okRot, okRot ? 'OK' : 'ROTATE_NOT_LANDED',
          okRot ? '' : `rotated=${rotated} state.md 第二行=${sidLine || '空'}`,
          `sid=${sidLine.slice(0, 20)}`);
      }
    }
  }

  const bad = steps.some((s) => !s.ok);
  return { verdict: bad ? 'FAIL' : 'PASS', steps, repos };
}

const esc = (s) => String(s ?? '').replace(/\|/g, '／').replace(/\r?\n/g, ' ');

/** 证据 md（§3.3）：四行头 + 机器段 + 写链人填段（占位，verify 不认空段）。 */
export function renderEvidence(facts, meta = {}) {
  const generatedAt = String(meta.generatedAt ?? '1970-01-01T00:00:00.000Z');
  const date = String(meta.date ?? generatedAt.slice(0, 10));
  const rows = (facts?.steps ?? []).map((s) => {
    const tail = [s.code, s.detail, s.fact].filter(Boolean).map(esc).join(' · ');
    return `| ${esc(s.id)} | ${s.ok ? 'PASS' : 'FAIL'} | ${tail} |`;
  });
  const repoRows = (facts?.repos ?? []).map((r) => `| ${esc(r.repo)} | ${r.count} | ${esc(r.code)} |`);
  const body = [
    `# live-proof 当期证据 · ${date}`,
    '',
    '> 只读探针 + 核对器：机器事实由 `scripts/live-proof.mjs write` 生成；写链记录由主 Agent 实跑后填写，`verify` 用现场核对。',
    '',
    `- 主干：${String(meta.trunk ?? '').slice(0, 12)}`,
    `- 插件版本：${String(meta.pluginVersion ?? '未知')}`,
    `- DSH 版本：${String(meta.dshVersion ?? '未知')}`,
    `- 生成：${generatedAt}`,
    '',
    '## 机器事实',
    '',
    '| 步骤 | 结论 | 事实 |',
    '| --- | --- | --- |',
    ...rows,
    '',
    `- verdict：${esc(facts?.verdict ?? 'UNKNOWN')}`,
    '',
    '| 仓库 | 单数 | 结论 |',
    '| --- | --- | --- |',
    ...repoRows,
    '',
    '## 写链记录（主 Agent 实跑后填，每行一条）',
    '',
    '<!-- 格式：| 链路2 结算 | 单 #N | childId=<sid 前 8 位> | 时间 <ISO> | -->',
    '',
    '| 链路 | 单 | childId | 时间 |',
    '| --- | --- | --- | --- |',
    '',
  ].join('\n');
  return sanitizeEvidence(body, meta.root ?? '');
}

/**
 * 读回证据文件：头四行 + 机器段（步骤表 / `- verdict：` / 仓库表）+ 写链记录行（格式固定，见 §3.3）。
 * 返回 { header, missing, verdict, steps:[{id,ok,code,fact}], repos:[{repo,count,code}], claims }。
 */
export function parseEvidence(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const header = { trunk: '', pluginVersion: '', dshVersion: '', generatedAt: '' };
  for (const raw of lines) {
    const line = raw.trim();
    const m = /^-\s*(主干|插件版本|DSH 版本|生成)\s*：(.*)$/.exec(line);
    if (m) header[EV_KEYS[m[1]]] = m[2].trim();
  }
  const missing = EV_HEADER.filter((k) => !header[EV_KEYS[k]]);
  const steps = [];
  const repos = [];
  const claims = [];
  let verdict = '';
  let section = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('|')) {
      if (/^\|\s*步骤\s*\|/.test(line)) { section = 'steps'; continue; }
      if (/^\|\s*仓库\s*\|/.test(line)) { section = 'repos'; continue; }
      if (/^\|\s*链路\s*\|/.test(line)) { section = 'claims'; continue; }
      if (/^\|\s*-+/.test(line)) continue;
      if (section === 'steps') {
        const m = /^\|\s*([^|]+?)\s*\|\s*(PASS|FAIL)\s*\|\s*(.*?)\s*\|$/.exec(line);
        if (m) {
          const fact = m[3].trim();
          steps.push({ id: m[1].trim(), ok: m[2] === 'PASS', code: fact.split(' · ')[0] || '', fact });
        }
      } else if (section === 'repos') {
        const m = /^\|\s*([^|]+?)\s*\|\s*(\d+)\s*\|\s*(.*?)\s*\|$/.exec(line);
        if (m) repos.push({ repo: m[1].trim(), count: Number(m[2]), code: m[3].trim() });
      } else if (section === 'claims') {
        const m = /^\|\s*(链路\s*\S[^|]*?)\s*\|\s*单\s*#?(\d+)\s*\|\s*childId=([^|\s]+)\s*\|\s*时间\s*([^|]+?)\s*\|$/.exec(line);
        if (m) claims.push({ chain: m[1].trim(), issue: m[2], childId: m[3].trim(), at: m[4].trim() });
      }
      continue;
    }
    const v = /^-\s*verdict\s*：(.*)$/.exec(line);
    if (v) { verdict = v[1].trim(); section = ''; }
  }
  return { header, missing, verdict, steps, repos, claims };
}

const machineSig = (steps) => steps.map((s) => `${s.id}:${s.ok ? 'PASS' : 'FAIL'}:${s.code ?? ''}`).sort();
const reposSig = (repos) => repos.map((r) => `${r.repo}:${r.count}:${r.code}`).sort();

/**
 * 核对一份证据文件（C6/C7/C8/C9）：
 * 缺头 → HEADER_INCOMPLETE；机器段缺 verdict 或缺步骤 → MACHINE_INCOMPLETE；
 * 机器段 verdict 非 PASS 或有 FAIL 步骤 → MACHINE_NOT_PASS（H4：verify 永不接受 SKIP 当通过）；
 * 给了现场重算的 facts（设计 §3.1）而机器段与现场不符 → MACHINE_MISMATCH；
 * 主干已前进 且 --max-age 超期（C7）→ EVIDENCE_STALE；
 * 写链段空 → INCOMPLETE（不是 PASS）；人填 childId 前缀与现场不符 → CLAIM_MISMATCH。
 */
export function verifyEvidence({ text, issues = [], now = 0, maxAgeMs = 7 * 86400 * 1000, commitsAhead = 0, facts = null }) {
  const parsed = parseEvidence(text);
  if (parsed.missing.length) {
    return { verdict: 'FAIL', code: 'HEADER_INCOMPLETE', detail: `缺头部：${parsed.missing.join('、')}`, parsed };
  }
  if (!parsed.verdict || parsed.steps.length === 0) {
    return {
      verdict: 'FAIL', code: 'MACHINE_INCOMPLETE',
      detail: !parsed.verdict ? '机器段缺 `- verdict：` 行' : '机器段没有步骤行', parsed,
    };
  }
  const badStep = parsed.steps.find((s) => !s.ok);
  if (parsed.verdict !== 'PASS' || badStep) {
    const why = badStep ? `；步骤 ${badStep.id}=FAIL（${badStep.code}）` : '';
    return {
      verdict: 'FAIL', code: 'MACHINE_NOT_PASS',
      detail: `机器段 verdict=${parsed.verdict}${why}`, parsed,
    };
  }
  if (facts && typeof facts === 'object') {
    const written = { verdict: parsed.verdict, steps: machineSig(parsed.steps), repos: reposSig(parsed.repos) };
    const fresh = {
      verdict: String(facts.verdict ?? ''),
      steps: machineSig(Array.isArray(facts.steps) ? facts.steps : []),
      repos: reposSig(Array.isArray(facts.repos) ? facts.repos : []),
    };
    const diff = [];
    if (fresh.verdict !== written.verdict) diff.push(`verdict 现场=${fresh.verdict} 证据=${written.verdict}`);
    for (const s of written.steps) if (!fresh.steps.includes(s)) diff.push(`步骤 证据=${s} 现场无`);
    for (const s of fresh.steps) if (!written.steps.includes(s)) diff.push(`步骤 现场=${s} 证据无`);
    for (const r of written.repos) if (!fresh.repos.includes(r)) diff.push(`仓库 证据=${r} 现场无`);
    for (const r of fresh.repos) if (!written.repos.includes(r)) diff.push(`仓库 现场=${r} 证据无`);
    if (diff.length) {
      return { verdict: 'FAIL', code: 'MACHINE_MISMATCH', detail: diff.slice(0, 6).join('；'), parsed };
    }
  }
  const at = Date.parse(parsed.header.generatedAt);
  const ageMs = Number.isFinite(at) ? now - at : Number.POSITIVE_INFINITY;
  const ahead = Number(commitsAhead ?? 0);
  if (ahead > 0 && ageMs > maxAgeMs) {
    const hours = Number.isFinite(ageMs) ? Math.round(ageMs / 3600000) : '?';
    return {
      verdict: 'EVIDENCE_STALE',
      code: 'EVIDENCE_STALE',
      detail: `主干已前进 ${ahead} 提交；证据 ${hours}h 前生成（上限 ${Math.round(maxAgeMs / 3600000)}h）`,
      parsed,
    };
  }
  if (parsed.claims.length === 0) {
    return {
      verdict: 'INCOMPLETE',
      code: 'INCOMPLETE',
      detail: '写链记录段未填（每行 `| 链路2 结算 | 单 #N | childId=<sid 前 8 位> | 时间 <ISO> |`）',
      parsed,
    };
  }
  const list = Array.isArray(issues) ? issues : [];
  const nowN = Number(now);
  for (const c of parsed.claims) {
    if (c.childId.length < 8) {
      return { verdict: 'FAIL', code: 'CLAIM_MISMATCH', detail: `childId 前缀不足 8 位：${c.childId}`, parsed };
    }
    const ct = Date.parse(c.at);
    if (!Number.isFinite(ct) || (Number.isFinite(at) && ct < at) || ct > nowN) {
      return {
        verdict: 'FAIL', code: 'CLAIM_MISMATCH',
        detail: `单 #${c.issue} 时间 ${c.at} 不落在生成（${parsed.header.generatedAt}）与核对之间`, parsed,
      };
    }
    const issue = list.find((i) => String(i.id) === c.issue);
    if (!issue) return { verdict: 'FAIL', code: 'CLAIM_MISMATCH', detail: `单 #${c.issue} 现场不存在`, parsed };
    const sid = String(issue.childId ?? '');
    if (!sid || !sid.startsWith(c.childId)) {
      return {
        verdict: 'FAIL',
        code: 'CLAIM_MISMATCH',
        detail: `单 #${c.issue} childId 现场=${sid.slice(0, 12) || '空'}，证据写=${c.childId}`,
        parsed,
      };
    }
  }
  return { verdict: 'PASS', code: 'OK', detail: '', parsed };
}

/** 自检：4 个夹具（全绿 / 台账损坏 / 漂移 / 回执 ok 但台账未动）。 */
export function demo() {
  const now = Date.parse('2026-12-31T05:00:00.000Z');
  const repo = 'D:/ws/a';
  const baseState = () => ({
    ok: true,
    status: 200,
    repos: [{ dir: repo, name: 'a', count: 1 }],
    issues: [{ id: '1', __dir: repo }],
  });
  const doneIssue = () => ({
    id: '1',
    status: 'DONE',
    childId: 'cs-1-abcdefgh',
    report: '做完了',
    review: { verdict: 'PASS' },
    mergeCommit: 'abcdef0123456789abcdef0123456789abcdef01',
  });
  const base = () => ({
    state: baseState(),
    issues: [{ repo, ledger: { ok: true, revision: 10, issues: [doneIssue()] } }],
    live: [{ repo, updatedAt: '2026-12-31T04:59:00.000Z', inFlight: [] }],
    git: [{ repo, porcelain: '', copyHead: 'c0ffee0', isAncestor: true }],
    now,
    opts: { issue: '1', ops: PROBE_OPS },
  });

  // 1) 全绿
  const green = probeFacts(base());
  assert.equal(green.verdict, 'PASS');
  assert.deepEqual(green.repos, [{ repo: 'a', count: 1, code: 'OK' }]);

  // 2) 台账损坏
  const broken = base();
  broken.issues = [{ repo, ledger: { ok: false, detail: 'issues/1.json 解析失败' } }];
  const brokenOut = probeFacts(broken);
  assert.equal(brokenOut.verdict, 'FAIL');
  assert.equal(brokenOut.steps.find((s) => s.id === 'ledger').code, 'LEDGER_UNREADABLE');

  // 3) 漂移
  const drift = base();
  drift.git = [{ repo, porcelain: ' M lib/a.js', isAncestor: true }];
  const driftOut = probeFacts(drift);
  assert.equal(driftOut.verdict, 'FAIL');
  assert.equal(driftOut.steps.find((s) => s.id === 'drift').code, 'DRIFT');

  // 4) 回执 ok、台账 revision 未变、单仍在 READY
  const unlanded = base();
  unlanded.issues = [{
    repo,
    ledger: { ok: true, revision: 10, issues: [{ id: '1', status: 'READY', childId: '', report: '' }] },
  }];
  unlanded.opts = { issue: '1', ops: PROBE_OPS, receipt: '已派单', revisionBefore: 10 };
  const unlandedOut = probeFacts(unlanded);
  assert.equal(unlandedOut.verdict, 'FAIL');
  assert.equal(unlandedOut.steps.find((s) => s.id === 'dispatch').code, 'NOT_LANDED');
  return [green, brokenOut, driftOut, unlandedOut];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  demo();
  console.log('live-proof-facts demo ok（4 个夹具）');
}
