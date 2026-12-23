/**
 * concerto / concerto-entry-codec —— 统一知识条目格式 v2 的编解码与校验（设计稿 §4 / §8 S1）。
 *
 * 全仓唯一导入 `yaml` 的模块：解析只用 document API，显式拒绝 anchors/aliases、自定义 tag、
 * 多文档与超限输入（字节/行数/深度/键数），解析失败零副作用。
 * 序列化走自有确定性写法（固定键序、2 空格缩进、固定引号/列表格式），§4.2 示例字节级往返一致。
 * 语义摘要 `entryHash`（v2:<16hex>）覆盖 §4.3.2 规定的字段 + 规范化正文；`fileDigest` 是原始字节摘要。
 */
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { isAlias, parseAllDocuments } from 'yaml';
import { KNOWLEDGE_KINDS, KNOWLEDGE_LEVELS, KNOWLEDGE_STATUSES, KNOWLEDGE_TRUST } from './concerto-knowledge-store.js';
import { PUBLIC_ID_RE } from './concerto-public-kb.js';
import { validateVerifyRefsInRecords } from './concerto-verify-records.js';

/** v2 frontmatter 固定版本号。 */
export const ENTRY_FORMAT_VERSION = 2;

/** v2 人类 frontmatter 35 键白名单（唯一来源，顺序即序列化键序，与 §4.2 示例一致）。 */
export const HUMAN_FRONTMATTER_KEYS = [
  'formatVersion',
  'id',
  'type',
  'level',
  'status',
  'title',
  'symptoms',
  'gate',
  'nongate',
  'trust',
  'scopeRepos',
  'scopeFolders',
  'scopeRoles',
  'scopeEnv',
  'fingerprintGateId',
  'fingerprintErrorCode',
  'fingerprintPathClass',
  'fingerprintCommandClass',
  'fingerprintErrorSignature',
  'fingerprintText',
  'cause',
  'solution',
  'verifyRefs',
  'adrRefs',
  'sourceIssues',
  'supersedes',
  'supersededBy',
  'PR',
  'commits',
  'tags',
  'owner',
  'shareable',
  'createdAt',
  'updatedAt',
  'reviewAfter',
];

/** §4.4 机器侧车字段清单（禁止出现在人类 frontmatter）。 */
export const MACHINE_FIELDS = [
  'hits',
  'lastUsedAt',
  'feedback',
  'negative',
  'promotion',
  'hardening',
  'blame',
  'invalidBlame',
  'signal',
  'conflict',
  'stale',
  'source',
  'sourceKeys',
  'recurrenceLowerBound',
  'sameCause',
  'blockedReason',
  'blockedAt',
  'expiresAt',
  'lastVerifiedAt',
  'entryHash',
  'fileDigest',
  'version',
  'parentVersion',
  'writer',
  'syncedVersion',
  'syncedDigest',
  'generation',
  'history',
  'conflictSnapshots',
  'tombstone',
  'sensitive',
  'v1Shape',
];

/** 解析限额（H6：先限再解析，拒绝超大/深嵌套/别名膨胀）。 */
export const MAX_ENTRY_BYTES = 256 * 1024;
export const MAX_ENTRY_LINES = 2000;
export const MAX_YAML_DEPTH = 4;
export const MAX_FRONTMATTER_KEYS = 64;

const HUMAN_KEY_SET = new Set(HUMAN_FRONTMATTER_KEYS);
const MACHINE_FIELD_SET = new Set(MACHINE_FIELDS);

function isMachineField(key) {
  return MACHINE_FIELD_SET.has(key) || /^blocked(?:$|[A-Z])/.test(key);
}

const LIST_FIELDS = [
  'symptoms',
  'scopeRepos',
  'scopeFolders',
  'scopeRoles',
  'verifyRefs',
  'adrRefs',
  'sourceIssues',
  'supersedes',
  'supersededBy',
  'PR',
  'commits',
  'tags',
];

const STRING_FIELDS = [
  'gate',
  'nongate',
  'trust',
  'scopeEnv',
  'fingerprintGateId',
  'fingerprintErrorCode',
  'fingerprintPathClass',
  'fingerprintCommandClass',
  'fingerprintErrorSignature',
  'fingerprintText',
  'cause',
  'solution',
  'owner',
  'createdAt',
  'updatedAt',
  'reviewAfter',
];

const FINGERPRINT_OBJECT_KEYS = [
  'fingerprintGateId',
  'fingerprintErrorCode',
  'fingerprintPathClass',
  'fingerprintCommandClass',
  'fingerprintErrorSignature',
];

const DEFAULT_ENTRY = Object.freeze({
  formatVersion: ENTRY_FORMAT_VERSION,
  id: '',
  type: '',
  level: '',
  status: '',
  title: '',
  symptoms: [],
  gate: '',
  nongate: '',
  trust: '',
  scopeRepos: [],
  scopeFolders: [],
  scopeRoles: [],
  scopeEnv: '',
  fingerprintGateId: '',
  fingerprintErrorCode: '',
  fingerprintPathClass: '',
  fingerprintCommandClass: '',
  fingerprintErrorSignature: '',
  fingerprintText: '',
  cause: '',
  solution: '',
  verifyRefs: [],
  adrRefs: [],
  sourceIssues: [],
  supersedes: [],
  supersededBy: [],
  PR: [],
  commits: [],
  tags: [],
  owner: '',
  shareable: false,
  createdAt: '',
  updatedAt: '',
  reviewAfter: '',
});

/** 参与 v2 entryHash 的字段：35 键去掉 formatVersion、updatedAt、PR、commits（§4.3.2）。 */
const HASH_FIELDS = HUMAN_FRONTMATTER_KEYS.filter(
  (k) => !['formatVersion', 'updatedAt', 'PR', 'commits'].includes(k),
);

const ENV_TOP_KEYS = ['os', 'runtime', 'sandbox', 'network', 'versions'];
const ADR_REF_RE = /^ADR-[A-Za-z0-9](?:(?!\.\.)[A-Za-z0-9._-])*@[0-9a-f]{16}$/;
const CORE_YAML_TAGS = new Set([
  'tag:yaml.org,2002:str',
  'tag:yaml.org,2002:int',
  'tag:yaml.org,2002:float',
  'tag:yaml.org,2002:bool',
  'tag:yaml.org,2002:null',
  'tag:yaml.org,2002:seq',
  'tag:yaml.org,2002:map',
  'tag:yaml.org,2002:timestamp',
]);

function fail(code, field, message) {
  return { code, field, message };
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** 规范 JSON：对象键按字典序，无多余空白（scopeEnv 的唯一编码口径）。 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/** 解析并记录 frontmatter；返回 yamlText/body 或结构化错误。 */
function splitFrontmatter(text) {
  let src = text;
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
  const firstNl = src.indexOf('\n');
  const firstLine = (firstNl === -1 ? src : src.slice(0, firstNl)).replace(/\r$/, '');
  if (firstLine !== '---') {
    return { error: fail('FRONTMATTER_MISSING', '', '条目必须以 `---` 开头的 YAML frontmatter 起始') };
  }
  let pos = firstNl === -1 ? src.length : firstNl + 1;
  const yamlLines = [];
  let bodyStart = -1;
  while (pos <= src.length) {
    const nl = src.indexOf('\n', pos);
    const lineEnd = nl === -1 ? src.length : nl;
    let line = src.slice(pos, lineEnd);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line === '---') {
      bodyStart = nl === -1 ? src.length : nl + 1;
      break;
    }
    yamlLines.push(line);
    if (nl === -1) break;
    pos = nl + 1;
  }
  if (bodyStart === -1) {
    return { error: fail('FRONTMATTER_UNCLOSED', '', 'frontmatter 缺少闭合的 `---` 行') };
  }
  return { yamlText: yamlLines.join('\n'), body: src.slice(bodyStart) };
}

/** 迭代遍历 YAML AST：拒绝锚点/别名、自定义 tag、超深嵌套。 */
function scanYamlAst(root) {
  if (!root) return null;
  const stack = [{ node: root, depth: 0 }];
  while (stack.length) {
    const { node, depth } = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (depth > MAX_YAML_DEPTH) {
      return fail('NESTING_TOO_DEEP', '', `frontmatter 嵌套超过 ${MAX_YAML_DEPTH} 层`);
    }
    if (isAlias(node) || node.constructor?.name === 'Alias') {
      return fail('ANCHOR_ALIAS_FORBIDDEN', '', 'frontmatter 禁止 YAML 别名（*alias）');
    }
    if (node.anchor) {
      return fail('ANCHOR_ALIAS_FORBIDDEN', '', 'frontmatter 禁止 YAML 锚点（&anchor）');
    }
    if (node.tag && !CORE_YAML_TAGS.has(node.tag)) {
      return fail('CUSTOM_TAG_FORBIDDEN', '', `frontmatter 禁止自定义 YAML tag：${node.tag}`);
    }
    const name = node.constructor?.name;
    if (name === 'YAMLMap') {
      for (const pair of node.items ?? []) {
        stack.push({ node: pair?.key, depth: depth + 1 });
        stack.push({ node: pair?.value, depth: depth + 1 });
      }
    } else if (name === 'YAMLSeq') {
      for (const item of node.items ?? []) stack.push({ node: item, depth: depth + 1 });
    }
  }
  return null;
}

/**
 * 按既有 normalizeEnv 口径归一 env 对象：值 trim、空值拒绝、键闭集校验。
 * 返回 `{ value }` 或 `{ error }`。
 */
function normalizeEnvValues(parsed) {
  const out = {};
  for (const key of Object.keys(parsed)) {
    if (!ENV_TOP_KEYS.includes(key)) {
      return { error: fail('ENV_INVALID', 'scopeEnv', `scopeEnv 含闭集外的子键：${key}`) };
    }
    const sub = parsed[key];
    if (key === 'versions') {
      if (!sub || typeof sub !== 'object' || Array.isArray(sub)) {
        return { error: fail('ENV_INVALID', 'scopeEnv', 'scopeEnv.versions 必须是对象') };
      }
      const versions = {};
      for (const k of Object.keys(sub)) {
        if (typeof sub[k] !== 'string') {
          return { error: fail('ENV_INVALID', 'scopeEnv', `scopeEnv.versions.${k} 必须是非空字符串`) };
        }
        const text = sub[k].trim();
        if (!text) {
          return { error: fail('ENV_INVALID', 'scopeEnv', `scopeEnv.versions.${k} 必须是非空字符串`) };
        }
        versions[k] = text;
      }
      if (!Object.keys(versions).length) {
        return { error: fail('ENV_INVALID', 'scopeEnv', 'scopeEnv.versions 不能为空对象') };
      }
      out.versions = versions;
    } else {
      if (typeof sub !== 'string') {
        return { error: fail('ENV_INVALID', 'scopeEnv', `scopeEnv.${key} 必须是非空字符串`) };
      }
      const text = sub.trim();
      if (!text) {
        return { error: fail('ENV_INVALID', 'scopeEnv', `scopeEnv.${key} 必须是非空字符串`) };
      }
      out[key] = text;
    }
  }
  if (!Object.keys(out).length) {
    return { error: fail('ENV_INVALID', 'scopeEnv', '空环境必须编码为空串而不是 {}') };
  }
  return { value: out };
}

/** scopeEnv 的规范化编码：解析后按 normalizeEnv 口径 trim 值再输出规范 JSON；非法输入原样返回。 */
export function canonicalScopeEnv(value) {
  if (typeof value !== 'string' || value === '') return value;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return value;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return value;
  const normalized = normalizeEnvValues(parsed);
  return normalized.error ? value : canonicalJson(normalized.value);
}

function validateScopeEnv(value) {
  if (typeof value !== 'string') {
    return fail('ENV_INVALID', 'scopeEnv', 'scopeEnv 必须是规范 JSON 字符串（空环境为空串）');
  }
  if (value === '') return null;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return fail('ENV_INVALID', 'scopeEnv', 'scopeEnv 不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fail('ENV_INVALID', 'scopeEnv', 'scopeEnv 必须是 JSON 对象');
  }
  const normalized = normalizeEnvValues(parsed);
  if (normalized.error) return normalized.error;
  // 输入须是规范 JSON 排版（键字典序、无多余空白、单行）；值本身按 normalizeEnv 口径 trim 后校验。
  if (canonicalJson(parsed) !== value) {
    return fail('ENV_INVALID', 'scopeEnv', 'scopeEnv 必须是规范 JSON（键字典序、无多余空白、单行）');
  }
  return null;
}

/**
 * 校验条目（纯函数，零副作用）。返回 `{ ok, errors: [{ code, field, message }] }`。
 * 错误码：ENUM_INVALID / SHAPE_INVALID / ENV_INVALID / GATE_NONGATE_CONFLICT /
 * FINGERPRINT_CONFLICT / ADR_REF_INVALID / ADR_REF_DUPLICATE / INVALID_ID /
 * FORMAT_VERSION_MISSING / FORMAT_VERSION_INVALID / UNKNOWN_KEY / MACHINE_FIELD_IN_HUMAN_DOC。
 */
export function validateEntry(entry) {
  const errors = [];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { ok: false, errors: [fail('ENTRY_NOT_OBJECT', '', '条目必须是对象')] };
  }
  for (const key of Object.keys(entry)) {
    if (HUMAN_KEY_SET.has(key)) continue;
    if (isMachineField(key)) {
      errors.push(fail('MACHINE_FIELD_IN_HUMAN_DOC', key, `机器字段不得出现在人类 frontmatter：${key}`));
    } else {
      errors.push(fail('UNKNOWN_KEY', key, `未知 frontmatter 键：${key}`));
    }
  }
  if (!hasOwn(entry, 'formatVersion')) {
    errors.push(fail('FORMAT_VERSION_MISSING', 'formatVersion', '缺少 formatVersion'));
  } else if (entry.formatVersion !== ENTRY_FORMAT_VERSION) {
    errors.push(fail('FORMAT_VERSION_INVALID', 'formatVersion', `formatVersion 必须是 ${ENTRY_FORMAT_VERSION}`));
  }
  if (typeof entry.id !== 'string' || !PUBLIC_ID_RE.test(entry.id) || entry.id.includes('..')) {
    errors.push(fail('INVALID_ID', 'id', `id 不合法（需匹配 ${PUBLIC_ID_RE}）：${String(entry.id ?? '')}`));
  }
  for (const [field, allowed] of [
    ['type', KNOWLEDGE_KINDS],
    ['level', KNOWLEDGE_LEVELS],
    ['status', KNOWLEDGE_STATUSES],
  ]) {
    const value = entry[field];
    if (typeof value !== 'string' || !allowed.includes(value)) {
      errors.push(fail('ENUM_INVALID', field, `${field} 必须是 ${allowed.join('/')} 之一：${String(value ?? '')}`));
    }
  }
  const trust = entry.trust === undefined ? '' : entry.trust;
  if (typeof trust !== 'string' || (trust !== '' && !KNOWLEDGE_TRUST.includes(trust))) {
    errors.push(fail('ENUM_INVALID', 'trust', `trust 必须是 ${KNOWLEDGE_TRUST.join('/')} 或空串：${String(trust)}`));
  }
  if (entry.title !== undefined && typeof entry.title !== 'string') {
    errors.push(fail('SHAPE_INVALID', 'title', 'title 必须是字符串'));
  }
  for (const field of STRING_FIELDS) {
    if (entry[field] !== undefined && typeof entry[field] !== 'string') {
      errors.push(fail('SHAPE_INVALID', field, `${field} 必须是字符串`));
    }
  }
  for (const field of LIST_FIELDS) {
    const value = entry[field];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
      errors.push(fail('SHAPE_INVALID', field, `${field} 必须是字符串列表`));
    }
  }
  // v1 problem 只有 symptom/errorSignature 两槽，v2 symptoms 超过 2 条读回必丢字段（写回还会永久删除）。
  if (Array.isArray(entry.symptoms) && entry.symptoms.length > 2) {
    errors.push(fail('SHAPE_INVALID', 'symptoms', 'symptoms 最多 2 条（v1 problem 只有 symptom/errorSignature 两槽）'));
  }
  if (entry.shareable !== undefined && typeof entry.shareable !== 'boolean') {
    errors.push(fail('SHAPE_INVALID', 'shareable', 'shareable 必须是布尔值'));
  }
  const gate = typeof entry.gate === 'string' ? entry.gate.trim() : '';
  const nongate = typeof entry.nongate === 'string' ? entry.nongate.trim() : '';
  if (gate && nongate) {
    errors.push(fail('GATE_NONGATE_CONFLICT', 'nongate', 'gate 与 nongate 互斥，不得同时填写'));
  }
  const scopeEnv = entry.scopeEnv === undefined ? '' : entry.scopeEnv;
  const envError = validateScopeEnv(scopeEnv);
  if (envError) errors.push(envError);
  const fingerprintText = typeof entry.fingerprintText === 'string' ? entry.fingerprintText.trim() : '';
  const fingerprintFilled = FINGERPRINT_OBJECT_KEYS.some(
    (field) => typeof entry[field] === 'string' && entry[field].trim() !== '',
  );
  if (fingerprintText && fingerprintFilled) {
    errors.push(fail('FINGERPRINT_CONFLICT', 'fingerprintText', 'fingerprintText 与对象型五个指纹字段互斥'));
  }
  const adrRefs = entry.adrRefs;
  if (Array.isArray(adrRefs)) {
    const seen = new Map();
    adrRefs.forEach((ref, index) => {
      if (typeof ref !== 'string' || !ADR_REF_RE.test(ref)) {
        errors.push(fail('ADR_REF_INVALID', `adrRefs[${index}]`, `adrRefs 必须是 "ADR-xxx@<16hex>"：${String(ref)}`));
        return;
      }
      const id = ref.slice(0, ref.indexOf('@'));
      if (seen.has(id)) {
        errors.push(fail('ADR_REF_DUPLICATE', `adrRefs[${index}]`, `adrRefs 重复的 ADR id：${id}`));
        return;
      }
      seen.set(id, index);
    });
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 解析 v2 Markdown 条目（纯函数，零副作用）。
 * 成功返回 `{ ok: true, entry, body, errors: [] }`；失败返回 `{ ok: false, entry: null, body: null, errors }`。
 */
export function parseEntry(text, { filename } = {}) {
  const reject = (errors) => ({ ok: false, entry: null, body: null, errors });
  if (typeof text !== 'string') {
    return reject([fail('INVALID_INPUT', '', '条目文本必须是字符串')]);
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_ENTRY_BYTES) {
    return reject([fail('FILE_TOO_LARGE', '', `条目超过 ${MAX_ENTRY_BYTES} 字节上限`)]);
  }
  if (text.replace(/^\uFEFF/, '').split('\n').length > MAX_ENTRY_LINES) {
    return reject([fail('TOO_MANY_LINES', '', `条目超过 ${MAX_ENTRY_LINES} 行上限`)]);
  }
  const split = splitFrontmatter(text);
  if (split.error) return reject([split.error]);

  const docs = parseAllDocuments(split.yamlText, { uniqueKeys: true, logLevel: 'silent' });
  if (docs.length > 1) {
    return reject([fail('MULTI_DOCUMENT_FORBIDDEN', '', 'frontmatter 禁止多文档 YAML')]);
  }
  let raw = {};
  if (docs.length === 1) {
    const doc = docs[0];
    if (doc.errors?.length) {
      return reject([fail('YAML_PARSE_ERROR', '', `YAML 解析失败：${String(doc.errors[0].message).split('\n')[0]}`)]);
    }
    const root = doc.contents;
    if (root != null) {
      const scanError = scanYamlAst(root);
      if (scanError) return reject([scanError]);
      if (root.constructor?.name !== 'YAMLMap') {
        return reject([fail('FRONTMATTER_NOT_MAP', '', 'frontmatter 顶层必须是键值映射')]);
      }
      raw = doc.toJS() ?? {};
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return reject([fail('FRONTMATTER_NOT_MAP', '', 'frontmatter 顶层必须是键值映射')]);
      }
    }
  }
  const keys = Object.keys(raw);
  if (keys.length > MAX_FRONTMATTER_KEYS) {
    return reject([fail('TOO_MANY_KEYS', '', `frontmatter 键数超过 ${MAX_FRONTMATTER_KEYS} 上限`)]);
  }
  const keyErrors = [];
  for (const key of keys) {
    if (HUMAN_KEY_SET.has(key)) continue;
    if (isMachineField(key)) {
      keyErrors.push(fail('MACHINE_FIELD_IN_HUMAN_DOC', key, `机器字段不得出现在人类 frontmatter：${key}`));
    } else {
      keyErrors.push(fail('UNKNOWN_KEY', key, `未知 frontmatter 键：${key}`));
    }
  }
  if (keyErrors.length) return reject(keyErrors);

  const entry = {};
  for (const key of HUMAN_FRONTMATTER_KEYS) {
    entry[key] = hasOwn(raw, key) ? raw[key] : DEFAULT_ENTRY[key];
  }
  const errors = [];
  if (!hasOwn(raw, 'formatVersion')) {
    errors.push(fail('FORMAT_VERSION_MISSING', 'formatVersion', '缺少 formatVersion'));
  }
  const checked = validateEntry(entry);
  for (const error of checked.errors) {
    if (error.code === 'FORMAT_VERSION_MISSING') continue;
    errors.push(error);
  }
  if (filename !== undefined && filename !== null && typeof entry.id === 'string' && entry.id) {
    const base = basename(String(filename));
    if (base !== `${entry.id}.md`) {
      errors.push(fail('ID_FILENAME_MISMATCH', 'id', `id 与文件名不一致：frontmatter id=${entry.id}，文件名=${base}`));
    }
  }
  if (errors.length) return reject(errors);
  return { ok: true, entry, body: split.body, errors: [] };
}

const RESERVED_PLAIN = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off', '~']);

function titleIsPlain(value) {
  if (typeof value !== 'string' || !value || value !== value.trim()) return false;
  if (RESERVED_PLAIN.has(value.toLowerCase())) return false;
  if (/^[0-9+\-.]/.test(value)) return false;
  return /^[A-Za-z\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff _.\-/()（）,，、。!?！？；;]*$/.test(value);
}

function quoteDouble(value) {
  return JSON.stringify(String(value ?? ''));
}

function quoteSingle(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`;
}

/**
 * 确定性序列化为 v2 Markdown：固定键序、2 空格缩进、统一引号与列表格式。
 * 正文原样接在闭合 `---` 之后，§4.2 示例可字节级往返。
 */
export function stringifyEntry(entry, body = '') {
  const e = entry && typeof entry === 'object' ? entry : {};
  const get = (key) => (e[key] === undefined || e[key] === null ? DEFAULT_ENTRY[key] : e[key]);
  const lines = [];
  for (const key of HUMAN_FRONTMATTER_KEYS) {
    const value = get(key);
    if (key === 'formatVersion') {
      lines.push(`${key}: ${value}`);
    } else if (key === 'id' || key === 'type' || key === 'level' || key === 'status') {
      lines.push(`${key}: ${value}`);
    } else if (key === 'title') {
      lines.push(`${key}: ${titleIsPlain(value) ? value : quoteDouble(value)}`);
    } else if (key === 'trust') {
      lines.push(`${key}: ${value === '' ? '""' : value}`);
    } else if (key === 'scopeEnv') {
      lines.push(`${key}: ${quoteSingle(value)}`);
    } else if (key === 'shareable') {
      lines.push(`${key}: ${value === true ? 'true' : 'false'}`);
    } else if (Array.isArray(value)) {
      if (!value.length) {
        lines.push(`${key}: []`);
      } else {
        lines.push(`${key}:`);
        for (const item of value) lines.push(`  - ${quoteDouble(item)}`);
      }
    } else {
      lines.push(`${key}: ${quoteDouble(value)}`);
    }
  }
  return `---\n${lines.join('\n')}\n---\n${String(body ?? '')}`;
}

/** 规范化正文：统一换行、去行尾空白、去掉首尾空白行。 */
export function canonicalBody(body) {
  const lines = String(body ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/u, ''));
  while (lines.length && lines[0].trim() === '') lines.shift();
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  return lines.join('\n');
}

function canonicalFields(entry, fields, body) {
  const e = entry && typeof entry === 'object' ? entry : {};
  const out = {};
  for (const key of fields) {
    const value = e[key];
    const fallback = DEFAULT_ENTRY[key];
    if (Array.isArray(fallback)) {
      out[key] = Array.isArray(value) ? [...value] : [...fallback];
    } else if (value === undefined || value === null) {
      out[key] = fallback;
    } else if (key === 'scopeEnv') {
      // 语义等价（值两侧空白）的 scopeEnv 归一到同一规范编码，hash 与 normalizeEnv 口径一致。
      out[key] = canonicalScopeEnv(value);
    } else {
      out[key] = value;
    }
  }
  out.body = canonicalBody(body);
  return out;
}

/** 规范化条目（hash 口径）：参与 entryHash 的 31 个字段 + 规范化正文。 */
export function canonicalizeEntry(entry, body = '') {
  return canonicalFields(entry, HASH_FIELDS, body);
}

/** 参与验证目标指纹的字段：内容类人类字段，不含 status/verifyRefs 等验证元数据。 */
const VERIFY_TARGET_FIELDS = HASH_FIELDS.filter((k) => !['status', 'verifyRefs'].includes(k));

/**
 * v2 验证目标指纹（16 位十六进制、无前缀，与 VerifyRecord.targetHash 同形）：
 * 覆盖内容字段 + 规范化正文；改内容即失效，改 status/verifyRefs 不影响指纹。
 */
export function entryVerifyTargetHash(entry, body = '') {
  return sha256Hex(JSON.stringify(canonicalFields(entry, VERIFY_TARGET_FIELDS, body))).slice(0, 16);
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 语义摘要 v2：`v2:<sha256 前16位>`，对 YAML 排版不敏感、对语义字段与正文变化敏感。 */
export function entryHashV2(entry, body = '') {
  return `v2:${sha256Hex(JSON.stringify(canonicalizeEntry(entry, body))).slice(0, 16)}`;
}

/** 原始文件字节摘要（sha256 前 16 位十六进制），仅用于变更检测。 */
export function fileDigest(text) {
  return createHash('sha256').update(Buffer.from(String(text ?? ''), 'utf8')).digest('hex').slice(0, 16);
}

/**
 * status 由 VerifyRecord 派生：人类声明 `verified` 必须由全部 verifyRefs 逐条支撑
 * （复用 validateVerifyRefsInRecords：记录存在、runner 唯一、exitCode===0、
 * targetId 等于条目 id、targetHash 等于条目当前内容指纹）。
 * 无 refs 降级 draft；有 refs 但校验不通过降级 stale；其余状态原样返回。
 */
export function deriveEntryStatus(entry, verifyRecords = [], body = '') {
  const declared = typeof entry?.status === 'string' ? entry.status : '';
  if (declared !== 'verified') return declared;
  const refs = (Array.isArray(entry?.verifyRefs) ? entry.verifyRefs : [])
    .map((ref) => String(ref ?? '').trim()).filter(Boolean);
  if (!refs.length) return 'draft';
  const entryId = typeof entry?.id === 'string' ? entry.id : '';
  const target = { id: entryId, hash: entryVerifyTargetHash(entry, body) };
  return validateVerifyRefsInRecords(verifyRecords, refs, target).ok ? 'verified' : 'stale';
}
