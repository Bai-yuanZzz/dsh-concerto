/**
 * concerto / concerto-verify-runner —— 唯一验证执行器（§3.4 / §8.3）。
 *
 * 只有这里能真实执行命令/测试并生成 VerifyRecord；条目只存 verifyRefs（记录 id）。
 * 调用方不能自带 verify / 伪造执行器字段：runVerify 只认自己产出的字段，
 * 审计落盘在主工作区（X2），知识条目状态由记录反推（成功 verified / 失败 stale）。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { privateRootOf } from './concerto-private-root.js';
import { testPreloadArgs } from './test-impact.js';
import {
  VERIFY_RUNNER_ID, appendVerifyRecord, newVerifyNonce, verifyRecordId, filterSuccessfulVerifyRefs, verifyTargetHash,
} from './concerto-verify-records.js';
import { appendKnowledgeEvent } from './concerto-knowledge-events.js';
import {
  readKnowledge, writeStore, withWriteLock, normalizeEnv, normalizeTags, normalizeRepo, intersects, tokenSet,
} from './concerto-knowledge-store.js';

function currentEnv() {
  return {
    os: process.platform,
    runtime: `node ${process.versions.node}`,
    sandbox: String(process.env.DSH_SANDBOX_MODE ?? process.env.CONCERTO_SANDBOX_MODE ?? 'unknown'),
    network: 'unknown',
    versions: { node: process.versions.node },
  };
}

function gitHead(cwd) {
  try {
    const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', timeout: 10000 });
    return r.status === 0 ? String(r.stdout ?? '').trim() : '';
  } catch { return ''; }
}

function outputHashOf(stdout, stderr) {
  return createHash('sha256').update(`${stdout}\n${stderr}`).digest('hex');
}

function itemFieldText(item) {
  return [
    item?.rule, item?.detail, item?.title,
    item?.problem?.symptom, item?.problem?.errorSignature, item?.problem?.rootCause, item?.problem?.solution,
    ...(Array.isArray(item?.tags) ? item.tags : []),
  ].filter(Boolean).join(' ');
}

function sharedToken(a, b) {
  const ta = tokenSet(String(a ?? '').toLowerCase());
  const tb = tokenSet(String(b ?? '').toLowerCase());
  for (const t of ta) if ([...t].length >= 2 && tb.has(t)) return true;
  return false;
}

/**
 * 负结果是否与本次验证相关：scope 声明（repos/tags/folders）对得上，且
 * 查询词集与本次 query（或条目的问题卡文本）有公共片段 —— 不再按仓库一刀切清空。
 */
function negativeRelated(negItem, item, verifyQuery) {
  const neg = negItem?.negative ?? {};
  const scope = neg.scope && typeof neg.scope === 'object' ? neg.scope : {};
  const negRepos = normalizeTags(scope.repos).map(normalizeRepo).filter(Boolean);
  // 与检索侧同口径：顶层 repos 与权威 scope.repos 任一命中即算相关。
  const itemRepos = [...new Set([
    ...(Array.isArray(item?.repos) ? item.repos : []),
    ...(Array.isArray(item?.scope?.repos) ? item.scope.repos : []),
  ].map(normalizeRepo).filter(Boolean))];
  if (negRepos.length && !itemRepos.some((r) => negRepos.includes(r))) return false;
  const negTags = normalizeTags(scope.tags);
  if (negTags.length && !intersects(normalizeTags(item?.tags), negTags)) return false;
  const negFolders = normalizeTags(scope.folders).map((f) => String(f).toLowerCase().replace(/\\/g, '/'));
  if (negFolders.length) {
    const itemFolders = Array.isArray(item?.scope?.folders) ? item.scope.folders : [];
    const hay = `${itemFieldText(item)} ${itemRepos.join(' ')} ${itemFolders.join(' ')}`
      .toLowerCase().replace(/\\/g, '/');
    if (!negFolders.some((f) => hay.includes(f))) return false;
  }
  const probe = verifyQuery || itemFieldText(item);
  return sharedToken(neg.query, probe);
}

function escapesBase(base, target) {
  const rel = relative(base, target);
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/** 把 testId 收进 cwd；越界直接拒（路径先 resolve/normalize 再比较）。 */
function anchorTestId(cwd, testId) {
  const base = resolve(cwd);
  const target = isAbsolute(testId) ? resolve(testId) : resolve(base, testId);
  if (escapesBase(base, target)) {
    const err = new Error(`TEST_ID_OUT_OF_ROOT: testId 必须落在工作目录内: ${testId}`);
    err.code = 'TEST_ID_OUT_OF_ROOT';
    throw err;
  }
  return target;
}

/** 把 cwd 锚定在受控工作区内：越界直接拒（路径先 resolve/normalize 再比较）。 */
function anchorCwd(root, cwd) {
  const base = resolve(root);
  const raw = cwd ? String(cwd) : '';
  const target = raw ? (isAbsolute(raw) ? resolve(raw) : resolve(base, raw)) : base;
  if (escapesBase(base, target)) {
    const err = new Error(`CWD_OUT_OF_ROOT: cwd 必须落在工作区内: ${cwd}`);
    err.code = 'CWD_OUT_OF_ROOT';
    throw err;
  }
  return target;
}

/**
 * 真实执行一次验证并落 VerifyRecord。
 * 只读取 { command, testId, cwd, timeoutMs, target }；cwd 必须落在 root 内；
 * target 是验证绑定的目标条目（记录 targetId/targetHash），调用方其他字段（runner/exitCode/outputHash/at）一律忽略。
 */
export function runVerify(root, opts = {}) {
  const testId = String(opts.testId ?? '').trim();
  const command = String(opts.command ?? '').trim();
  if (!testId && !command) {
    const err = new Error('NO_VERIFY_TARGET: 必须给 command 或 testId');
    err.code = 'NO_VERIFY_TARGET';
    throw err;
  }
  const workdir = anchorCwd(root, opts.cwd);
  const timeout = Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 60000;
  const anchoredTestId = testId ? anchorTestId(workdir, testId) : '';
  const res = testId
    // #405：隔离 helper 由运行方式带进来（同 lib/test-impact.js），不靠测试文件自己记得首行 import。
    ? spawnSync(process.execPath, [...testPreloadArgs(workdir), '--test', anchoredTestId], { cwd: workdir, encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 })
    : spawnSync(command, { cwd: workdir, encoding: 'utf8', timeout, shell: true, maxBuffer: 8 * 1024 * 1024 });
  const stdout = String(res.stdout ?? '');
  const stderr = String(res.stderr ?? '');
  const exitCode = Number.isInteger(res.status) ? res.status : 1;
  const at = new Date().toISOString();
  const nonce = newVerifyNonce();
  const target = opts.target && typeof opts.target === 'object' ? opts.target : null;
  const targetId = target ? String(target.id ?? '').trim() : '';
  const record = {
    id: '', command: testId ? `node --test ${testId}` : command,
    testId: testId || undefined, exitCode, outputHash: outputHashOf(stdout, stderr),
    at, env: currentEnv(), commit: gitHead(workdir), runner: VERIFY_RUNNER_ID,
    ...(targetId ? { targetId, targetHash: verifyTargetHash(target) } : {}),
  };
  record.id = verifyRecordId({ ...record, nonce });
  appendVerifyRecord(root, record);
  return record;
}

/**
 * 验证一条知识：执行 → 落 VerifyRecord → 回写条目（成功 verified，失败 stale+feedback.failures）。
 * 成功时只作废与本次查询/条目相关的负结果（按 scope/query 关联），不按仓库整体清空。
 */
export async function verifyKnowledge(root, opts = {}) {
  const base = privateRootOf(root);
  const id = String(opts.id ?? '').trim();
  const verifyQuery = String(opts.query ?? '').trim();
  if (!id) return { ok: false, code: 'KNOWLEDGE_NOT_FOUND', record: null };
  const before = await readKnowledge(base);
  const beforeItem = before.items.find((it) => it.id === id);
  if (!beforeItem) return { ok: false, code: 'KNOWLEDGE_NOT_FOUND', record: null };
  let record;
  try {
    record = runVerify(root, {
      command: opts.command, testId: opts.testId, cwd: opts.cwd, timeoutMs: opts.timeoutMs, target: beforeItem,
    });
  } catch (e) {
    if (e?.code === 'NO_VERIFY_TARGET' || e?.code === 'TEST_ID_OUT_OF_ROOT' || e?.code === 'CWD_OUT_OF_ROOT') return { ok: false, code: e.code, record: null };
    throw e;
  }
  const ok = record.exitCode === 0;
  const result = await withWriteLock(base, async () => {
    const store = await readKnowledge(base);
    const item = store.items.find((it) => it.id === id);
    if (!item) return { item: null, expired: [], changed: false, missing: true };
    const target = { id: item.id, hash: verifyTargetHash(item) };
    // 执行期间条目内容被改动：本次记录绑定的是旧内容，不挂到新条目上。
    if (!record.targetHash || record.targetHash !== target.hash) return { item: null, expired: [], changed: true };
    if (!Array.isArray(item.verifyRefs)) item.verifyRefs = [];
    // verifyRefs 只留成功记录（失败记录留在审计日志，否则 validateVerifyRefs 会永久拒召回）。
    if (ok) {
      item.verifyRefs = filterSuccessfulVerifyRefs(base, item.verifyRefs, target);
      if (!item.verifyRefs.includes(record.id)) item.verifyRefs.push(record.id);
    }
    if (ok) {
      // 执行器真实跑过并成功：外搜等 unverified 来源在本地复现后升级为 observed（§3.1/§4.2）。
      item.trust = 'observed';
      item.status = 'verified';
      item.lastVerifiedAt = record.at;
    } else {
      if (!item.trust) item.trust = 'observed';
      item.status = 'stale';
      const fb = item.feedback && typeof item.feedback === 'object' ? item.feedback : {};
      fb.failures = (Number.isFinite(fb.failures) ? fb.failures : 0) + 1;
      fb.lastFailedAt = record.at;
      item.feedback = fb;
    }
    const expired = [];
    if (ok) {
      for (const other of store.items) {
        if (other.id === item.id) continue;
        if (!other.negative || typeof other.negative !== 'object') continue;
        const exp = Date.parse(other.negative.expiresAt ?? '');
        if (Number.isFinite(exp) && exp <= Date.now()) continue;
        if (!negativeRelated(other, item, verifyQuery)) continue;
        other.negative.expiresAt = record.at;
        expired.push(other.id);
      }
    }
    await writeStore(base, store);
    appendKnowledgeEvent(base, {
      actor: 'verify-runner', action: ok ? 'verify' : 'fail', targetId: id,
      beforeHash: '', afterHash: record.outputHash, reason: ok ? 'exit=0' : `exit=${record.exitCode}`,
      evidence: record.id,
    });
    for (const nid of expired) {
      appendKnowledgeEvent(base, { actor: 'verify-runner', action: 'negative_expire', targetId: nid, reason: `verified:${id}`, evidence: record.id });
    }
    return { item, expired, changed: false };
  });
  if (result.missing) return { ok: false, code: 'KNOWLEDGE_NOT_FOUND', record, item: null, expired: [] };
  if (result.changed) return { ok: false, code: 'TARGET_CHANGED', record, item: null, expired: [] };
  return { ok, code: ok ? '' : 'VERIFY_FAILED', record, item: result.item, expired: result.expired };
}

export { normalizeEnv };
