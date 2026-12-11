/**
 * dsh-agent-team-autonomy / studio-workspaces —— 全局授权工作区清单。
 *
 * BH（BotHarness）场景下面板不捆绑任何工作区：仓库列表来自「授权工作区」
 * （`<用户级 coordinate 根>/workspaces.json`，数组存绝对路径；根解析见 `lib/coordinate-home.js`）。
 * 用户把目录粘贴进面板（或让 bot 调 code_studio authorize）后，该目录（及其子仓库）进入面板。
 *
 * #234：`DSH_HOME` 重定位后旧根的清单成孤儿 —— 读侧一次性回退（只读），写侧永远只写当前根。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 exports.default）。
 */
import { isAbsolute, join, resolve, sep } from 'node:path';
import { readFileSync, statSync } from 'node:fs';
import { writeFileAtomicAsync } from './fs-lock.js';
import { assertNotTestProductionWrite, coordinateFile, isRelocated, legacyCoordinateDir } from './coordinate-home.js';

export function workspacesFile() {
  return coordinateFile('workspaces.json');
}

/** 归一化一个工作区路径（存储/展示值）：必须绝对路径，去尾分隔符，保留字母大小写 */
export function normalizeWorkspace(dir) {
  const raw = String(dir ?? '').trim();
  if (!raw || !isAbsolute(raw)) return '';
  let out = raw.replace(/[\\/]+$/, '');
  try { out = resolve(out); } catch { /* 保留原样 */ }
  return out;
}

/** 比较键：win/mac 文件系统大小写不敏感，`C:\Repo` 和 `c:\repo` 才算同一个。
 * 只用于比较，绝不拿它写盘或展示（那会把用户路径降级成小写）。 */
export function workspaceKey(dir) {
  const norm = normalizeWorkspace(dir);
  return process.platform === 'win32' || process.platform === 'darwin' ? norm.toLowerCase() : norm;
}

/** 该目录是否在授权清单里（win/mac 下比较键大小写归一）。
 * 清单为空（从未配置过授权）时放行 —— 没配清单就没有要守的门，保持旧行为。 */
export function isAuthorizedWorkspace(dir) {
  const list = loadWorkspaces();
  if (!list.length) return true;
  const key = workspaceKey(dir);
  if (!key) return false;
  return list.some((w) => workspaceKey(w) === key);
}

/** 该目录是否在授权清单里 **或在其子目录**（副本 worktree 就在授权根下）。
 * 判定：比较键精确相等 → 授权根本身；否则 `rootKey + sep` 前缀命中 → 根的子目录。
 * 必须带分隔符（#140）：`C:\repo-evil` 不能被 `C:\repo` 命中。
 * 相对路径仍是 false（`workspaceKey` 对非绝对路径返回空串，不 resolve 放行）。
 * 清单为空时与 `isAuthorizedWorkspace` 一致放行。 */
export function isAuthorizedWorkspaceOrChild(dir) {
  const list = loadWorkspaces();
  if (!list.length) return true;
  const key = workspaceKey(dir);
  if (!key) return false;
  return list.some((w) => {
    const rootKey = workspaceKey(w);
    if (!rootKey) return false;
    return rootKey === key || key.startsWith(rootKey + sep);
  });
}

/**
 * 重定位前的旧清单文件（#234）。只在「按 `DSH_HOME` 重定位」时给路径：
 * `DSH_COORDINATE_DIR` 是测试/调试的显式覆盖，那时绝不回退 —— 否则跑测试会读到用户真实台账，
 * 开发机上还会让断言依赖真实 `~/.dsh/coordinate/workspaces.json` 的内容。
 */
function legacyWorkspacesFile() {
  if (!isRelocated()) return '';
  if (String(process.env.DSH_COORDINATE_DIR ?? '').trim()) return '';
  return join(legacyCoordinateDir(), 'workspaces.json');
}

/** 读文本；文件不存在或读失败都当「没有」，与旧实现的宽松口径一致。 */
function readTextOrNull(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** JSON 文本 → 保序去重的绝对路径数组（坏文件/非数组 → 空数组）。 */
function normalizeList(text) {
  let list;
  try {
    list = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const dir = normalizeWorkspace(item);
    const key = workspaceKey(dir);
    if (!dir || seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

/**
 * 读清单，带来源（#234）：`current` = 当前落点，`legacy` = 重定位前的旧落点（**只读**回退）。
 *
 * 回退只在当前文件**不存在**时发生：文件存在但坏了仍按空表处理，不拿旧数据顶替新数据。
 * 写侧（`saveWorkspaces`）永远只写 `workspacesFile()`，两张表不会各自为真；第一次写授权清单
 * 会把回退读到的旧条目一起落进新位置，旧文件原样留着。
 */
export function loadWorkspacesWithSource() {
  const current = readTextOrNull(workspacesFile());
  if (current !== null) return { list: normalizeList(current), source: 'current' };
  const legacy = legacyWorkspacesFile();
  const legacyText = legacy ? readTextOrNull(legacy) : null;
  if (legacyText !== null) return { list: normalizeList(legacyText), source: 'legacy' };
  return { list: [], source: 'current' };
}

/** 读清单（缺文件/坏文件 → 空数组，保序去重）。库内调用只要数组；来源见 `loadWorkspacesWithSource`。 */
export function loadWorkspaces() {
  return loadWorkspacesWithSource().list;
}

async function saveWorkspaces(list) {
  // #204：删掉「rename 失败就 unlink + 抛」的手写收尾；共享冲突由原语在预算内重试，
  // 超预算才抛，临时文件的清理由原语自己做。
  assertNotTestProductionWrite(workspacesFile()); // #236
  await writeFileAtomicAsync(workspacesFile(), JSON.stringify(list, null, 2));
}

/**
 * 授权一个工作区目录（必须真实存在且是目录）。已存在则原样返回。
 * @returns {{ok:boolean, dir:string, error?:string}}
 */
export async function authorizeWorkspace(dir) {
  const norm = normalizeWorkspace(dir);
  if (!norm) {
    const raw = String(dir ?? '').trim();
    return { ok: false, dir: '', error: raw ? '需要绝对路径' : '需要目录路径' };
  }
  try {
    if (!statSync(norm).isDirectory()) return { ok: false, dir: norm, error: `${norm} 不是目录` };
  } catch {
    return { ok: false, dir: norm, error: `目录不存在：${norm}` };
  }
  const list = loadWorkspaces();
  if (!list.some((w) => workspaceKey(w) === workspaceKey(norm))) {
    list.push(norm);
    await saveWorkspaces(list);
  }
  return { ok: true, dir: norm };
}

/** 撤销授权（路径按归一化匹配；不存在也算成功）。 */
export async function unauthorizeWorkspace(dir) {
  const norm = normalizeWorkspace(dir);
  if (!norm) return { ok: false, dir: '', error: '需要目录路径' };
  const list = loadWorkspaces();
  const normKey = workspaceKey(norm);
  const next = list.filter((d) => workspaceKey(d) !== normKey);
  if (next.length !== list.length) await saveWorkspaces(next);
  return { ok: true, dir: norm };
}

// ---------------------------------------------------------------------------
// 自检：临时目录跑一遍授权/去重/撤销，不碰真实 ~/.dsh。
// 落点靠 `DSH_COORDINATE_DIR` 挪走（#233：只改 HOME 已经不管用了 —— 解析只有一份）。
// ---------------------------------------------------------------------------
if (process.argv[1] && process.argv[1].endsWith('studio-workspaces.js')) {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const assert = (cond, msg) => { if (!cond) throw new Error(`studio-workspaces demo FAIL: ${msg}`); };

  const home = await mkdtemp(join(tmpdir(), 'cs-wsfile-'));
  const realDir = process.env.DSH_COORDINATE_DIR;
  process.env.DSH_COORDINATE_DIR = home;
  try {
    // 空清单
    assert(loadWorkspaces().length === 0, 'empty list');

    // 授权：不存在 → 拒
    const bad = await authorizeWorkspace(join(home, 'nope'));
    assert(bad.ok === false && bad.error.includes('不存在'), 'missing dir rejected');

    // 授权：真目录 → ok；重复授权幂等
    const wsA = await mkdtemp(join(home, 'ws-'));
    const a1 = await authorizeWorkspace(wsA);
    assert(a1.ok === true && a1.dir === normalizeWorkspace(wsA), 'authorize ok');
    const a2 = await authorizeWorkspace(wsA + '/');
    assert(a2.ok === true && loadWorkspaces().length === 1, 'dedupe via trailing separator');

    // 比较键与存储值分离：键忽略大小写，值保留原样（win/mac 才有大小写不敏感文件系统）
    if (process.platform === 'win32' || process.platform === 'darwin') {
      const upper = wsA.toUpperCase();
      const lower = wsA.toLowerCase();
      assert(workspaceKey(upper) === workspaceKey(lower), 'workspaceKey is case-insensitive on win/mac');
      assert(normalizeWorkspace(upper) === upper, 'normalizeWorkspace keeps letter case');
    }

    // 再授权一个
    const wsB = await mkdtemp(join(home, 'ws-'));
    await authorizeWorkspace(wsB);
    assert(loadWorkspaces().length === 2, 'two workspaces');

    // 相对路径拒绝（面板/bot 都该给绝对路径）
    const rel = await authorizeWorkspace('.');
    assert(rel.ok === false && rel.error.includes('绝对'), 'relative path rejected');

    // 撤销
    const rm = await unauthorizeWorkspace(wsA);
    assert(rm.ok === true && loadWorkspaces().length === 1, 'unauthorize removes one');
    const rm2 = await unauthorizeWorkspace(wsA);
    assert(rm2.ok === true && loadWorkspaces().length === 1, 'unauthorize idempotent');

    console.log('studio-workspaces: demo OK');
  } finally {
    if (realDir === undefined) delete process.env.DSH_COORDINATE_DIR;
    else process.env.DSH_COORDINATE_DIR = realDir;
  }
}
