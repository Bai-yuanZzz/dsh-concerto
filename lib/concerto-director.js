/**
 * concerto / concerto-director —— 「主管是谁」这一层身份。
 *
 * 为什么要单独一层：以前记忆/锚点都直接拿会话 id 当身份，而会话是会换的
 * （换会话、fork、Bot 模式每次新开）。换了之后记忆就断，得靠 `inheritFrom` 链
 * 一路指回旧会话，链一长就脆。
 *
 * 现在的三层键（Bot 模式接入时不用改上层任何代码）：
 *   项目   = 仓库路径（`concertoRootOf`）
 *   主管   = `directorKeyOf`：Agent 模式是根会话 id，Bot 模式是 `bot:<slug>`
 *   会话   = 宿主给的 sid，只用于投递与归档，**不再进任何记忆路径**
 *
 * 模式判定保持显式（环境变量），不猜：Bot 适配时就加 `lib/adapters/botharness.js`
 * 把 CS_DIRECTOR_MODE/CS_BOT_SLUG 填上即可。
 *
 * 硬约束：不要加 `export default`。
 */
import { readFileSync } from 'node:fs';
import { resolveMemoryRootSync } from './concerto-workspace.js';
import { coordinateFile } from './coordinate-home.js';

export const DIRECTOR_MODES = ['agent', 'bot'];

/**
 * Bot 模式的用户级绑定表：{ "bot:<slug>": { repo } }（Agent 模式不读它）。
 * 路径每次调用求值（#233）：过去是 import 期 `DSH_HOME || USERPROFILE`，与其它写点各算一套。
 */
export function bindingsFile() {
  return coordinateFile('bindings.json');
}

export function normalizeSlug(value) {
  return String(value ?? '').trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
}

/** 当前是哪种主管模式。默认 agent；`CS_DIRECTOR_MODE=bot` 走 Bot。 */
export function directorMode(env = process.env) {
  const m = String(env?.CS_DIRECTOR_MODE ?? '').trim().toLowerCase();
  return m === 'bot' ? 'bot' : 'agent';
}

/**
 * 主管身份键。Agent 模式取 inheritFrom 链的根会话 id（换会话后仍是同一个主管）；
 * Bot 模式取 `bot:<slug>`（Bot 的记忆仓跟 slug 走，与会话无关）。
 * 取不到就返回 ''，调用方按「没有主管身份」降级，不要瞎编一个。
 */
export function directorKeyOf(workspaceRoot, header, env = process.env) {
  if (directorMode(env) === 'bot') {
    const slug = normalizeSlug(env?.CS_BOT_SLUG);
    return slug ? `bot:${slug}` : '';
  }
  const sid = String(header?.id ?? '').trim();
  if (!sid) return '';
  try {
    return resolveMemoryRootSync(workspaceRoot, sid).rootSessionId || sid;
  } catch {
    return sid;
  }
}

/** 读用户级绑定表；缺文件/坏文件一律当空表。 */
export function loadBindings(file = bindingsFile()) {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/**
 * 项目根（= 记忆与 `.Concerto` 所在目录）。
 * Agent 模式：会话 cwd 就是项目根。
 * Bot 模式：Orchestrator 的 cwd 是它的记忆仓，不是业务仓 → 必须查绑定表。
 * 查不到返回 ''（调用方据此跳过记忆注入，而不是把记忆写进错的地方）。
 */
export function concertoRootOf(header, opts = {}) {
  const env = opts.env ?? process.env;
  const cwd = String(header?.cwd ?? '').trim();
  if (directorMode(env) !== 'bot') return cwd;
  const key = directorKeyOf(cwd, header, env);
  if (!key) return '';
  const row = (opts.bindings ?? loadBindings(opts.bindingsFile))[key];
  return String(row?.repo ?? '').trim();
}

// ---------------------------------------------------------------------------
// 自检：node lib/concerto-director.js
// ---------------------------------------------------------------------------
if (process.argv[1] && process.argv[1].endsWith('concerto-director.js')) {
  const assert = (cond, msg) => { if (!cond) throw new Error(`concerto-director demo FAIL: ${msg}`); };

  assert(directorMode({}) === 'agent', '默认 agent');
  assert(directorMode({ CS_DIRECTOR_MODE: 'BOT' }) === 'bot', '显式 bot');

  // Agent 模式：身份=会话 id（这里没有 index.json，resolveMemoryRootSync 退回自身）
  assert(directorKeyOf('C:/tmp/none', { id: 'S1' }, {}) === 'S1', 'agent key = sid');
  assert(directorKeyOf('C:/tmp/none', { id: '' }, {}) === '', '没有 sid → 空');

  // Bot 模式：身份=slug，与 sid 完全无关
  const botEnv = { CS_DIRECTOR_MODE: 'bot', CS_BOT_SLUG: 'arch/lead' };
  assert(directorKeyOf('ignored', { id: 'S9' }, botEnv) === 'bot:arch-lead', 'bot key = bot:<slug>');
  assert(directorKeyOf('ignored', { id: 'S9' }, { CS_DIRECTOR_MODE: 'bot' }) === '', 'bot 无 slug → 空');

  // 项目根：Agent 模式=cwd；Bot 模式=绑定表
  assert(concertoRootOf({ cwd: 'C:/repo' }, { env: {} }) === 'C:/repo', 'agent root = cwd');
  const bindings = { 'bot:arch-lead': { repo: 'C:/work/biz' } };
  assert(concertoRootOf({ cwd: 'C:/mem' }, { env: botEnv, bindings }) === 'C:/work/biz', 'bot root = binding');
  assert(concertoRootOf({ cwd: 'C:/mem' }, { env: { ...botEnv, CS_BOT_SLUG: 'nobody' }, bindings }) === '', '未绑定 → 空');

  assert(normalizeSlug(' a b/c ') === 'a-b-c', 'slug 归一');

  console.log('concerto-director: demo OK');
}
