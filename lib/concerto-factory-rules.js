/**
 * concerto / concerto-factory-rules —— 随包出厂的纪律（assets/default-rules.json）。
 *
 * 为什么需要：rules.json 是插件唯一跨会话生效的纪律层，但它只存在于「当时那个工作区」。
 * 换机器、新装一份插件 → 起步空规则，踩过的坑全要再踩一遍。把「插件自身用法约束」
 * 随包带出来，首启补进目标工作区。只收跨仓库成立的用法约束，不收某个仓库的业务规则。
 *
 * 四条铁律：
 *  ① 身份是 id，不是文本：出厂文件每条带不可变 `id`（契约，永不变更），写入 rules.json 时落到
 *     规则条目的 `factoryId`。判定「已有」按 factoryId 比，不比文本 —— 文本恰恰是用户可以改的部分，
 *     拿它当身份会让「改写一条规则」变成「多出一条规则」。
 *  ② 只补缺、不覆盖：已存在就不动，保留用户自己的 text/tags/scope/顺序（旧数据按文本命中时只补盖
 *     factoryId，不改其它字段）。
 *  ③ 删过的不复活：removeRule 只把删掉的出厂规则的 `factoryId` 记进 rules.json 的
 *     `disabledFactoryRules`（#99 起，写入侧不再产生文本键）；这里读侧仍两种形态都认 ——
 *     老数据（#95 及更早）记的是归一化文本，只为不复活那些已删条目。已知上限：无 `factoryId`
 *     的 `source:'factory'` 老条目删除不记账，下次启动会被正文补回。
 *  ④ 出厂规则不算自动规则（source='factory'，不是 `lesson:` 前缀）：计入 MAX_RULES 总量，
 *     但不占 AUTO_BUDGET_CHARS，不参与自动轮转/自动归档，只能显式删除；到顶返回 skipped:'budget'。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 exports.default）。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  MAX_TAG, MAX_TEXT, autoBudgetRefusal, dedupeKey, loadRules, normalizeScope, rulesPath, writeRulesDoc,
} from './concerto-rules.js';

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
  const seenIds = new Set();
  const out = [];
  for (const r of list) {
    if (!r || typeof r.text !== 'string' || !r.text.trim()) continue;
    // id 是身份契约：缺 id 或 id 重复的条目当坏条目跳过，不让它污染判定（也不炸启动）。
    const id = typeof r.id === 'string' ? r.id.trim() : '';
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    out.push({
      id,
      text: String(r.text).replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT),
      tags: normTags(r.tags),
      scope: normalizeScope(r.scope),
    });
  }
  return out;
}

function newRuleId(now) {
  return `r-f${now.toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`;
}

/**
 * 把出厂规则补进某工作区的 rules.json。
 * @param {string} workspaceRoot
 * @param {{disabled?:boolean, file?:string}} [opts] disabled = config.disableFactoryRules
 * @returns {{added:number, existed:number, disabled:number, stamped:number, skipped?:string}}
 */
export async function ensureFactoryRules(workspaceRoot, opts = {}) {
  if (opts.disabled) return { added: 0, existed: 0, disabled: 0, skipped: 'disableFactoryRules' };
  const factory = loadFactoryRules(opts.file);
  if (!factory.length) return { added: 0, existed: 0, disabled: 0, skipped: 'no-factory-file' };

  const doc = loadRules(workspaceRoot);
  // 禁用名单两种形态并存：#95 及更早记的是归一化文本，本单起记 id。任一命中都算禁用。
  const disabledRaw = Array.isArray(doc.disabledFactoryRules) ? doc.disabledFactoryRules.map((k) => String(k)) : [];
  const disabledIds = new Set(disabledRaw);
  const disabledTexts = new Set(disabledRaw.map((k) => dedupeKey(k)));
  // 已有条目两条判定并存：先 id（新数据），再文本（#95 老数据 / 用户手写了同文规则）。
  const existingIds = new Set(doc.rules.map((r) => (typeof r.factoryId === 'string' ? r.factoryId : '')));
  const existingByText = new Map(doc.rules.map((r) => [dedupeKey(r.text), r]));
  const now = new Date();
  const reviewAfter = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000).toISOString();
  let added = 0;
  let existed = 0;
  let disabled = 0;
  let stamped = 0;
  let skipped = '';
  for (const f of factory) {
    const key = dedupeKey(f.text);
    if (disabledIds.has(f.id) || disabledTexts.has(key)) { disabled++; continue; }
    if (existingIds.has(f.id)) { existed++; continue; }
    const byText = existingByText.get(key);
    if (byText) {
      // 文本完全一致但不是靠 id 认出来的（老数据升级/用户手写了同文）：只补盖身份，不动用户字段。
      // 改写过的条目文本已不同，走不到这里 —— 所以「改写过的不再回填」仍然成立。
      if (!byText.factoryId) { byText.factoryId = f.id; existingIds.add(f.id); stamped++; }
      existed++;
      continue;
    }
    const candidate = {
      id: newRuleId(now.getTime() + added),
      factoryId: f.id,
      text: f.text,
      scope: f.scope,
      tags: f.tags,
      kind: 'factory',
      owner: 'factory',
      reviewAfter,
      answers: { blocks: '随插件出厂', without: '随插件出厂', machine: '随插件出厂' },
      createdBy: 'factory',
      createdAt: now.toISOString(),
      source: FACTORY_SOURCE,
    };
    // 与 addRule 共用同一预算判据（总数 / 自动占比 / 整块）：逐条对候选整表评估，超预算就停在
    // 这一条并如实返回 skipped:'budget'，不静默 break，也不让注入块越过 SECTION_MAX_CHARS。
    if (autoBudgetRefusal(doc.rules, candidate)) {
      skipped = 'budget';
      break;
    }
    doc.rules.push(candidate);
    existingIds.add(f.id);
    existingByText.set(key, doc.rules[doc.rules.length - 1]);
    added++;
  }
  if (added || stamped) {
    doc.updatedAt = now.toISOString();
    // 出厂规则的补齐也走唯一写入口（#182）：绕过它落盘就会漏戳，旁路认不出来。
    await writeRulesDoc(workspaceRoot, doc);
  }
  return { added, existed, disabled, stamped, ...(skipped ? { skipped } : {}) };
}

// ---------------------------------------------------------------------------
// 自检：node lib/concerto-factory-rules.js（本单核心场景：改写文本不改身份）
// ---------------------------------------------------------------------------
if (process.argv[1] && process.argv[1].endsWith('concerto-factory-rules.js')) {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const assert = (c, m) => { if (!c) throw new Error(`concerto-factory-rules demo FAIL: ${m}`); };
  const ws = mkdtempSync(join(tmpdir(), 'cs-factory-demo-'));
  try {
    const first = (await ensureFactoryRules(ws));
    assert(first.added === loadFactoryRules().length, `首次应补入全部出厂规则，实际 ${first.added}`);
    const path = rulesPath(ws);
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    const mine = doc.rules[0];
    assert(mine.factoryId, '补入的规则必须带 factoryId');
    mine.text = '用户改写后的说法';
    writeFileSync(path, JSON.stringify(doc), 'utf8');
    const second = (await ensureFactoryRules(ws));
    assert(second.added === 0, `改写文本后不该再补一条，实际 added=${second.added}`);
    assert(loadRules(ws).rules.filter((r) => r.factoryId === mine.factoryId).length === 1, '同 factoryId 只能剩一条');
    console.log('concerto-factory-rules: demo OK');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}
