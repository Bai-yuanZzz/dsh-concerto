/**
 * concerto / concerto-knowledge-loop —— 问题解决闭环（§8.4 / §9 步骤4）：统一检索、负结果缓存、
 * 命中/失败反馈、外部搜索权限适配。
 *
 * 唯一检索顺序：
 *   未过期 negative（命中即排除）→ 仓库 verified 公开知识库（docs/knowledge）
 *   → 仓库 canonical（docs/ADR、docs/constraints.md、rules 快照）
 *   → 本地私有记忆（只认可验证记录支撑的 verified；记忆块/历史事件）
 *   → 无命中给 degraded:'no-index-coverage' + 同义词/标签建议。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import { privateRootOf } from './concerto-private-root.js';
import {
  readKnowledge, writeStore, withWriteLock, normalizeRepo, normalizeTags, intersects, isReviewOverdue,
} from './concerto-knowledge-store.js';
import { normalizeEnv, normalizeFingerprint, tokenSet } from './concerto-knowledge-store.js';
import { validateVerifyRefs, verifyTargetHash } from './concerto-verify-records.js';
import {
  readPublicKB, previewSensitive, hashText, checkAdrRefs, ADR_DIR, defaultRepoName,
} from './concerto-public-kb.js';
import { appendKnowledgeEvent } from './concerto-knowledge-events.js';
import { queryMemoryBlocks, queryMemoryBlocksMulti, resolveSemanticConfig } from './memory-blocks-read.js';
import { queryEvents } from './concerto-memory-events.js';
import { normalizeMode } from './memory-blocks.js';
import { resolveEmbedderConfig, embed as embedText, embedBatch as embedBatchText, cosine, redactSecret } from './embedder.js';
import { syncKnowledgeVectors } from './knowledge-vector.js';

export const NEGATIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const NEGATIVE_DEFAULT_INDEX_VERSION = 'v1';
export const SEARCH_LAYER_ORDER = ['negative-cache', 'repo-kb', 'repo-canonical', 'private', 'private-memory'];

const SYNONYMS = [
  [['merge', 'conflict'], ['合并冲突', '冲突']],
  [['test', 'spec'], ['测试', '用例']],
  [['build'], ['构建', '编译']],
  [['verify', 'validate'], ['验证', '校验']],
  [['env', 'environment'], ['环境', '沙箱']],
  [['state', 'status'], ['状态', '台账']],
];

function queryTerms(q) {
  return [...new Set(String(q ?? '').toLowerCase().split(/[\s,，;；、|]+/).map((t) => t.trim()).filter(Boolean))];
}

function fieldText(item) {
  return [
    item?.rule, item?.detail, item?.title,
    item?.problem?.symptom, item?.problem?.errorSignature, item?.problem?.rootCause, item?.problem?.solution,
    ...(Array.isArray(item?.tags) ? item.tags : []),
  ].filter(Boolean).join(' ');
}

function termScore(text, terms) {
  const s = String(text ?? '').toLowerCase();
  let score = 0;
  for (const t of terms) if (s.includes(t)) score += 1;
  return score;
}

/** 词集精确重合：至少一个长度 ≥2 的公共片段（中文二元组 / 英文整词），不做子串包含。 */
function sharedToken(a, b) {
  const ta = tokenSet(String(a ?? '').toLowerCase());
  const tb = tokenSet(String(b ?? '').toLowerCase());
  for (const t of ta) if ([...t].length >= 2 && tb.has(t)) return true;
  return false;
}

/** fingerprint 精确比较：字符串按整值/字段值全等；对象按规范化后全等（禁止 JSON 子串 includes）。 */
function fingerprintExact(have, fp) {
  const want = normalizeFingerprint(fp);
  if (!want) return true;
  const got = normalizeFingerprint(have);
  if (!got) return false;
  if (typeof want === 'string') {
    if (typeof got === 'string') return got === want;
    return Object.values(got).includes(want);
  }
  if (typeof got === 'string') return false;
  return JSON.stringify(got) === JSON.stringify(want);
}

function normDir(p) {
  return String(p ?? '').trim().toLowerCase().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/** 路径作用域匹配：条目声明了 folders 就必须落在查询的路径/目录提示内；没声明不收窄。 */
function scopeFolderMatches(scopedFolders, opts) {
  const folders = normalizeTags(scopedFolders).map(normDir).filter(Boolean);
  if (!folders.length) return true;
  const hints = [opts.path, ...(Array.isArray(opts.folders) ? opts.folders : [])].map(normDir).filter(Boolean);
  if (!hints.length) return false;
  return folders.some((f) => hints.some((h) => h === f || h.startsWith(`${f}/`) || f.startsWith(`${h}/`)));
}

/** 角色作用域匹配：条目声明了 roles 就必须与查询角色相交；没声明不收窄。 */
function scopeRoleMatches(scopedRoles, opts) {
  const roles = normalizeTags(scopedRoles).map((r) => r.toLowerCase());
  if (!roles.length) return true;
  const want = [...(Array.isArray(opts.roles) ? opts.roles : []), opts.role]
    .map((r) => String(r ?? '').trim().toLowerCase()).filter(Boolean);
  if (!want.length) return false;
  return roles.some((r) => want.includes(r));
}

/** level 过滤（§8.4）：workspace/session 只在显式同层查询时可见；repo/factory/未声明不限。 */
function scopeLevelMatches(level, opts) {
  if (level !== 'workspace' && level !== 'session') return true;
  return String(opts.level ?? '').trim() === level;
}

/** 负结果作用域匹配：repos / tags / folders 声明的范围都要对得上，没声明就不收窄。 */
function negativeScopeMatches(negative, opts, wantedRepos) {
  const scope = negative?.scope && typeof negative.scope === 'object' ? negative.scope : {};
  const negRepos = normalizeTags(scope.repos).map(normalizeRepo).filter(Boolean);
  if (negRepos.length && !intersects(negRepos, wantedRepos)) return false;
  const negTags = normalizeTags(scope.tags).map((t) => t.toLowerCase());
  if (negTags.length) {
    const wantTags = normalizeTags(opts.tags).map((t) => t.toLowerCase());
    if (!wantTags.length || !intersects(negTags, wantTags)) return false;
  }
  const negFolders = normalizeTags(scope.folders).map(normDir).filter(Boolean);
  if (negFolders.length) {
    const hints = [opts.path, ...(Array.isArray(opts.folders) ? opts.folders : [])].map(normDir).filter(Boolean);
    if (!hints.length) return false;
    const hit = negFolders.some((f) => hints.some((h) => h === f || h.startsWith(`${f}/`) || f.startsWith(`${h}/`)));
    if (!hit) return false;
  }
  return true;
}

function envMismatch(itemEnv, currentEnv) {
  if (!itemEnv || typeof itemEnv !== 'object' || !currentEnv || typeof currentEnv !== 'object') return [];
  const bad = [];
  for (const k of ['os', 'runtime', 'sandbox', 'network']) {
    const a = String(itemEnv[k] ?? '').trim();
    const b = String(currentEnv[k] ?? '').trim();
    if (a && b && a.toLowerCase() !== b.toLowerCase()) bad.push(k);
  }
  const va = itemEnv.versions && typeof itemEnv.versions === 'object' ? itemEnv.versions : null;
  const vb = currentEnv.versions && typeof currentEnv.versions === 'object' ? currentEnv.versions : null;
  if (va && vb) {
    for (const k of Object.keys(va)) {
      const a = String(va[k] ?? '').trim();
      const b = String(vb[k] ?? '').trim();
      if (a && b && a !== b) bad.push(`versions.${k}`);
    }
  }
  return bad;
}

export { defaultRepoName };

function proposedRepos(root, repos) {
  const explicit = (Array.isArray(repos) ? repos : (repos ? [repos] : [])).map(normalizeRepo).filter(Boolean);
  return explicit.length ? explicit : [normalizeRepo(defaultRepoName(root))].filter(Boolean);
}

function deterministicMatch(item, opts, tagsOf) {
  const fp = opts.fingerprint;
  if (fp !== undefined && fp !== null && String(fp).trim() !== '') {
    if (!fingerprintExact(item?.fingerprint, fp)) return false;
  }
  const issue = String(opts.issue ?? '').trim();
  if (issue) {
    const keys = Array.isArray(item?.sourceKeys) ? item.sourceKeys : [];
    const src = Array.isArray(item?.source) ? item.source : [];
    const hitKey = keys.some((k) => String(k).endsWith(`#${issue}`));
    const hitSrc = src.some((s) => String(s?.issue ?? '') === issue);
    if (!hitKey && !hitSrc) return false;
  }
  const pathHint = String(opts.path ?? '').trim().toLowerCase();
  if (pathHint) {
    const repos = (Array.isArray(item?.repos) ? item.repos : []).map((r) => String(r).toLowerCase());
    const hay = fieldText(item).toLowerCase();
    const scopedFolders = (Array.isArray(item?.scope?.folders) ? item.scope.folders : []).map(normDir).filter(Boolean);
    const folderHit = scopedFolders.some((f) => pathHint === f || pathHint.startsWith(`${f}/`));
    if (!repos.some((r) => pathHint.includes(r) || r.includes(pathHint)) && !hay.includes(pathHint) && !folderHit) return false;
  }
  const wantTags = normalizeTags(opts.tags);
  if (wantTags.length) {
    if (!intersects(tagsOf(item), wantTags)) return false;
  }
  return true;
}

function buildSuggestions(terms, store, kb) {
  const out = [];
  const joined = terms.join(' ');
  for (const [keys, cn] of SYNONYMS) {
    if (keys.some((k) => joined.includes(k))) out.push(...cn);
  }
  for (const t of terms) {
    if (t.length < 2) continue;
    for (const it of store.items) {
      for (const tag of (Array.isArray(it.tags) ? it.tags : [])) {
        if (String(tag).toLowerCase().includes(t)) out.push(tag);
      }
    }
    for (const { entry } of kb.entries) {
      for (const tag of entry.tags) if (tag.toLowerCase().includes(t)) out.push(tag);
    }
  }
  if (!out.length) out.push(terms.length ? '补充同义词，或改用 fingerprint/issue/path/tag 精确定位' : '给 query、fingerprint、issue、path 或 tag 之一以检索');
  return [...new Set(out)].slice(0, 8);
}

function readRules(root) {
  const file = join(privateRootOf(root), '.Concerto', 'memory', 'rules.json');
  if (!existsSync(file)) return [];
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const list = Array.isArray(data) ? data : (Array.isArray(data?.rules) ? data.rules : []);
    return list.map((r) => (typeof r === 'string' ? r : r?.text ?? '')).filter(Boolean);
  } catch { return []; }
}

/**
 * 统一检索入口（§8.4）。
 * mode：#342 知识层多模式检索——lexical（缺省，与旧行为逐字一致、零 embedding 调用）/
 * semantic / hybrid；未知 mode 显式抛 INVALID_MODE。非 lexical 返回额外带
 * modeRequested/modeUsed/modeDegraded（不改写 degraded 的覆盖度语义）。
 * @returns {Promise<{excluded:boolean,hits:object[],layers:string[],degraded:string,suggestions:string[],warnings:object[],negatives:object[],repo:string}>}
 */
export async function retrieveKnowledge(root, opts = {}) {
  // 选项入口统一归一：空/空白 fingerprint/issue/path 视为未提供，避免确定性过滤口径分叉。
  opts = {
    ...opts,
    fingerprint: opts.fingerprint === undefined || opts.fingerprint === null || String(opts.fingerprint).trim() === '' ? undefined : opts.fingerprint,
    issue: String(opts.issue ?? '').trim() === '' ? undefined : opts.issue,
    path: String(opts.path ?? '').trim() === '' ? undefined : opts.path,
  };
  const modeRequested = normalizeMode(opts.mode);
  const nonLexical = modeRequested !== 'lexical';
  const query = String(opts.query ?? '').trim();
  const terms = queryTerms(query);
  const wantedRepos = proposedRepos(root, opts.repos);
  const currentEnv = opts.env && typeof opts.env === 'object' ? opts.env : null;
  const includeDraft = opts.includeDraft === true;
  const limit = Number.isFinite(Number(opts.limit)) && Number(opts.limit) > 0 ? Number(opts.limit) : 20;
  const base = privateRootOf(root);
  const store = await readKnowledge(base);
  const kb = readPublicKB(root);
  const warnings = [];
  const layers = ['negative-cache'];
  const now = Date.now();

  // 0. 负结果缓存：未过期且匹配 → 直接排除并带证据；过期的记 warning 后继续。
  const activeNegatives = [];
  for (const it of store.items) {
    if (!it.negative || typeof it.negative !== 'object') continue;
    const nq = String(it.negative.query ?? '').toLowerCase();
    // 词集/边界匹配（与 verifyKnowledge 作废口径共用 sharedToken）：不做双向子串包含，
    // 极短 query（如单字）不会命中无关旧负缓存。
    if (nq && (!query || !sharedToken(query, nq))) continue;
    if (!negativeScopeMatches(it.negative, opts, wantedRepos)) continue;
    // 只有与本次 query/scope 相关的过期负结果才告警，无关查询不被旧缓存污染。
    const exp = Date.parse(it.negative.expiresAt ?? '');
    if (!Number.isFinite(exp) || exp <= now) {
      warnings.push({ code: 'negative-expired', id: it.id });
      continue;
    }
    activeNegatives.push({
      id: it.id, query: it.negative.query ?? '', evidence: it.negative.evidence ?? '',
      expiresAt: it.negative.expiresAt, indexVersion: it.negative.indexVersion ?? '',
    });
  }
  if (activeNegatives.length) {
    const out = {
      excluded: true, hits: [], layers, degraded: '', suggestions: [],
      warnings, negatives: activeNegatives, repo: wantedRepos[0],
    };
    if (nonLexical) {
      out.modeRequested = modeRequested;
      // 负结果短路时没有生成任何向量，如实记为 lexical 并说明降级原因。
      out.modeUsed = 'lexical';
      out.modeDegraded = '负结果缓存命中，未生成语义向量';
    }
    return out;
  }

  const hits = [];
  const candidates = [];
  const preselected = [];
  const skipIds = new Set();
  const seenWarn = new Set();
  const warn = (code, id, extra = '') => {
    const key = `${code}:${id}`;
    if (seenWarn.has(key)) return;
    seenWarn.add(key);
    warnings.push({ code, id, ...(extra ? { msg: extra } : {}) });
  };
  // readPublicKB 的解析失败文件/快照错误不会进入 entries，也必须作为检索告警暴露。
  for (const err of kb.errors ?? []) {
    const p = String(err.path ?? '');
    const id = basename(p).replace(/\.md$/i, '') || 'public-kb';
    warn('invalid-public-entry', id, [err.code, err.msg].filter(Boolean).join(': '));
  }

  // #342 语义模式初始化：先校验配置并取一次查询向量；任何失败都显式降级 lexical 并脱敏。
  let useSemantic = nonLexical;
  let modeUsed = modeRequested;
  let modeDegraded = '';
  let semanticRuntime = null;
  const degrade = (reason) => {
    const clean = redactSecret(reason, semanticRuntime?.config?.apiKey ?? '').trim() || 'semantic unavailable';
    modeUsed = 'lexical';
    modeDegraded = clean;
    useSemantic = false;
    warnings.push({ code: 'semantic-degraded', msg: `模式 ${modeRequested} 降级为 lexical：${clean}` });
  };
  const collect = (hit, text, extra = {}) => {
    const key = candidateKeyOf(hit, text);
    candidates.push({
      hit,
      text: String(text ?? ''),
      lexInclude: extra.lexInclude !== false,
      lexScore: Number.isFinite(Number(extra.lexScore)) ? Number(extra.lexScore) : 0,
      deterministic: extra.deterministic === true,
      cacheKey: key,
    });
  };
  if (useSemantic) {
    try {
      const embedEnv = semanticEmbedEnv(opts);
      const config = resolveEmbedderConfig(opts.embedConfig ?? opts.embedderConfig ?? {}, embedEnv);
      semanticRuntime = { config, embedEnv };
    } catch (err) {
      semanticRuntime = { config: null };
      degrade(`embedding 配置不可用：${reasonOf(err)}`);
    }
    if (useSemantic) {
      if (!semanticRuntime.config.enabled) degrade('embedding provider=none（已关闭）');
      else if (!query) degrade('查询没有文本，无法生成语义向量');
      else {
        const inject = opts.embedder && typeof opts.embedder === 'object' ? opts.embedder : {};
        const embedFn = typeof opts.embedQuery === 'function' ? opts.embedQuery
          : (typeof inject.embed === 'function' ? inject.embed : embedText);
        const embedBatchFn = typeof opts.embedBatch === 'function' ? opts.embedBatch
          : (typeof inject.embedBatch === 'function' ? inject.embedBatch : embedBatchText);
        const embedOpts = { ...(opts.embedConfig ?? opts.embedderConfig ?? {}), env: semanticRuntime.embedEnv };
        let queryVec;
        try { queryVec = await embedFn(query, embedOpts); } catch (err) { degrade(`语义向量不可用：${reasonOf(err)}`); }
        if (useSemantic) {
          if (!isFiniteVector(queryVec)) degrade('语义向量返回为空或含非法数值');
          else {
            const semCfg = resolveSemanticConfig(opts.semantic, semanticRuntime.embedEnv);
            semanticRuntime = { ...semanticRuntime, queryVec, embedBatchFn, embedOpts, semCfg };
          }
        }
      }
    }
  }
  // 收集阶段是否真的走了语义候选（早降级 lexical 时词面循环直接写 hits）。
  const semanticCollecting = useSemantic;

  // 1. 仓库 verified 公开知识库（repo canonical）。
  layers.push('repo-kb');
  for (const { entry, hash, path, body, adrStale, valid, errors } of kb.entries) {
    if (!entry.scope.repos.length || !entry.scope.repos.some((r) => wantedRepos.includes(r))) continue;
    if (!scopeFolderMatches(entry.scope.folders, opts)) continue;
    if (!valid) {
      const reason = (errors ?? []).map((x) => x.code).join(',') || 'INVALID_ENTRY';
      warn('invalid-public-entry', entry.id, reason);
      continue;
    }
    if (entry.status === 'draft') { if (includeDraft) { /* 显式展示 */ } else continue; }
    if (entry.status === 'stale') { warn('stale', entry.id, '公开条目已是 stale'); continue; }
    if (isReviewOverdue(entry)) { warn('review-overdue', entry.id, `复核时间已过: ${entry.reviewAfter}`); continue; }
    const adrBad = Array.isArray(adrStale) ? adrStale : checkAdrRefs(root, entry);
    if (adrBad.length) { warn('stale', entry.id, `ADR 引用失效: ${adrBad.map((b) => b.id).join(',')}`); continue; }
    const matchView = { fingerprint: entry.fingerprint, sourceKeys: entry.sourceIssues.map((x) => `#${x}`), source: entry.sourceIssues.map((x) => ({ issue: x })), repos: entry.scope.repos, scope: { folders: entry.scope.folders }, tags: entry.tags, rule: [entry.title, ...entry.symptoms, entry.cause, entry.solution].join(' ') };
    if (!deterministicMatch(matchView, opts, (x) => x.tags)) continue;
    const hay = [entry.title, ...entry.symptoms, entry.cause, entry.solution, ...entry.tags].join(' ');
    const score = termScore(hay, terms);
    const det = hasDeterministicOpt(opts);
    const lexInclude = !(terms.length && !score && !det);
    const em = envMismatch(entry.scope.env, currentEnv);
    if (em.length) { warn('env-mismatch', entry.id, `环境不匹配: ${em.join(',')}`); continue; }
    const hit = {
      layer: 'repo-kb', kind: 'entry', id: entry.id, title: entry.title, hash,
      path: path.replace(/\\/g, '/'), preview: previewSensitive(body || [entry.title, ...entry.symptoms, entry.cause, entry.solution].join(' ')),
      status: entry.status, score: score + (det ? 10 : 0), source: 'repo',
    };
    if (useSemantic) {
      collect(hit, hay, { lexInclude, lexScore: score, deterministic: det });
      continue;
    }
    if (!lexInclude) continue;
    skipIds.add(entry.id);
    hits.push(hit);
  }
  layers.push('repo-canonical');
  // 2a. docs/ADR 原文（id+hash 引用）。
  if (Array.isArray(kb.adrDocs) && (terms.length || useSemantic)) {
    for (const doc of kb.adrDocs) {
      const f = String(doc.name ?? '');
      const l = f.toLowerCase();
      if (!l.endsWith('.md') || l === 'readme.md' || l === 'template.md') continue;
      const text = String(doc.text ?? '');
      const score = termScore(text, terms);
      const hit = {
        layer: 'repo-canonical', kind: 'adr', id: f.replace(/\.md$/i, ''), title: f,
        hash: doc.hash ?? hashText(text), path: `${ADR_DIR.replace(/\\/g, '/')}/${f}`, preview: previewSensitive(text), score, source: 'repo',
      };
      if (useSemantic) collect(hit, text, { lexInclude: score > 0, lexScore: score });
      else if (score) hits.push(hit);
    }
  }
  // 2b. 判据文件快照（docs/constraints.md 命中行）。
  const constraintsFile = join(resolve(root), 'docs', 'constraints.md');
  if (existsSync(constraintsFile) && (terms.length || useSemantic)) {
    try {
      const lines = readFileSync(constraintsFile, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        const lexScore = termScore(line, terms);
        if (useSemantic) {
          if (!line.trim()) continue;
          collect({
            layer: 'repo-canonical', kind: 'constraint', id: 'docs/constraints.md', title: '判据快照',
            hash: hashText(line), path: 'docs/constraints.md', preview: previewSensitive(line), score: 1, source: 'repo',
          }, line, { lexInclude: lexScore > 0, lexScore });
          continue;
        }
        if (!lexScore) continue;
        hits.push({
          layer: 'repo-canonical', kind: 'constraint', id: 'docs/constraints.md', title: '判据快照',
          hash: hashText(line), path: 'docs/constraints.md', preview: previewSensitive(line), score: 1, source: 'repo',
        });
        if (hits.filter((h) => h.kind === 'constraint').length >= 3) break;
      }
    } catch { /* ignore */ }
  }
  // 2c. 当前 rules 快照。
  if (terms.length || useSemantic) {
    for (const text of readRules(root)) {
      const score = termScore(text, terms);
      const hit = {
        layer: 'repo-canonical', kind: 'rule', id: `rule:${hashText(text)}`, title: '规则快照',
        hash: hashText(text), path: '.Concerto/memory/rules.json', preview: previewSensitive(text), score, source: 'rules',
      };
      if (useSemantic) collect(hit, text, { lexInclude: score > 0, lexScore: score });
      else if (score) hits.push(hit);
    }
  }

  // 3. 本地私有记忆（只有 verified + 有效 VerifyRecord 才召回；draft 仅显式展示）。
  layers.push('private');
  for (const it of store.items) {
    if (it.negative) continue;
    // 只有本层真正命中（已进 skipIds）的公开条目才压掉同 id 本地条目；
    // invalid / draft / stale / 非本仓的公开文件不构成命中，不能抹掉本地 verified 条目。
    if (!useSemantic && skipIds.has(it.id)) continue;
    if (!scopeLevelMatches(it.level, opts)) continue;
    if (!scopeFolderMatches(it.scope?.folders, opts)) continue;
    if (!scopeRoleMatches(it.scope?.roles, opts)) continue;
    if (it.status === 'draft') { if (!includeDraft) continue; } else if (it.status !== 'verified') continue;
    if (it.status === 'verified') {
      const v = validateVerifyRefs(base, it.verifyRefs, { id: it.id, hash: verifyTargetHash(it) });
      if (!v.ok) { warn('missing-verify-record', it.id, v.reason); continue; }
    }
    if (it.status !== 'draft' && isReviewOverdue(it)) { warn('review-overdue', it.id, `复核时间已过: ${it.reviewAfter}`); continue; }
    const itemRepos = (Array.isArray(it.repos) ? it.repos : []).map(normalizeRepo).filter(Boolean);
    const scopeRepos = (Array.isArray(it.scope?.repos) ? it.scope.repos : []).map(normalizeRepo).filter(Boolean);
    const repoAllowed = (list) => !list.length || ints(list, wantedRepos)
      || (opts.crossProject === true && it.shareable === true);
    if (!repoAllowed(itemRepos) || !repoAllowed(scopeRepos)) continue;
    if (!deterministicMatch(it, opts, (x) => normalizeTags(x.tags))) continue;
    const score = termScore(fieldText(it), terms);
    const det = hasDeterministicOpt(opts);
    const lexInclude = !(terms.length && !score && !det);
    const em = [...new Set([
      ...envMismatch(normalizeEnv(it.env ?? it.problem?.env), currentEnv),
      ...envMismatch(it.scope?.env, currentEnv),
    ])];
    if (em.length) { warn('env-mismatch', it.id, `环境不匹配: ${em.join(',')}`); continue; }
    const hit = {
      layer: 'private', kind: it.kind ?? 'knowledge', id: it.id, title: it.rule,
      hash: hashText(JSON.stringify([it.rule, it.detail, it.verifyRefs ?? []])),
      preview: previewSensitive([it.rule, it.detail, it.problem?.rootCause, it.problem?.solution].filter(Boolean).join(' ')),
      status: it.status, score: score + (det ? 10 : 0), source: 'private', draft: it.status === 'draft',
    };
    if (useSemantic) collect(hit, fieldText(it), { lexInclude, lexScore: score, deterministic: det });
    else if (lexInclude) hits.push(hit);
  }

  // 4. 记忆块 / 历史事件 / 历史单台账报告（私有层内；只读，不因缺索引而失败）。
  layers.push('private-memory');
  if (opts.includeMemory !== false && (terms.length || useSemantic || String(opts.issue ?? '').trim())) {
    if (terms.length || useSemantic) {
      try {
        // 语义/hybrid：记忆块走同一多模式召回（复用知识层查询向量，不二次嵌入）；降级时其内部回退 lexical。
        const blocks = useSemantic
          ? await queryMemoryBlocksMulti(root, { q: query, limit: 3, mode: modeRequested }, {
            env: semanticRuntime.embedEnv,
            embedConfig: opts.embedConfig ?? opts.embedderConfig,
            embedder: opts.embedder,
            embedQuery: opts.embedQuery,
            embedBatch: opts.embedBatch,
            semantic: opts.semantic,
            queryVector: semanticRuntime.queryVec,
          })
          : queryMemoryBlocks(root, { q: query, limit: 3 });
        if (useSemantic) {
          const apiKey = semanticRuntime?.config?.apiKey ?? '';
          for (const w of (Array.isArray(blocks?.warnings) ? blocks.warnings : [])) {
            warnings.push({ code: 'memory-block-warning', msg: redactSecret(String(w), apiKey) });
          }
          if (blocks && blocks.modeUsed === 'lexical') {
            const why = blocks.degraded ? `：${redactSecret(String(blocks.degraded), apiKey)}` : '';
            warnings.push({ code: 'memory-block-degraded', msg: `记忆块召回从 ${modeRequested} 降级为 lexical${why}` });
          }
        }
        for (const h of (blocks?.hits ?? []).slice(0, 3)) {
          const hit = {
            layer: 'private-memory', kind: 'block', id: `block:${h.seq}`, title: '记忆块',
            preview: previewSensitive(h.preview ?? ''), seq: h.seq, score: 1, source: 'memory',
          };
          // 块层已按块正文/多模式选出命中：语义路径作为预选命中直接并入，不再用 ≤200 字 preview 二次打分。
          if (useSemantic) preselected.push(hit);
          else hits.push(hit);
        }
      } catch { /* 块索引不可用不阻塞 */ }
      try {
        const events = queryEvents(root, { text: query, limit: 3 });
        for (const ev of (Array.isArray(events) ? events : []).slice(0, 3)) {
          const preview = previewSensitive(ev.text ?? ev.summary ?? ev.preview ?? '');
          if (!preview) continue;
          const hit = {
            layer: 'private-memory', kind: 'event', id: `event:${ev.seq ?? ev.ts ?? hashText(preview)}`, title: '历史事件',
            preview, score: 1, source: 'memory',
          };
          if (useSemantic) collect(hit, preview, { lexInclude: true, lexScore: 1 });
          else hits.push(hit);
        }
      } catch { /* 事件层不可用不阻塞 */ }
    }
    // 历史单 / 台账报告（.Concerto/issues 的 report 字段；只读，坏文件跳过）。
    try {
      const wantIssue = String(opts.issue ?? '').trim();
      let count = 0;
      for (const row of readIssueRecords(root)) {
        const issueMatch = !!wantIssue && String(row.id) === wantIssue;
        const report = String(row.report ?? '').trim();
        if (!report) continue;
        const hay = [row.title, report].filter(Boolean).join(' ');
        const score = termScore(hay, terms);
        const preview = previewSensitive(report);
        if (!preview) continue;
        const hit = {
          layer: 'private-memory', kind: 'issue', id: `issue:${row.id}`,
          title: `历史单 #${row.id}${row.title ? ` ${row.title}` : ''}`,
          preview, score: score || 1, source: 'ledger',
        };
        if (useSemantic) {
          // 语义/hybrid 全量收集非空 report 作为候选（不在收集期按词面跳过或截断），
          // 打分后统一按分数取 issue 层最多 3 条。
          collect(hit, hay, { lexInclude: score > 0 || issueMatch, lexScore: score, deterministic: issueMatch });
          continue;
        }
        if (!issueMatch && !score) continue;
        hits.push(hit);
        count += 1;
        if (count >= 3) break;
      }
    } catch { /* 台账不可用不阻塞 */ }
  }

  // 语义/hybrid 打分；任何向量层失败都回到 lexical 口径。
  const order = new Map(SEARCH_LAYER_ORDER.map((n, i) => [n, i]));
  let outHits = null;
  let semanticSuccess = false;
  if (useSemantic) {
    const candList = candidates.filter((c) => c.text.trim());
    let sync = null;
    if (candList.length) {
      try {
        sync = await syncKnowledgeVectors(base, candList.map((c) => ({ key: c.cacheKey, text: c.text })), {
          config: { ...semanticRuntime.config, dim: semanticRuntime.queryVec.length },
          embedBatchFn: semanticRuntime.embedBatchFn,
          embedOpts: semanticRuntime.embedOpts,
          env: semanticRuntime.embedEnv,
          // 只有全量枚举的命名空间才可裁剪（rules/constraints/ADR 每次语义查询都完整收集）。
          prunePrefixes: ['repo-canonical:constraint:', 'repo-canonical:rule:', 'repo-canonical:adr:'],
        });
      } catch (err) {
        degrade(`向量 sidecar 同步失败：${reasonOf(err)}`);
      }
      if (useSemantic) {
        for (const w of (sync?.warnings ?? [])) {
          warnings.push({ code: 'semantic-vector', msg: redactSecret(w, semanticRuntime.config?.apiKey ?? '') });
        }
        // 降级看本次候选集实际可用向量数，不能拿 sidecar 全量 key 数（含跨查询保留的无关 key）冒充覆盖。
        const qLen = semanticRuntime.queryVec.length;
        const usable = candList.filter((c) => {
          const vec = sync?.vectors?.get(c.cacheKey);
          return Array.isArray(vec) && vec.length === qLen;
        }).length;
        if (usable === 0 && (Number(sync?.failed) || 0) > 0) {
          degrade(`没有可用向量（嵌入失败 ${Number(sync?.failed) || 0} 条）`);
        }
      }
    }
    if (useSemantic) {
      semanticSuccess = true;
      const { queryVec, semCfg } = semanticRuntime;
      const scored = [];
      for (const c of candidates) {
        const vec = sync?.vectors?.get(c.cacheKey);
        const sim = vec && vec.length === queryVec.length ? cosine(queryVec, vec) : null;
        let include = false;
        let score = 0;
        if (modeRequested === 'semantic') {
          const semanticHit = sim !== null && sim >= semCfg.minScore;
          // 确定性过滤命中（fingerprint/issue/path/tags）独立于语义分数生效，与 lexical/hybrid 同口径。
          include = semanticHit || c.deterministic;
          score = include ? (semanticHit ? sim : 0) + (c.deterministic ? 10 : 0) : 0;
        } else {
          const lexNorm = terms.length ? Math.min(1, c.lexScore / terms.length) : (c.lexScore > 0 ? 1 : 0);
          const semanticHit = sim !== null && sim >= semCfg.minScore;
          include = c.lexInclude || semanticHit;
          if (include) {
            score = semCfg.lexicalWeight * (c.lexScore > 0 ? lexNorm : 0)
              + semCfg.semanticWeight * (sim !== null && sim > 0 ? sim : 0)
              + (c.deterministic ? 10 : 0);
          }
        }
        if (!include) continue;
        scored.push({ c, hit: { ...c.hit, score: Math.round(score * 1e6) / 1e6 } });
      }
      // 约束快照与历史单与 lexical 同口径各最多 3 条（按分数取）。
      const capByKind = (kind) => {
        const items = scored.filter((x) => x.c.hit.kind === kind)
          .sort((a, b) => (b.hit.score - a.hit.score)
            || String(a.hit.preview).localeCompare(String(b.hit.preview))
            || String(a.c.cacheKey).localeCompare(String(b.c.cacheKey)))
          .slice(0, 3);
        return new Set(items.map((x) => `${x.c.cacheKey}|${x.hit.preview}`));
      };
      const constraintKeys = capByKind('constraint');
      const issueKeys = capByKind('issue');
      let kept = scored.filter((x) => {
        const kind = x.c.hit.kind;
        if (kind !== 'constraint' && kind !== 'issue') return true;
        const key = `${x.c.cacheKey}|${x.hit.preview}`;
        return kind === 'constraint' ? constraintKeys.has(key) : issueKeys.has(key);
      });
      // 公开层压掉同 id 私有层。
      const publicIds = new Set(kept.filter((x) => x.c.hit.layer === 'repo-kb').map((x) => x.c.hit.id));
      kept = kept.filter((x) => !(x.c.hit.layer === 'private' && publicIds.has(x.c.hit.id)));
      for (const id of publicIds) skipIds.add(id);
      outHits = [...kept.map((x) => x.hit), ...preselected];
      // 确定性排序：层顺序 → score 降序 → kind/id/preview。
      outHits.sort((a, b) => (order.get(a.layer) - order.get(b.layer))
        || ((b.score ?? 0) - (a.score ?? 0))
        || String(a.kind ?? '').localeCompare(String(b.kind ?? ''))
        || String(a.id ?? '').localeCompare(String(b.id ?? ''))
        || String(a.preview ?? '').localeCompare(String(b.preview ?? '')));
      outHits = outHits.slice(0, limit);
    }
  }
  if (!semanticSuccess) {
    let rawHits = hits;
    if (nonLexical && semanticCollecting) {
      // 降级 lexical：按 lexical 口径回填命中；公开命中压同 id 私有，约束/历史单各自最多 3 条。
      rawHits = candidates.filter((c) => c.lexInclude).map((c) => c.hit);
      const pubIds = new Set(rawHits.filter((h) => h.layer === 'repo-kb').map((h) => h.id));
      for (const id of pubIds) skipIds.add(id);
      const capped = [];
      let constraintCount = 0;
      let issueCount = 0;
      for (const h of rawHits) {
        if (h.layer === 'private' && pubIds.has(h.id)) continue;
        if (h.kind === 'constraint') { if (constraintCount >= 3) continue; constraintCount += 1; }
        if (h.layer === 'private-memory' && h.kind === 'issue') { if (issueCount >= 3) continue; issueCount += 1; }
        capped.push(h);
      }
      rawHits = [...capped, ...preselected];
    }
    // 排序：层顺序优先，其次 score 降序；总数受 limit 约束（lexical 路径保持原样）。
    rawHits.sort((a, b) => (order.get(a.layer) - order.get(b.layer)) || ((b.score ?? 0) - (a.score ?? 0)));
    outHits = rawHits.slice(0, limit);
  }
  // §8.4：只有 verified（含 repo canonical）命中才算有覆盖；记忆块/事件/草稿不冒充 verified。
  const covered = outHits.some((h) => (
    h.layer === 'repo-canonical'
    || (h.layer === 'repo-kb' && h.status === 'verified')
    || (h.layer === 'private' && h.status === 'verified')
  ));
  const degraded = covered ? '' : 'no-index-coverage';
  const suggestions = degraded ? buildSuggestions(terms, store, kb) : [];
  const result = {
    excluded: false, hits: outHits, layers, degraded, suggestions, warnings, negatives: [], repo: wantedRepos[0], skipIds: [...skipIds],
  };
  if (nonLexical) {
    result.modeRequested = modeRequested;
    result.modeUsed = modeUsed;
    result.modeDegraded = modeDegraded;
  }
  return result;
}

function reasonOf(err) {
  return err && typeof err === 'object' && err.message ? String(err.message) : String(err);
}

function isFiniteVector(vec) {
  return Array.isArray(vec) && vec.length > 0 && vec.every((x) => typeof x === 'number' && Number.isFinite(x));
}

/** 知识层 embedding 环境：显式 opts.embedEnv 优先；opts.env 只在带了 CONCERTO_EMBED_* 时并入（opts.env 本身用于环境过滤）。 */
function semanticEmbedEnv(opts) {
  const base = opts.embedEnv !== undefined ? opts.embedEnv : process.env;
  const envObj = opts.env && typeof opts.env === 'object' ? opts.env : null;
  if (!envObj) return base;
  const hasEmbedKeys = Object.keys(envObj).some((k) => k.startsWith('CONCERTO_EMBED_'));
  if (!hasEmbedKeys) return base;
  return { ...(base || {}), ...envObj };
}

function candidateKeyOf(hit, text) {
  if (hit.kind === 'constraint') return `repo-canonical:constraint:${hashText(String(text ?? ''))}`;
  if (hit.kind === 'rule') return `repo-canonical:rule:${hashText(String(text ?? ''))}`;
  if (hit.kind === 'adr') return `repo-canonical:adr:${hit.id}`;
  if (hit.layer === 'private-memory' && hit.kind === 'block') return `private-memory:block:${hit.seq}`;
  if (hit.layer === 'private-memory' && hit.kind === 'event') return `private-memory:event:${hit.id}`;
  if (hit.layer === 'private-memory' && hit.kind === 'issue') return `private-memory:issue:${hit.id}`;
  return `${hit.layer}:${hit.kind}:${hit.id}`;
}

function ints(a, b) {
  const set = new Set(b);
  return a.some((x) => set.has(x));
}

function hasDeterministicOpt(opts) {
  return opts.fingerprint !== undefined && opts.fingerprint !== null && String(opts.fingerprint).trim() !== ''
    || String(opts.issue ?? '').trim() !== '' || String(opts.path ?? '').trim() !== ''
    || normalizeTags(opts.tags).length > 0;
}

/** 外部搜索生产 fetcher 默认收紧：https only + 无主机白名单即拒绝；可用环境变量放宽。 */
export const EXTERNAL_FETCH_DEFAULTS = {
  timeoutMs: 10000,
  maxBytes: 512 * 1024,
  schemes: ['https:'],
  hosts: [],
};

function envList(name) {
  return String(process.env[name] ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function externalHostAllowed(hostname, hosts) {
  const h = String(hostname ?? '').toLowerCase();
  if (!h) return false;
  return hosts.some((pat) => pat === h || (pat.startsWith('*.') && h.endsWith(pat.slice(1))));
}

async function readResponseTextLimited(resp, maxBytes) {
  const lenHeader = Number(resp?.headers?.get?.('content-length'));
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) throw new Error('EXTERNAL_RESPONSE_TOO_LARGE');
  const body = resp?.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw new Error('EXTERNAL_RESPONSE_TOO_LARGE');
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await resp.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('EXTERNAL_RESPONSE_TOO_LARGE');
  return text;
}

/**
 * 生产外部搜索 fetcher（#331）：带超时（AbortSignal）、响应大小上限、scheme/host 白名单，禁止重定向绕过。
 * 测试可注入 fetchImpl 做离线桩，不发起真实外网请求。
 */
export function createExternalFetcher({
  fetchImpl = globalThis.fetch,
  timeoutMs,
  maxBytes,
  allowedSchemes,
  allowedHosts,
} = {}) {
  const envTimeout = Number(process.env.DSH_CONCERTO_EXTERNAL_TIMEOUT_MS);
  const envMaxBytes = Number(process.env.DSH_CONCERTO_EXTERNAL_MAX_BYTES);
  const t = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs) : (envTimeout > 0 ? envTimeout : EXTERNAL_FETCH_DEFAULTS.timeoutMs);
  const cap = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
    ? Number(maxBytes) : (envMaxBytes > 0 ? envMaxBytes : EXTERNAL_FETCH_DEFAULTS.maxBytes);
  const schemeList = (Array.isArray(allowedSchemes) ? allowedSchemes : envList('DSH_CONCERTO_EXTERNAL_ALLOWED_SCHEMES'))
    .map((s) => String(s).toLowerCase()).filter(Boolean);
  const schemes = schemeList.length ? schemeList : [...EXTERNAL_FETCH_DEFAULTS.schemes];
  const hosts = (Array.isArray(allowedHosts) ? allowedHosts : envList('DSH_CONCERTO_EXTERNAL_ALLOWED_HOSTS'))
    .map((s) => String(s).trim().toLowerCase()).filter(Boolean);
  return async (requested) => {
    const out = [];
    for (const target of requested.targets) {
      let url;
      try { url = new URL(target); } catch { continue; }
      if (requested.query) url.searchParams.set('q', requested.query);
      if (!schemes.includes(url.protocol)) continue;
      if (!externalHostAllowed(url.hostname, hosts)) continue;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(new Error('EXTERNAL_TIMEOUT')), t);
      try {
        const resp = await fetchImpl(url, { method: 'GET', redirect: 'error', signal: ctrl.signal });
        if (!resp || !resp.ok) continue;
        const text = await readResponseTextLimited(resp, cap);
        let data;
        try { data = JSON.parse(text); } catch { out.push({ title: target, url: target, snippet: text.slice(0, 300) }); continue; }
        const list = Array.isArray(data) ? data : (Array.isArray(data?.results) ? data.results : []);
        for (const r of list) out.push(r);
      } catch {
        continue;
      } finally {
        clearTimeout(timer);
      }
    }
    return out;
  };
}

/** 读历史单台账（issues/*.json 优先，回退 issues.json）；只读不写、坏文件跳过。 */
function readIssueRecords(root) {
  const base = privateRootOf(root);
  const dir = join(base, '.Concerto', 'issues');
  const out = [];
  try {
    if (existsSync(dir)) {
      const files = readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort();
      for (const f of files) {
        try {
          const row = JSON.parse(readFileSync(join(dir, f), 'utf8').replace(/^\uFEFF/, ''));
          if (row && typeof row === 'object' && row.id !== undefined) out.push(row);
        } catch { /* 坏实体文件不阻塞检索 */ }
      }
      return out;
    }
    const legacy = join(base, '.Concerto', 'issues.json');
    if (existsSync(legacy)) {
      const data = JSON.parse(readFileSync(legacy, 'utf8').replace(/^\uFEFF/, ''));
      const list = Array.isArray(data) ? data : (Array.isArray(data?.issues) ? data.issues : []);
      for (const row of list) if (row && typeof row === 'object' && row.id !== undefined) out.push(row);
    }
  } catch { /* 台账不可读不阻塞 */ }
  return out;
}

/** 命中/失败反馈回写（§4.2 / §8.4）：hit → hits+1/lastHitAt；fail → failures++/lastFailedAt。 */
export async function recordKnowledgeFeedback(root, id, { outcome = 'hit', now = Date.now() } = {}) {
  const base = privateRootOf(root);
  const targetId = String(id ?? '').trim();
  if (!targetId) return { ok: false, code: 'KNOWLEDGE_NOT_FOUND', item: null };
  const at = new Date(now).toISOString();
  const hit = outcome !== 'fail';
  const res = await withWriteLock(base, async () => {
    const store = await readKnowledge(base);
    const item = store.items.find((it) => it.id === targetId);
    if (!item) return null;
    const fb = item.feedback && typeof item.feedback === 'object' ? item.feedback : {};
    if (hit) {
      item.hits = (Number.isFinite(item.hits) ? item.hits : 0) + 1;
      item.lastUsedAt = at;
      fb.hits = (Number.isFinite(fb.hits) ? fb.hits : 0) + 1;
      fb.lastHitAt = at;
    } else {
      fb.failures = (Number.isFinite(fb.failures) ? fb.failures : 0) + 1;
      fb.lastFailedAt = at;
    }
    item.feedback = fb;
    await writeStore(base, store);
    appendKnowledgeEvent(base, {
      actor: 'knowledge-loop', action: hit ? 'feedback-hit' : 'feedback-fail', targetId,
      beforeHash: '', afterHash: '', reason: `outcome=${hit ? 'hit' : 'fail'}`, evidence: '',
    });
    return item;
  });
  if (!res) return { ok: false, code: 'KNOWLEDGE_NOT_FOUND', item: null };
  return { ok: true, code: '', item: res };
}

/** 负结果缓存（§8.4）：带 TTL 的排除项；新验证证据在 verifyKnowledge 里自动作废。 */
export async function addNegativeKnowledge(root, {
  query, scope = {}, evidence = '', ttlMs = NEGATIVE_TTL_MS, now = Date.now(), indexVersion = NEGATIVE_DEFAULT_INDEX_VERSION,
} = {}) {
  const q = String(query ?? '').trim();
  if (!q) return { ok: false, code: 'QUERY_REQUIRED', item: null };
  const base = privateRootOf(root);
  const repos = normalizeTags(scope?.repos).map(normalizeRepo).filter(Boolean);
  const folders = normalizeTags(scope?.folders);
  const tags = normalizeTags(scope?.tags);
  const at = new Date(now).toISOString();
  const expiresAt = new Date(now + Math.max(0, Number(ttlMs) || 0)).toISOString();
  const item = {
    id: `k-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    rule: `负结果缓存：${q}`,
    detail: String(evidence ?? ''),
    tags: [],
    repos,
    source: [],
    sourceKeys: [],
    hits: 0,
    status: 'active',
    createdAt: at,
    lastUsedAt: at,
    negative: {
      query: q, scope: { repos, folders, tags }, indexVersion: String(indexVersion ?? ''), expiresAt, evidence: String(evidence ?? ''),
    },
  };
  await withWriteLock(base, async () => {
    const store = await readKnowledge(base);
    store.items.push(item);
    await writeStore(base, store);
    appendKnowledgeEvent(base, {
      actor: 'knowledge-loop', action: 'negative-add', targetId: item.id, beforeHash: '', afterHash: '',
      reason: `query=${q}`, evidence: String(evidence ?? ''),
    });
  });
  return { ok: true, code: '', item };
}

/**
 * 外部搜索权限适配器（§8.4）：先报次数/目标；未授权绝不调 fetcher / 不联网；
 * 离线降级；结果在本地复现前一律 trust:'unverified'。
 */
export async function externalSearch({ query = '', targets = [], maxQueries = 0, approved = false, online = true, fetcher } = {}) {
  const requested = {
    query: String(query ?? ''),
    targets: (Array.isArray(targets) ? targets : [targets]).map((t) => String(t ?? '')).filter(Boolean),
    maxQueries: Number.isFinite(Number(maxQueries)) && Number(maxQueries) > 0 ? Math.floor(Number(maxQueries)) : 0,
  };
  if (approved !== true) {
    return { executed: false, reason: 'NOT_AUTHORIZED', degraded: 'external-not-authorized', requested, results: [], trust: 'unverified' };
  }
  if (online === false) {
    return { executed: false, reason: 'OFFLINE', degraded: 'external-offline', requested, results: [], trust: 'unverified' };
  }
  if (typeof fetcher !== 'function') {
    return { executed: false, reason: 'NO_FETCHER', degraded: 'external-no-fetcher', requested, results: [], trust: 'unverified' };
  }
  let raw;
  try {
    raw = await fetcher(requested);
  } catch (e) {
    return { executed: false, reason: 'FETCH_FAILED', degraded: 'external-fetch-failed', detail: String(e?.message ?? e), requested, results: [], trust: 'unverified' };
  }
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.results) ? raw.results : []);
  const results = list.slice(0, requested.maxQueries > 0 ? requested.maxQueries : list.length).map((r) => ({
    title: String(r?.title ?? ''), url: String(r?.url ?? ''), snippet: previewSensitive(r?.snippet ?? r?.text ?? ''),
    trust: 'unverified', source: 'external',
  }));
  return { executed: true, reason: '', degraded: results.length ? '' : 'external-empty', requested, results, trust: 'unverified' };
}
