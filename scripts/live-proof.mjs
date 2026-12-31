#!/usr/bin/env node
/**
 * live-proof：只读探针 + 核对器（设计 docs/design/c4-live-proof.md）。
 *
 * 边界（写死在 import 上）：只做 readFileSync / statSync / execFileSync / fetch，
 * 唯一写盘是 write 子命令落 docs/live-proof/<date>.md；不 import 任何会写 .Concerto/ 的模块，不改台账/分支。
 *
 * 用法：
 *   node scripts/live-proof.mjs [probe] [--repo <dir>] [--state-base <url>] [--issue <id>]
 *        [--expect dispatch|settle|review|merge|rotate] [--rotate] [--require-host]
 *        [--wait 10m] [--json]
 *   node scripts/live-proof.mjs write [--out docs/live-proof/<date>.md]
 *   node scripts/live-proof.mjs verify <file> [--max-age 7d] [--repo <dir>]
 */

import { readFileSync, statSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve, dirname, basename, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OPS } from '../lib/ops.js';
import { probeFacts, renderEvidence, verifyEvidence, parseEvidence, WRITE_CHAIN } from '../lib/live-proof-facts.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const STALE_MS = 24 * 3600 * 1000;
const DEFAULT_TIMEOUT_MS = 60 * 1000;
const MAX_WAIT_MS = 15 * 60 * 1000;

export function parseArgs(argv, env = process.env) {
  const args = argv.slice();
  const out = {
    cmd: 'probe', repo: '', stateBase: '', issue: '', expect: 'merge', rotate: false,
    requireHost: false, json: false, waitMs: 0, out: '', file: '', maxAgeMs: 7 * 86400 * 1000,
    timeoutMs: DEFAULT_TIMEOUT_MS, env,
  };
  if (args[0] && !args[0].startsWith('-')) out.cmd = args.shift();
  if (out.cmd === 'verify' && args[0] && !args[0].startsWith('-')) out.file = args.shift();
  while (args.length) {
    const a = args.shift();
    const val = () => (args[0] && !args[0].startsWith('-') ? args.shift() : '');
    if (a === '--repo') out.repo = val();
    else if (a === '--state-base') out.stateBase = val();
    else if (a === '--issue') out.issue = val();
    else if (a === '--expect') out.expect = val() || 'merge';
    else if (a === '--rotate') out.rotate = true;
    else if (a === '--require-host') out.requireHost = true;
    else if (a === '--json') out.json = true;
    else if (a === '--wait') out.waitMs = parseDuration(val());
    else if (a === '--out') out.out = val();
    else if (a === '--max-age') out.maxAgeMs = parseDuration(val());
    else if (a === '--timeout') out.timeoutMs = parseDuration(val());
    else if (a === '--help' || a === '-h') out.cmd = 'help';
  }
  if (out.waitMs > MAX_WAIT_MS) throw new Error(`--wait 上限 15m，收到 ${out.waitMs}ms`);
  if (out.cmd !== 'probe' && out.cmd !== 'write' && out.cmd !== 'verify' && out.cmd !== 'help') {
    throw new Error(`未知子命令：${out.cmd}`);
  }
  return out;
}

export function parseDuration(s) {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/.exec(String(s ?? '').trim());
  if (!m) throw new Error(`时长写法不认识：${s}`);
  const n = Number(m[1]);
  const unit = m[2] ?? 'ms';
  return n * ({ ms: 1, s: 1000, m: 60 * 1000, h: 3600 * 1000, d: 86400 * 1000 })[unit];
}

/** 候选宿主 base（去重后最多 3 个）：--state-base → DSH_WEB_URL → CONCERTO_STATE_BASE → 本地默认端口。 */
export function stateBases({ stateBase = '', env = process.env } = {}) {
  const list = [stateBase, env.DSH_WEB_URL, env.CONCERTO_STATE_BASE, env.CONCERTO_WEB_URL, 'http://127.0.0.1:18777', 'http://localhost:18777'];
  const out = [];
  for (const b of list) {
    const s = String(b ?? '').trim();
    if (s && !out.includes(s)) out.push(s);
    if (out.length === 3) break;
  }
  return out;
}

/**
 * 读宿主状态面（只读 GET）。永不抛：超时 → {ok:false, code:'TIMEOUT'}，连不上 → NO_HOST。
 * 每步硬超时用 Promise.race（fetch 桩忽略 AbortSignal 也能超时，C13）。
 */
export async function fetchState(base, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, dir = '' } = {}) {
  const url = `${String(base).replace(/\/+$/, '')}/concerto/api/state?dir=${encodeURIComponent(dir)}`;
  let timer;
  const timeout = new Promise((r) => {
    timer = setTimeout(() => r({ ok: false, code: 'TIMEOUT', detail: `${timeoutMs}ms 无响应` }), timeoutMs);
  });
  const ctrl = new AbortController();
  const call = (async () => {
    try {
      const res = await fetchImpl(url, { signal: ctrl.signal });
      if (!res || typeof res !== 'object') return { ok: false, code: 'NO_HOST' };
      let body = null;
      try { body = await res.json(); } catch { /* 非 JSON：按状态码判 */ }
      if (!res.ok) return { ok: false, code: `HTTP_${res.status}`, status: res.status };
      if (!body || body.ok !== true) return { ok: false, code: 'STATE_NOT_OK', status: res.status };
      return { ok: true, status: res.status, ...body };
    } catch (e) {
      return { ok: false, code: 'NO_HOST', detail: String(e?.message ?? e) };
    }
  })();
  try {
    const out = await Promise.race([call, timeout]);
    if (out?.code === 'TIMEOUT') ctrl.abort();
    return out;
  } finally {
    clearTimeout(timer);
  }
}

function gitOut(repo, argv) {
  try {
    return execFileSync('git', ['-C', repo, '-c', 'core.quotepath=false', ...argv], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: DEFAULT_TIMEOUT_MS,
    }).trim();
  } catch {
    return null;
  }
}

/** 读盘上的台账（只读：不做 store 的坏文件改名/迁移）。返回 {ok, revision, issues, tombstones} | {ok:false, detail}。 */
export function readLedger(repo) {
  const dir = join(repo, '.Concerto', 'issues');
  const legacy = join(repo, '.Concerto', 'issues.json');
  const isDir = (p) => {
    try { return statSync(p).isDirectory(); } catch { return false; }
  };
  const isFile = (p) => {
    try { return statSync(p).isFile(); } catch { return false; }
  };
  const parse = (file) => {
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  };
  if (isDir(dir)) {
    const files = readdirSync(dir).filter((n) => n.endsWith('.json'));
    let meta;
    try {
      meta = parse(join(dir, '_meta.json'));
    } catch (e) {
      return { ok: false, detail: `_meta.json 读不出：${String(e?.message ?? e)}` };
    }
    if (!Number.isInteger(meta?.revision)) return { ok: false, detail: '_meta.json 缺整数 revision' };
    const issues = [];
    for (const name of files) {
      if (name === '_meta.json') continue;
      try {
        const row = parse(join(dir, name));
        if (!row || typeof row !== 'object' || !String(row.id ?? '').trim()) {
          return { ok: false, detail: `${name} 缺少 id` };
        }
        issues.push(row);
      } catch (e) {
        return { ok: false, detail: `${name} 解析失败：${String(e?.message ?? e)}` };
      }
    }
    return { ok: true, revision: meta.revision, issues, tombstones: Array.isArray(meta.tombstones) ? meta.tombstones : [] };
  }
  if (isFile(legacy)) {
    try {
      const raw = parse(legacy);
      const row = Array.isArray(raw) ? { issues: raw } : raw;
      const issues = Array.isArray(row?.issues) ? row.issues : [];
      const revision = Number.isInteger(row?.revision) ? row.revision : 0;
      return { ok: true, revision, issues, tombstones: Array.isArray(row?.tombstones) ? row.tombstones : [] };
    } catch (e) {
      return { ok: false, detail: `issues.json 解析失败：${String(e?.message ?? e)}` };
    }
  }
  // 两条路都没文件 = 空表（与 store 的「都没有 → 空表」一致）
  return { ok: true, revision: 0, issues: [], tombstones: [] };
}

export function readLive(repo) {
  const file = join(repo, '.Concerto', 'memory', 'live.json');
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    return { repo, updatedAt: raw?.updatedAt ?? '', inFlight: Array.isArray(raw?.inFlight) ? raw.inFlight : [] };
  } catch (e) {
    const code = e?.code === 'ENOENT' ? 'NO_LIVE_JSON' : 'LIVE_UNREADABLE';
    return { repo, error: code, detail: `${code === 'NO_LIVE_JSON' ? '缺' : '读不出'} .Concerto/memory/live.json` };
  }
}

function readGit(repo, issue) {
  // null = git 读不出（非 git 目录 / 超时 / git 缺失）：交给 probeFacts 判 GIT_UNVERIFIED，不当「干净」
  const porcelain = gitOut(repo, ['status', '--porcelain']);
  const out = { repo, porcelain };
  const mc = String(issue?.mergeCommit ?? '');
  if (mc) {
    // 只有退出码能判祖先：0 = 是祖先，1 = 不是，其它 = 判不了（按否处理，detail 会写「未判」前的事实在 script 层）
    try {
      execFileSync('git', ['-C', repo, 'merge-base', '--is-ancestor', mc, 'HEAD'], { stdio: 'ignore', timeout: DEFAULT_TIMEOUT_MS });
      out.isAncestor = true;
    } catch (e) {
      out.isAncestor = e?.status === 1 ? false : undefined;
    }
  }
  const wt = String(issue?.worktree ?? '');
  if (wt) {
    const head = gitOut(wt, ['log', '-1', '--format=%H']);
    if (head) out.copyHead = head;
  }
  return out;
}

function readPkgVersion() {
  try {
    return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version ?? '未知';
  } catch {
    return '未知';
  }
}

/**
 * 跑一次探针（零写盘）。返回 { facts, meta }；meta 给 renderEvidence 用。
 * fetchImpl / now 可注入（测试与 demo 用）。
 */
export async function probeLive(opts = {}) {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const repo = resolve(opts.repo || process.cwd());
  const now = Number(opts.now ?? Date.now());
  const timeoutMs = Number(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  const bases = stateBases({ stateBase: opts.stateBase ?? '', env });
  const candidates = [];
  let state = { ok: false, code: 'NO_HOST' };
  for (const base of bases) {
    const r = await fetchState(base, { fetchImpl, timeoutMs, dir: repo });
    if (r.ok) {
      candidates.push({ base, code: 'OK' });
      state = { ...r, candidates };
      break;
    }
    candidates.push({ base, code: r.code });
    state = { ok: false, code: r.code, status: r.status };
  }
  if (!state.ok) state = { ...state, candidates };

  const repoDirs = state.ok && Array.isArray(state.repos) && state.repos.length > 0
    ? state.repos.map((r) => resolve(String(r.dir ?? ''))).filter(Boolean)
    : [repo];

  const ledgers = repoDirs.map((dir) => ({ repo: dir, ledger: readLedger(dir) }));
  const lives = repoDirs.map((dir) => readLive(dir));

  let targetIssue = null;
  if (opts.issue != null && String(opts.issue).trim() !== '') {
    for (const item of ledgers) {
      const hit = (item.ledger.issues ?? []).find((i) => String(i.id) === String(opts.issue).trim());
      if (hit) { targetIssue = hit; break; }
    }
  }
  const gits = repoDirs.map((dir) => readGit(dir, targetIssue));

  let stateMd = '';
  if (opts.rotate) {
    for (const dir of repoDirs) {
      try {
        stateMd = readFileSync(join(dir, '.Concerto', 'memory', 'roles', 'director', 'state.md'), 'utf8');
        if (stateMd) break;
      } catch { /* 没有就算了：rotate 步骤会如实报空 */ }
    }
  }

  const facts = probeFacts({
    state,
    issues: ledgers,
    live: lives,
    git: gits,
    tombstones: ledgers.map((l) => ({ repo: l.repo, entries: l.ledger.tombstones ?? [] })),
    now,
    opts: {
      requireHost: Boolean(opts.requireHost),
      ops: Array.isArray(opts.ops) ? opts.ops : OPS,
      issue: opts.issue,
      expect: opts.expect,
      rotate: Boolean(opts.rotate),
      stateMd,
      staleMs: STALE_MS,
      allowDrift: Boolean(opts.allowDrift),
    },
  });

  const trunk = gitOut(repo, ['rev-parse', '--short', 'HEAD']) ?? '';
  const meta = {
    trunk,
    pluginVersion: readPkgVersion(),
    dshVersion: env.DSH_VERSION ? String(env.DSH_VERSION) : '未知',
    generatedAt: new Date(now).toISOString(),
    date: new Date(now).toISOString().slice(0, 10),
    root: repo,
  };
  return { facts, meta };
}

function printFacts({ facts, meta }, json) {
  if (json) {
    console.log(JSON.stringify({ ...facts, meta }, null, 2));
    return;
  }
  for (const s of facts.steps) {
    console.log(`${s.ok ? 'PASS' : 'FAIL'} ${s.id} · ${s.code}${s.fact ? ` · ${s.fact}` : ''}${s.detail ? ` · ${s.detail}` : ''}`);
  }
  if (facts.repos.length) {
    console.log(`repos: ${facts.repos.map((r) => `${r.repo}(${r.count}/${r.code})`).join(', ')}`);
  }
  console.log(`verdict: ${facts.verdict}${meta?.trunk ? `（主干 ${meta.trunk}）` : ''}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.cmd === 'help') {
    console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 18).join('\n'));
    return;
  }
  const runOpts = {
    repo: opts.repo || process.cwd(),
    stateBase: opts.stateBase,
    issue: opts.issue,
    expect: opts.expect,
    rotate: opts.rotate,
    requireHost: opts.requireHost,
    timeoutMs: opts.timeoutMs,
  };

  if (opts.cmd === 'verify') {
    const file = opts.file || opts.out;
    if (!file) throw new Error('verify 需要证据文件路径');
    const text = readFileSync(resolve(file), 'utf8');
    const parsed = parseEvidence(text);
    const repo = resolve(opts.repo || process.cwd());
    const ledger = readLedger(repo);
    const trunk = parsed.header.trunk || '';
    let ahead = 0;
    if (trunk) {
      const out = gitOut(repo, ['rev-list', '--count', `${trunk}..HEAD`]);
      ahead = out != null && /^\d+$/.test(out) ? Number(out) : 1;
    }
    // 设计 §3.1：重读/重算机器事实，与证据文件里的机器段逐项核对
    const chain = WRITE_CHAIN.filter((id) => parsed.steps.some((s) => s.id === id));
    const issue = opts.issue || parsed.claims[0]?.issue || '';
    const fresh = await probeLive({
      repo,
      stateBase: opts.stateBase,
      issue,
      expect: chain.length ? chain[chain.length - 1] : 'merge',
      rotate: chain.includes('rotate'),
      timeoutMs: opts.timeoutMs,
    });
    const verdict = verifyEvidence({
      text,
      issues: ledger.issues ?? [],
      now: Date.now(),
      maxAgeMs: opts.maxAgeMs,
      commitsAhead: ahead,
      facts: fresh.facts,
    });
    printVerdict(verdict, parsed);
    process.exitCode = verdict.verdict === 'PASS' ? 0 : 1;
    return;
  }

  let result = await probeLive(runOpts);
  if (opts.waitMs > 0) {
    const deadline = Date.now() + opts.waitMs;
    while (result.facts.verdict === 'FAIL' && Date.now() < deadline) {
      await sleep(5000);
      result = await probeLive({ ...runOpts, now: Date.now() });
    }
    if (result.facts.verdict === 'FAIL') {
      const lastFail = result.facts.steps.find((s) => !s.ok) ?? { id: 'unknown', fact: '', detail: '' };
      console.log(`TIMEOUT ${lastFail.id} · ${lastFail.code} · ${lastFail.fact || lastFail.detail}`);
    }
  }

  printFacts(result, opts.json);

  if (opts.cmd === 'write') {
    const outFile = resolve(opts.out || join('docs', 'live-proof', `${result.meta.date}.md`));
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, renderEvidence(result.facts, result.meta));
    console.log(`已写证据草稿：${relative(process.cwd(), outFile)}（写链段待人填；verify 不认空段）`);
    return;
  }
  const ok = result.facts.verdict === 'PASS' || result.facts.verdict === 'SKIP_NO_HOST';
  process.exitCode = ok ? 0 : 1;
}

function printVerdict(verdict, parsed) {
  console.log(`verify: ${verdict.verdict} · ${verdict.code}${verdict.detail ? ` · ${verdict.detail}` : ''}`);
  if (parsed?.header?.trunk) console.log(`  证据主干：${parsed.header.trunk}，写链记录 ${parsed.claims.length} 条`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`live-proof 失败：${String(e?.message ?? e)}`);
    process.exitCode = 1;
  });
}
