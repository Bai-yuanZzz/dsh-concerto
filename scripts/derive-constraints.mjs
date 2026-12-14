#!/usr/bin/env node
/**
 * derive-constraints —— 从台账里已结案的审校/审计报告反推候选约束。
 *
 * 输入只有 `<repo>/.Concerto/issues.json` 的 `review.report` / `audit.report` 正文；
 * `progress[]` 格式太自由，不吃（#87 边界）。
 *
 * 只认三种行首形态：`1. **高** …` / `- **高** …` / `| 高 | … |`。抽不到的行整行跳过，
 * 宁可漏也不造噪音 —— 报告正文里的叙述不是发现。
 *
 * 输出是候选清单，不写 rules.json、不生成判据：取舍由人做（`code_op rule add`）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** 行首：可选 `-`/`*`/`+`/数字序号，可选 `**`，高中低，可选 `**`。 */
const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s+(?:\*\*)?(高|中|低)(?:\*\*)?\s*(.+)$/;
/** 表格行：首列是严重度。`| 高 | 文件:行 | 发现 |`。 */
const TABLE_LINE = /^\s*\|\s*(高|中|低)\s*\|(.+)$/;
/** 路径:行号（可带区间）。 */
const PATH_LINE_REF = /\b(lib|test|docs|scripts|web)\/[\w./-]+:\d+(?:-\d+)?/g;
const SHA = /\b[0-9a-f]{7,40}\b/g;
const ISSUE_NO = /#\d+/g;
const BACKTICK = /`([^`]*)`/g;
/** 已经归一过的路径形态，保留不替换成 X。 */
const NORMALIZED_PATH = /^(?:lib|test|docs|scripts|web)\/…$/;
const EDGE_PUNCT = /^[\s:：,，。;；、\-—*|>]+|[\s:：,，。;；、\-—*|>]+$/g;
const MAX_LEN = 60;

const LEVEL_KEY = { 高: 'high', 中: 'mid', 低: 'low' };

/** 报告 → `[{level, text}]`。level 取 high/mid/low。 */
export function extractFindings(report) {
  const out = [];
  for (const raw of String(report ?? '').split(/\r?\n/)) {
    const table = TABLE_LINE.exec(raw);
    if (table) {
      // 表格列不固定（严重度 | 文件:行 | 发现 | 证据状态）；取最长一格当发现正文，
      // 路径格与状态格（已观察/待核）不是约束，拼进来只会挤掉 60 字符预算里的真内容。
      const cells = table[2].split('|').map((c) => c.trim()).filter(Boolean);
      const text = cells.sort((a, b) => Array.from(b).length - Array.from(a).length)[0] ?? '';
      if (text) out.push({ level: LEVEL_KEY[table[1]], text });
      continue;
    }
    const list = LIST_LINE.exec(raw);
    if (list) {
      const text = list[2].trim();
      if (text) out.push({ level: LEVEL_KEY[list[1]], text });
    }
  }
  return out;
}

/** 全角转半角（只动常见标点与字母数字区间，够用于 key 去重）。 */
function toHalfWidth(s) {
  return String(s).replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ');
}

/** 抹掉会随时间变化的部分，剩下一句可核对的约束。 */
export function normalizeConstraint(text) {
  let s = String(text ?? '').trim();
  s = s.replace(PATH_LINE_REF, '$1/…');
  s = s.replace(SHA, '<sha>');
  s = s.replace(ISSUE_NO, '#<单号>');
  s = s.replace(BACKTICK, (_, inner) => {
    if (NORMALIZED_PATH.test(inner)) return `\`${inner}\``;
    const len = Array.from(inner).length;
    if (len <= 24 && !inner.includes('/')) return `\`${inner}\``;
    return 'X';
  });
  s = s.replace(/\s+/g, ' ').replace(EDGE_PUNCT, '');
  const chars = Array.from(s);
  const statement = chars.length > MAX_LEN ? `${chars.slice(0, MAX_LEN).join('')}…` : s;
  const key = toHalfWidth(statement).toLowerCase();
  return { key, statement };
}

/** issues → 候选约束，按 count 降序、再按 high 降序。 */
export function deriveConstraints(issues) {
  const groups = new Map();
  let findingCount = 0;
  let issueCount = 0;
  for (const issue of Array.isArray(issues) ? issues : []) {
    const id = String(issue?.id ?? '');
    const reports = [issue?.review?.report, issue?.audit?.report].filter(Boolean);
    if (!reports.length) continue;
    const seen = new Set();
    let touched = false;
    for (const report of reports) {
      for (const finding of extractFindings(report)) {
        const { key, statement } = normalizeConstraint(finding.text);
        if (!key) continue;
        findingCount += 1;
        touched = true;
        let g = groups.get(key);
        if (!g) {
          g = { statement, evidence: new Set(), count: 0, levels: { high: 0, mid: 0, low: 0 } };
          groups.set(key, g);
        }
        g.levels[finding.level] += 1;
        if (!seen.has(key)) {
          seen.add(key);
          g.evidence.add(id);
          g.count += 1;
        }
      }
    }
    if (touched) issueCount += 1;
  }
  const candidates = [...groups.values()]
    .map((g) => ({ statement: g.statement, evidence: [...g.evidence], count: g.count, levels: g.levels }))
    .sort((a, b) => b.count - a.count || b.levels.high - a.levels.high);
  return { candidates, issues: issueCount, findings: findingCount };
}

function parseArgs(argv) {
  const opts = { dir: '.', out: '.Concerto/constraints-candidates.json' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dir') opts.dir = argv[++i];
    else if (a === '--out') opts.out = argv[++i];
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const ledger = path.resolve(opts.dir, '.Concerto/issues.json');
  if (!fs.existsSync(ledger)) {
    console.error(`找不到台账：${ledger}（--dir 指向仓库根）`);
    process.exit(1);
  }
  const data = JSON.parse(fs.readFileSync(ledger, 'utf8'));
  const issues = data?.data?.issues ?? data?.issues ?? [];
  const { candidates, issues: m, findings: k } = deriveConstraints(issues);
  const outPath = path.resolve(opts.dir, opts.out);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify({
    generatedAt: new Date().toISOString(),
    issues: m,
    findings: k,
    candidates,
  }, null, 2)}\n`, 'utf8');
  console.log(`候选 ${candidates.length} 条（来自 ${m} 单 / ${k} 条发现）`);
  console.log(`已写入 ${outPath}`);
  const repeated = candidates.filter((x) => x.count >= 2).slice(0, 10);
  // 0 条也是结果：说明历史发现措辞各不相同，去重只认归一化后全文，同义合并留给人。
  if (!repeated.length) console.log('  （没有 count ≥ 2 的条目；同义表述需人工合并）');
  for (const c of repeated) {
    console.log(`  ${c.count}× [高${c.levels.high}/中${c.levels.mid}/低${c.levels.low}] ${c.statement}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
