/**
 * concerto / concerto-projects —— 多项目（多仓库）清单，给信使与主管用。
 *
 * 我们假设的拓扑：一个项目 = 一个仓库 = 一个主管（Agent 会话或 Bot）。
 * 主管只看得见自己仓库的 `.Concerto`，不知道别的项目在干什么；
 * 这份清单就是它抬头看别人时用的那张表。
 *
 * 存放：`~/.dsh/coordinate/projects.json`（用户级，不进任何仓库）
 *   { version:1, projects:[{ name, path, blurb, directorSessionId, addedAt }] }
 *
 * 清单是「发现 + 覆盖」两层：
 *   - 发现：授权工作区（workspaces.json）里本身是 git 仓的目录，以及它的**一级**子仓
 *     （只管一层 —— 再深就是别人的目录结构，不该猜）
 *   - 覆盖：projects.json 里同路径的条目提供 name/blurb/directorSessionId
 *
 * 硬约束：不要加 `export default`。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { loadWorkspaces } from './concerto-workspaces.js';
import { openItemsText } from './concerto-open-items.js';
import { writeFileAtomicAsync } from './fs-lock.js';
import { assertNotTestProductionWrite, coordinateFile } from './coordinate-home.js';

export const PROJECTS_FILE = 'projects.json';

export function projectsFile() {
  return coordinateFile(PROJECTS_FILE);
}

function isGitRepo(dir) {
  try { return existsSync(join(dir, '.git')); } catch { return false; }
}

function keyOf(dir) {
  const abs = (() => { try { return resolve(String(dir ?? '')); } catch { return String(dir ?? ''); } })();
  return process.platform === 'win32' || process.platform === 'darwin' ? abs.toLowerCase() : abs;
}

/** 读 projects.json 的原始条目（不发现、不合并）。坏文件当空表。 */
export function readProjectFile(file = projectsFile()) {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return Array.isArray(v?.projects) ? v.projects : [];
  } catch {
    return [];
  }
}

async function writeProjectFile(projects, file = projectsFile()) {
  const body = { version: 1, updatedAt: new Date().toISOString(), projects };
  // #204：删掉「rename 失败就非原子 writeFile」的降级；冲突交给原语在预算内重试。
  assertNotTestProductionWrite(file); // #236
  await writeFileAtomicAsync(file, `${JSON.stringify(body, null, 2)}\n`);
  return body;
}

/**
 * 发现项目：授权工作区本身是 git 仓就收它，否则收它的一级子仓（去重、保序）。
 * @param {string[]} [workspaces] 省略则读 workspaces.json
 */
export function discoverProjects(workspaces = loadWorkspaces()) {
  const out = [];
  const seen = new Set();
  const push = (dir) => {
    const k = keyOf(dir);
    if (!k || seen.has(k)) return;
    seen.add(k);
    out.push(dir);
  };
  for (const ws of workspaces) {
    if (!ws) continue;
    if (isGitRepo(ws)) { push(ws); continue; }
    let names = [];
    try {
      names = readdirSync(ws, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch { names = []; }
    for (const name of names) {
      const dir = join(ws, name);
      if (isGitRepo(dir)) push(dir);
    }
  }
  return out;
}

/**
 * 合并后的项目清单：发现的项目 + projects.json 里的覆盖信息。
 * projects.json 里有、但发现不到的项目也保留（路径可能暂时不在授权清单里）。
 * @param {{workspaces?:string[], file?:string}} [opts]
 */
export function loadProjects(opts = {}) {
  const file = opts.file ?? projectsFile();
  const saved = readProjectFile(file);
  const byKey = new Map();
  for (const p of saved) {
    const path = String(p?.path ?? '').trim();
    if (!path) continue;
    byKey.set(keyOf(path), {
      name: String(p.name ?? '').trim() || basename(path),
      path,
      blurb: String(p.blurb ?? ''),
      directorSessionId: String(p.directorSessionId ?? ''),
      addedAt: String(p.addedAt ?? ''),
    });
  }
  const discovered = opts.workspaces === undefined ? loadWorkspaces() : opts.workspaces;
  const out = [];
  const seen = new Set();
  for (const dir of discoverProjects(discovered)) {
    const k = keyOf(dir);
    seen.add(k);
    out.push(byKey.get(k) ?? { name: basename(dir), path: dir, blurb: '', directorSessionId: '', addedAt: '' });
  }
  for (const [k, p] of byKey) if (!seen.has(k)) out.push(p);
  return out;
}

/**
 * #282：'director' 的稳定地址 = 本项目在 projects.json 登记的 directorSessionId。
 * 只认这一个稳定键；其它 to 原样当会话 id，拿不到返回 ''（由 deliver 退回 parent）。
 * opts 透传 loadProjects，便于测试指定清单文件与授权工作区。
 */
export function resolveRecipient(to, opts = {}) {
  const key = String(to ?? '').trim();
  if (key !== 'director') return key;
  const cwdKey = keyOf(process.cwd());
  const hit = loadProjects(opts).find((p) => keyOf(p?.path) === cwdKey);
  return String(hit?.directorSessionId ?? '').trim();
}

/** 写回一条项目覆盖信息（name/blurb/directorSessionId 任一）。 */
export async function upsertProject(patch, file = projectsFile()) {
  const path = String(patch?.path ?? '').trim();
  if (!path) throw new TypeError('upsertProject: path 必填');
  const list = readProjectFile(file);
  const k = keyOf(path);
  const i = list.findIndex((p) => keyOf(p?.path) === k);
  const prev = i === -1 ? { path, name: basename(path), blurb: '', directorSessionId: '', addedAt: new Date().toISOString() } : list[i];
  const next = {
    ...prev,
    path,
    ...(patch.name !== undefined ? { name: String(patch.name) } : {}),
    ...(patch.blurb !== undefined ? { blurb: String(patch.blurb) } : {}),
    ...(patch.directorSessionId !== undefined ? { directorSessionId: String(patch.directorSessionId) } : {}),
  };
  if (i === -1) list.push(next); else list[i] = next;
  await writeProjectFile(list, file);
  return next;
}

/**
 * 按名字/路径片段找项目。空查询返回 null（调用方按「全部」处理）。
 * 匹配优先级：路径全等 > 名字全等 > 名字含 > 路径含。
 */
export function findProject(projects, query) {
  const q = String(query ?? '').trim();
  if (!q) return null;
  const qk = keyOf(q);
  const lower = q.toLowerCase();
  const byPath = projects.find((p) => keyOf(p.path) === qk);
  if (byPath) return byPath;
  const byName = projects.find((p) => p.name.toLowerCase() === lower);
  if (byName) return byName;
  const nameContains = projects.filter((p) => p.name.toLowerCase().includes(lower));
  if (nameContains.length === 1) return nameContains[0];
  const pathContains = projects.filter((p) => p.path.toLowerCase().includes(lower));
  if (pathContains.length === 1) return pathContains[0];
  return null;
}

/** 歧义候选（findProject 返回 null 时给调用方列出「你要找哪个」）。 */
export function projectCandidates(projects, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return [];
  return projects.filter((p) => p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q));
}

const ids = (list, field = 'id') => (list.length ? list.map((x) => `#${x[field]}`).join(' ') : '—');

/**
 * 信使的汇总文本：每个项目一行现场。读不到现场的行标 `（无现场）`。
 * @param {Array<{name:string,path:string}>} projects
 * @param {(repoRoot:string)=>{inFlight?:Array,awaitingMe?:Array,stuck?:Array}} readLive
 */
export function projectsDigest(projects, readLive) {
  if (!projects.length) return '（还没有项目：授权一个工作区，或 messenger 时带 dir=<仓库路径>）';
  const lines = [`## 项目现场（${projects.length} 个）`];
  for (const p of projects) {
    let live = {};
    try { live = readLive(p.path) ?? {}; } catch { live = {}; }
    const inFlight = Array.isArray(live.inFlight) ? live.inFlight : [];
    const awaiting = Array.isArray(live.awaitingMe) ? live.awaitingMe : [];
    const stuck = Array.isArray(live.stuck) ? live.stuck : [];
    const oi = live.openItems && typeof live.openItems === 'object' ? live.openItems : {};
    const oiText = openItemsText(oi);
    const has = inFlight.length || awaiting.length || stuck.length
      || Boolean(oi.changed || oi.stale || oi.unverified);
    if (!has) {
      lines.push(`- **${p.name}**（无现场）${p.blurb ? ` — ${p.blurb}` : ''}`);
      continue;
    }
    const bits = [];
    if (inFlight.length) bits.push(`在飞 ${ids(inFlight)}`);
    if (awaiting.length) bits.push(`等拍板 ${ids(awaiting)}`);
    if (stuck.length) bits.push(`挂了 ${ids(stuck)}`);
    // 待办只在有变化/挂太久/核不了时占位；安安静静的不值得信使一行。
    if (oiText && (oi.changed || oi.stale || oi.unverified)) bits.push(oiText);
    lines.push(`- **${p.name}** — ${bits.join('；')}${p.directorSessionId ? '' : '（未绑定主管会话）'}`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 自检：node lib/concerto-projects.js
// ---------------------------------------------------------------------------
if (process.argv[1] && process.argv[1].endsWith('concerto-projects.js')) {
  const { mkdtempSync, mkdirSync: mk } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const assert = (cond, msg) => { if (!cond) throw new Error(`concerto-projects demo FAIL: ${msg}`); };

  const root = mkdtempSync(join(tmpdir(), 'cs-proj-'));
  const file = join(root, 'projects.json');
  const ws = join(root, 'ws');
  // 叶子名带随机后缀（#381）：findProject 的兜底会拿整条绝对路径做子串匹配，
  // 两个夹具又共享同一个临时根；临时根里只要含 'alp'，片段查询就会同时命中两者 → null。
  const tag = basename(root);
  const repoA = join(ws, `alpha-${tag}`);
  const repoB = join(ws, `beta-${tag}`);
  const repoC = join(ws, 'not-a-repo');
  mk(repoA, { recursive: true }); mk(join(repoA, '.git'), { recursive: true });
  mk(repoB, { recursive: true }); mk(join(repoB, '.git'), { recursive: true });
  mk(repoC, { recursive: true });

  // 一层发现：只收直接是 git 仓的子目录
  const found = discoverProjects([ws]);
  assert(found.length === 2, `发现 2 个仓（实际 ${found.length}）`);

  // 合并：发现 + 覆盖
  let list = loadProjects({ workspaces: [ws], file });
  assert(list.map((p) => p.name).sort().join(',') === [`alpha-${tag}`, `beta-${tag}`].sort().join(','), '默认名=目录名');
  await upsertProject({ path: repoA, name: '阿尔法', blurb: '前端', directorSessionId: 'S-alpha' }, file);
  list = loadProjects({ workspaces: [ws], file });
  const alpha = list.find((p) => p.name === '阿尔法');
  assert(alpha && alpha.blurb === '前端' && alpha.directorSessionId === 'S-alpha', '覆盖生效');

  // 查项目
  assert(findProject(list, '阿尔法')?.path === repoA, '按名字查');
  assert(findProject(list, repoB)?.name === `beta-${tag}`, '按路径查');
  // 片段查询只用本夹具独有的那段，不用 'alp'/'beta' 这种会被临时根命中的词（#381）
  assert(findProject(list, `alpha-${tag}`)?.path === repoA, '唯一片段命中');
  assert(findProject(list, `beta-${tag}`)?.path === repoB, '片段不串到另一个夹具');
  assert(findProject(list, '') === null, '空查询 → null');
  assert(projectCandidates(list, 'zzz').length === 0, '无候选');

  // 汇总
  const live = (repo) => (repo === repoA
    ? { inFlight: [{ id: '7' }], awaitingMe: [{ id: '8', why: '等合并' }], stuck: [] }
    : {});
  const digest = projectsDigest(list, live);
  assert(digest.includes('#7') && digest.includes('等拍板 #8'), '汇总带在飞与等拍板');
  assert(digest.includes(`**beta-${tag}**（无现场）`), '无现场标注');
  // 待办（issue #42）：机器报变了/挂太久时，信使汇总要带出来。
  const digestOpen = projectsDigest(list, () => ({ openItems: { total: 2, changed: 1, stale: 1 } }));
  assert(digestOpen.includes('待办 共 2 · 变了 1 · 挂太久 1'), '汇总带待办: ' + digestOpen);
  assert(!projectsDigest(list, () => ({ openItems: { total: 1, changed: 0, stale: 0, unverified: 0 } })).includes('待办'), '安静待办不占行');
  assert(projectsDigest([], () => ({})).includes('还没有项目'), '空清单提示');

  // 只存文件里的、发现不到的也保留
  await upsertProject({ path: join(root, 'elsewhere'), name: '外部' }, file);
  list = loadProjects({ workspaces: [ws], file });
  assert(list.some((p) => p.name === '外部'), '清单里的孤儿项目保留');

  console.log('concerto-projects: demo OK');
}
