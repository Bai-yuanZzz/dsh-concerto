/**
 * dsh-agent-team-autonomy / studio-factory-rules —— 随包出厂的纪律（assets/default-rules.json）。
 *
 * 为什么需要：rules.json 是插件唯一跨会话生效的纪律层，但它只存在于「当时那个工作区」。
 * 换机器、新装一份插件 → 起步空规则，踩过的坑全要再踩一遍。把「插件自身用法约束」
 * 随包带出来，首启补进目标工作区。只收跨仓库成立的用法约束，不收某个仓库的业务规则。
 *
 * 三条铁律：
 *  ① 只补缺、不覆盖：同文本（归一化后）已存在就不动，保留用户自己的 tags/scope/顺序。
 *  ② 删过的不复活：removeRule 把删掉的出厂规则记进 rules.json 的 `disabledFactoryRules`，
 *     这里按归一化文本键跳过。否则「自动加回来」会让人永远删不掉一条规则。
 *  ③ 出厂规则不算自动规则（source='factory'，不是 `lesson:` 前缀）：rulesSectionText 的
 *     预算裁剪与 addRule 的滚档都只针对自动规则，出厂条目永不自动裁剪。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 exports.default）。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  MAX_RULES, MAX_TAG, MAX_TEXT, dedupeKey, loadRules, normalizeScope, rulesPath, writeJsonAtomic,
} from './studio-rules.js';

export const FACTORY_SOURCE = 'factory';
export const FACTORY_FILE = fileURLToPath(new URL('../assets/default-rules.json', import.meta.url));

function normTags(tags) {
  const arr = Array.isArray(tags) ? tags : [];
  return Array.from(new Set(arr.map((t) => String(t).trim().slice(0, MAX_TAG)).filter(Boolean))).slice(0, 6);
}

/** 读出厂规则文件；坏文件返回空数组（不因为没有出厂文件就炸掉启动）。 */
export function loadFactoryRules(file = FACTORY_FILE) {
  let doc;
  try {
    doc = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return [];
  }
  const list = Array.isArray(doc) ? doc : doc?.rules;
  if (!Array.isArray(list)) return [];
  return list
    .filter((r) => r && typeof r.text === 'string' && r.text.trim())
    .map((r) => ({
      text: String(r.text).replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT),
      tags: normTags(r.tags),
      scope: normalizeScope(r.scope),
    }));
}

function newRuleId(now) {
  return `r-f${now.toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`;
}

/**
 * 把出厂规则补进某工作区的 rules.json。
 * @param {string} workspaceRoot
 * @param {{disabled?:boolean, file?:string}} [opts] disabled = config.disableFactoryRules
 * @returns {{added:number, existed:number, disabled:number, skipped?:string}}
 */
export function ensureFactoryRules(workspaceRoot, opts = {}) {
  if (opts.disabled) return { added: 0, existed: 0, disabled: 0, skipped: 'disableFactoryRules' };
  const factory = loadFactoryRules(opts.file);
  if (!factory.length) return { added: 0, existed: 0, disabled: 0, skipped: 'no-factory-file' };

  const doc = loadRules(workspaceRoot);
  const disabledKeys = new Set((Array.isArray(doc.disabledFactoryRules) ? doc.disabledFactoryRules : []).map((k) => dedupeKey(k)));
  const existingKeys = new Set(doc.rules.map((r) => dedupeKey(r.text)));
  const now = new Date();
  let added = 0;
  let existed = 0;
  let disabled = 0;
  for (const f of factory) {
    const key = dedupeKey(f.text);
    if (disabledKeys.has(key)) { disabled++; continue; }
    if (existingKeys.has(key)) { existed++; continue; }
    if (doc.rules.length >= MAX_RULES) break;
    doc.rules.push({
      id: newRuleId(now.getTime() + added),
      text: f.text,
      scope: f.scope,
      tags: f.tags,
      createdBy: 'factory',
      createdAt: now.toISOString(),
      source: FACTORY_SOURCE,
    });
    existingKeys.add(key);
    added++;
  }
  if (added) {
    doc.updatedAt = now.toISOString();
    writeJsonAtomic(rulesPath(workspaceRoot), doc);
  }
  return { added, existed, disabled };
}
