/**
 * concerto-gate-policy —— 合并放行判定（纯函数层，不碰 IO、不依赖模型）。
 *
 * 合并闸原本在 concerto-dispatch.mergeWorkspace 里内联一串 if：审校 → 审计 → 判据。
 * 这里把「该不该放行、要不要人点头」收敛成一个可单测的判定：
 *
 *   decideRelease({review, audit, constraints, report}) -> {
 *     action: 'merge' | 'refuse' | 'approve',
 *     status: 'DONE' | 'APPROVING' | null,   // null = 原状态不变
 *     reason, code?, risks, autoApprove,
 *   }
 *
 * 判定顺序（先拒后放，与文档闸序一致）：
 *   1. 审校非 PASS   → REVIEW_REQUIRED
 *   2. 审计 FAIL     → AUDIT_FAILED
 *   3. 判据 UNKNOWN  → CONSTRAINT_UNVERIFIED
 *   4. 判据 FAIL     → CONSTRAINT_FAILED
 *   5. 报告里有人工级高危 / 判据 WARN 命中 INPUT_SENSITIVE → approve（APPROVING，等人点头）
 *   6. 判据 WARN     → merge，risks 带上 WARN 条目，autoApprove:true
 *   7. 其余          → merge
 *
 * IO（跑 git、读规则、写台账）全由调用方做完再传进来；本模块只做判断。
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 exports.default）。
 */
import { formatReport } from './concerto-constraints.js'; // gate: safe 仅做报告格式化兜底（子进程异常路径），不做判据判定；判定一律走 constraint-cli 子进程（#93/#98）

/** 即使判据只给 WARN，也必须人点头的三类改动。 */
export const INPUT_SENSITIVE = ['data-migration', 'secret-in-code', 'auth-weakened'];

/** 审校报告里「人工级高危」的级别列。归一化后比较第一列，避免正文里出现「高危」误触。 */
function isHighCell(value) {
  const cell = String(value ?? '')
    .replace(/[*_`~]/g, '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();
  return cell === '高' || cell === '严重' || cell === 'high';
}

/** 第一列（表格行去掉首尾空段）。 */
function firstCell(line) {
  const cells = String(line).split('|');
  // 以 | 开头的行，split 后第一个元素是空串；从后面取第一格。
  return cells.slice(1).find(() => true) ?? cells[0];
}

/**
 * 从审校报告里抽「人工级高危」表格行：`| 高 | lib/x.js | … |`。
 * 只认**行首表格行**的第一列；`VERDICT:` 行不参与（FAIL 判定由规则 4 处理）。
 * @param {string} report
 * @returns {{id:'review-high', evidence:string}[]}
 */
export function highSeverityFindings(report) {
  const text = typeof report === 'string' ? report : String(report?.text ?? '');
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('|')) continue;
    if (/VERDICT:/i.test(line)) continue;
    if (!isHighCell(firstCell(line))) continue;
    out.push({ id: 'review-high', evidence: line.slice(0, 160) });
  }
  return out;
}

/** 判据报告优先用调用方传入的（子进程现读盘上的 formatReport，#93）；没有才就地格式化。 */
function engineReport(constraints) {
  return typeof constraints?.report === 'string' ? constraints.report : formatReport(constraints);
}

function hitToRisk(hit) {
  return {
    id: String(hit?.id ?? 'constraint'),
    level: String(hit?.level ?? 'WARN').toUpperCase(),
    path: String(hit?.path ?? ''),
    evidence: String(hit?.evidence ?? '').replace(/\s+/g, ' ').trim().slice(0, 160),
  };
}

function refuse(code, reason, status) {
  return { action: 'refuse', status: status ?? null, reason, code, risks: [], autoApprove: false };
}

/**
 * @param {{review?:object, audit?:object, constraints?:object, report?:string, status?:string}} input
 * @returns {{action:'merge'|'refuse'|'approve', status:'DONE'|'APPROVING'|null,
 *            reason:string, code?:string, risks:Array<{id:string,level:string,path:string,evidence:string}>, autoApprove:boolean}}
 */
export function decideRelease({ review, audit, constraints, report, status } = {}) {
  // 闸序第一道：没有 PASS 审校结论，后面跑判据没有意义 —— 文档闸序就是
  // REVIEW_REQUIRED → AUDIT_FAILED → CONSTRAINT_*，纯函数也得自洽。
  if (String(review?.verdict ?? '').toUpperCase() !== 'PASS') {
    return refuse('REVIEW_REQUIRED', '账本里没有 PASS 审校结论，拒绝合并。', status);
  }
  if (String(audit?.verdict ?? '').toUpperCase() === 'FAIL') {
    return refuse(
      'AUDIT_FAILED',
      `审计结论是 FAIL（auditor ${audit?.by || '未知'}）${audit?.note ? `：${audit.note}` : ''}，拒绝合并。`,
      status,
    );
  }
  const verdict = String(constraints?.verdict ?? 'UNKNOWN').toUpperCase();
  if (verdict === 'UNKNOWN') {
    return refuse(
      'CONSTRAINT_UNVERIFIED',
      [
        `判据跑不动（${constraints?.reason || '没有判据结果'}），改动没有被机器验证过，拒绝合并。`,
        '先在能跑 git 的会话里人工确认副本 diff；确认没问题后 code_merge 传 skipAudit=true（账本记 auditSkip 留痕）。',
        engineReport(constraints),
      ].join('\n'),
      status,
    );
  }
  if (verdict === 'FAIL') {
    return refuse(
      'CONSTRAINT_FAILED',
      `判据引擎判 FAIL，拒绝合并（改动仍在副本里，没丢东西）。\n${engineReport(constraints)}`,
      status,
    );
  }

  const highs = highSeverityFindings(report);
  if (highs.length) {
    return {
      action: 'approve',
      status: 'APPROVING',
      reason: `审校报告列出现人工级高危 ${highs.length} 条，需要人确认后 approve=true 才合并。`,
      risks: highs.map((h) => ({ id: h.id, level: 'HIGH', path: '', evidence: h.evidence })),
      autoApprove: false,
    };
  }

  const hits = Array.isArray(constraints?.hits) ? constraints.hits : [];
  const warns = hits.filter((h) => String(h?.level ?? '').toUpperCase() === 'WARN');
  const sensitive = warns.filter((h) => INPUT_SENSITIVE.includes(String(h?.id ?? '')));
  if (sensitive.length) {
    return {
      action: 'approve',
      status: 'APPROVING',
      reason: `判据 WARN 命中需人工确认的类别（${sensitive.map((h) => h.id).join('、')}），需要 approve=true 才合并。`,
      risks: sensitive.map(hitToRisk),
      autoApprove: false,
    };
  }

  const risks = warns.map(hitToRisk);
  return {
    action: 'merge',
    status: 'DONE',
    reason: risks.length ? `放行，判据有 ${risks.length} 条 WARN（记账不阻断）。` : '放行。',
    risks,
    autoApprove: true,
  };
}

// ---------------------------------------------------------------------------
// 自检：node lib/concerto-gate-policy.js
// ---------------------------------------------------------------------------
function assert(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

export function demo() {
  const pass = { verdict: 'PASS', hits: [], warnings: [] };
  const okReview = { verdict: 'PASS', by: 'reviewer-1' };
  const warn = { verdict: 'WARN', hits: [{ id: 'dependency-added', level: 'WARN', path: 'package.json', evidence: '+x' }], warnings: [] };

  // 1-7：七条规则各一条断言（顺序即文档闸序）
  assert(decideRelease({ constraints: pass, review: { verdict: 'FAIL' }, audit: { verdict: 'FAIL' } }).code === 'REVIEW_REQUIRED', '规则1 审校非 PASS 排最前');
  assert(decideRelease({ constraints: pass, review: okReview, audit: { verdict: 'FAIL' } }).code === 'AUDIT_FAILED', '规则2 审计 FAIL');
  assert(decideRelease({ review: okReview, constraints: { verdict: 'UNKNOWN' } }).code === 'CONSTRAINT_UNVERIFIED', '规则3 UNKNOWN');
  assert(decideRelease({ review: okReview, constraints: { verdict: 'FAIL', hits: [] } }).code === 'CONSTRAINT_FAILED', '规则4 FAIL');
  const high = decideRelease({ constraints: pass, review: okReview, report: '| 级别 | 文件:行 |\n| 高 | lib/x.js:3 | 泄漏 |' });
  assert(high.action === 'approve' && high.status === 'APPROVING' && high.autoApprove === false, '规则5 人工级高危 → APPROVING');
  assert(high.risks[0]?.id === 'review-high' && high.risks[0]?.evidence.includes('lib/x.js'), '规则5 risks 带 review-high');
  const warned = decideRelease({ constraints: warn, review: okReview, report: '' });
  assert(warned.action === 'merge' && warned.autoApprove === true && warned.risks.length === 1, '规则6 WARN → merge + risks');
  const plain = decideRelease({ constraints: pass, review: okReview, report: '' });
  assert(plain.action === 'merge' && plain.status === 'DONE' && plain.autoApprove === true, '规则7 其余 → merge');

  // 边界：review 缺失优先于判据 FAIL / constraints 缺失 / 空 report
  assert(decideRelease({ constraints: { verdict: 'FAIL' } }).code === 'REVIEW_REQUIRED', '边界：缺审校 + 判据 FAIL → REVIEW_REQUIRED（不是 CONSTRAINT_FAILED）');
  assert(decideRelease({ constraints: pass }).code === 'REVIEW_REQUIRED', '边界：review 缺失');
  assert(decideRelease({ review: okReview }).code === 'CONSTRAINT_UNVERIFIED', '边界：constraints 缺失');
  assert(decideRelease({ constraints: pass, review: okReview, report: '' }).action === 'merge', '边界：空 report');

  // 人工级高危只认行首表格行第一列，正文里出现「高危」不误触
  assert(highSeverityFindings('这次改动很高危，建议看 | 高 | x |').length === 0, '正文里的高危不误触');
  assert(highSeverityFindings('| HIGH | a.js | x |').length === 1, 'HIGH 命中');
  assert(highSeverityFindings('| 高（critical） | a.js | x |').length === 1, '高（critical）命中');
  assert(highSeverityFindings('| 严重 | a.js | x |').length === 1, '严重命中');
  assert(highSeverityFindings('VERDICT: FAIL').length === 0, 'VERDICT 行不算高危');

  // INPUT_SENSITIVE：WARN 也要人点头
  const sensitive = decideRelease({
    constraints: { verdict: 'WARN', hits: [{ id: 'secret-in-code', level: 'WARN', path: 'a.js', evidence: 'x' }], warnings: [] },
    review: { verdict: 'PASS' }, report: '',
  });
  assert(sensitive.action === 'approve' && sensitive.risks[0]?.id === 'secret-in-code', 'INPUT_SENSITIVE WARN → APPROVING');

  // 纯函数：同样入参连调两次深相等
  const input = { constraints: warn, review: { verdict: 'PASS' }, audit: { verdict: 'PASS' }, report: '| 高 | a.js | x |', status: 'REVIEW' };
  const once = decideRelease(input);
  const twice = decideRelease(input);
  assert(JSON.stringify(once) === JSON.stringify(twice), 'decideRelease 纯函数：同样入参返回深相等');
  assert(input.status === 'REVIEW', '不修改入参');

  console.log('concerto-gate-policy: demo OK');
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('concerto-gate-policy.js')) {
  demo();
}
