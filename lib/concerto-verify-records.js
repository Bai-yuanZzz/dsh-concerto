/**
 * concerto / concerto-verify-records —— VerifyRecord 的唯一审计存储（追加写）。
 *
 * 落盘：<主工作区>/.Concerto/memory/audit/verify-records.jsonl（一行一条，只追加）。
 * 只有唯一验证执行器（concerto-verify-runner）能生成记录；读取方只信这里的记录：
 * 条目只存 verifyRefs（记录 id），status=verified 必须由 exitCode=0 的执行器记录支撑。
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { privateRootOf } from './concerto-private-root.js';

export const VERIFY_RUNNER_ID = 'concerto-verify-runner';
export const VERIFY_AUDIT_REL = join('.Concerto', 'memory', 'audit', 'verify-records.jsonl');

export function verifyAuditFile(root) {
  return join(privateRootOf(root), VERIFY_AUDIT_REL);
}

/** 读全部可解析记录；坏行跳过，不抛。 */
export function readVerifyRecords(root) {
  let text = '';
  try { text = readFileSync(verifyAuditFile(root), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec && typeof rec === 'object' && rec.id) out.push(rec);
    } catch { /* 半行/坏行跳过 */ }
  }
  return out;
}

export function verifyRecordById(root, id) {
  const want = String(id ?? '').trim();
  if (!want) return null;
  return readVerifyRecords(root).find((r) => r.id === want) ?? null;
}

/** 追加一条记录；同 id 已存在时不重复写（幂等）。返回写入的记录。 */
export function appendVerifyRecord(root, record) {
  const file = verifyAuditFile(root);
  const id = String(record?.id ?? '').trim();
  if (!id) throw new Error('VerifyRecord.id 不能为空');
  if (verifyRecordById(root, id)) return record;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
  return record;
}

/** 记录 id：由记录内容摘要派生（同内容同 id），带时间与随机量避免同秒冲突。 */
export function verifyRecordId(record) {
  const basis = JSON.stringify([
    record?.command ?? '', record?.testId ?? '', record?.exitCode, record?.outputHash,
    record?.at ?? '', record?.runner ?? '', record?.nonce ?? '',
  ]);
  return `v-${createHash('sha256').update(basis).digest('hex').slice(0, 16)}`;
}

export function newVerifyNonce() {
  return randomUUID();
}

/**
 * 条目验证绑定指纹：只覆盖内容字段（不含 status/verifyRefs/lastVerifiedAt 等验证元数据），
 * 内容改动后旧记录自动失效、须重新验证。
 */
export function verifyTargetHash(item) {
  const t = item && typeof item === 'object' ? item : {};
  const p = t.problem && typeof t.problem === 'object' ? t.problem : {};
  const s = t.scope && typeof t.scope === 'object' ? t.scope : {};
  const sorted = (v) => [...new Set((Array.isArray(v) ? v : []).map((x) => String(x ?? '')).filter(Boolean))].sort();
  // 环境也是验证成立范围的一部分：键序归一后进指纹，改 env / problem.env / scope.env 都使旧记录失效。
  const envKey = (env) => {
    if (!env || typeof env !== 'object' || Array.isArray(env)) return null;
    const out = {};
    for (const k of Object.keys(env).sort()) {
      const v = env[k];
      if (v === undefined || v === null || v === '') continue;
      out[k] = v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map((kk) => [kk, v[kk]]))
        : v;
    }
    return Object.keys(out).length ? out : null;
  };
  const basis = JSON.stringify({
    kind: String(t.kind ?? ''),
    level: String(t.level ?? ''),
    rule: String(t.rule ?? ''),
    detail: String(t.detail ?? ''),
    env: envKey(t.env),
    problem: {
      symptom: String(p.symptom ?? ''),
      errorSignature: String(p.errorSignature ?? ''),
      rootCause: String(p.rootCause ?? ''),
      solution: String(p.solution ?? ''),
      env: envKey(p.env),
    },
    fingerprint: t.fingerprint ?? null,
    tags: sorted(t.tags),
    repos: sorted(t.repos),
    scope: {
      repos: sorted(s.repos),
      folders: sorted(s.folders),
      roles: sorted(s.roles),
      env: envKey(s.env),
    },
  });
  return createHash('sha256').update(basis).digest('hex').slice(0, 16);
}

/**
 * 条目 verifyRefs 是否都由真实执行器成功记录支撑。
 * 只认：记录存在、runner 是唯一执行器、exitCode===0；给了 target 时还要求记录绑定目标条目
 * （targetId 一致；target 带 hash 时内容指纹一致）。
 */
export function validateVerifyRefs(root, refs, target = null) {
  return validateVerifyRefsInRecords(readVerifyRecords(root), refs, target);
}

/**
 * 纯函数版 validateVerifyRefs：在给定记录集合上逐条校验 refs
 * （全部存在、runner 唯一、exitCode===0、targetId 一致、给了 hash 时 targetHash 一致）。
 */
export function validateVerifyRefsInRecords(records, refs, target = null) {
  const ids = [...new Set((Array.isArray(refs) ? refs : []).map((r) => String(r ?? '').trim()).filter(Boolean))];
  if (!ids.length) return { ok: false, reason: 'NO_VERIFY_REFS', checked: 0 };
  const byId = new Map((Array.isArray(records) ? records : [])
    .filter((r) => r && typeof r === 'object' && r.id)
    .map((r) => [r.id, r]));
  const wantId = target ? String(target.id ?? '').trim() : '';
  const hasHash = !!target && Object.prototype.hasOwnProperty.call(target, 'hash');
  const wantHash = hasHash ? String(target.hash ?? '') : '';
  for (const id of ids) {
    const rec = byId.get(id);
    if (!rec) return { ok: false, reason: `NO_RECORD:${id}`, checked: ids.length };
    if (rec.runner !== VERIFY_RUNNER_ID) return { ok: false, reason: `UNTRUSTED_RECORD:${id}`, checked: ids.length };
    if (rec.exitCode !== 0) return { ok: false, reason: `NONZERO_EXIT:${id}`, checked: ids.length };
    if (target) {
      if (!rec.targetId || rec.targetId !== wantId) return { ok: false, reason: `TARGET_MISMATCH:${id}`, checked: ids.length };
      if (hasHash && rec.targetHash !== wantHash) return { ok: false, reason: `TARGET_CHANGED:${id}`, checked: ids.length };
    }
  }
  return { ok: true, reason: '', checked: ids.length };
}

/** verifyRefs 的唯一合法内容：只保留「真实执行器 + exitCode===0 + 绑定目标条目」的记录 id（保持原顺序去重）。 */
export function filterSuccessfulVerifyRefs(root, refs, target = null) {
  const ids = [...new Set((Array.isArray(refs) ? refs : []).map((r) => String(r ?? '').trim()).filter(Boolean))];
  const byId = new Map(readVerifyRecords(root).map((r) => [r.id, r]));
  const wantId = target ? String(target.id ?? '').trim() : '';
  const hasHash = !!target && Object.prototype.hasOwnProperty.call(target, 'hash');
  const wantHash = hasHash ? String(target.hash ?? '') : '';
  return ids.filter((id) => {
    const rec = byId.get(id);
    if (!rec || rec.runner !== VERIFY_RUNNER_ID || rec.exitCode !== 0) return false;
    if (!target) return true;
    if (!rec.targetId || rec.targetId !== wantId) return false;
    if (hasHash && rec.targetHash !== wantHash) return false;
    return true;
  });
}
