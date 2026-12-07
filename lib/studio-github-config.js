/**
 * dsh-agent-team-autonomy / studio-github-config —— 配置、token 与认证拼装。
 *
 * 从 studio-github 拆出的纯配置层（原文件注释的搬家，零行为变化）：
 *   - github.json / github-token 的路径与读写（工作区级 + 会话级变体）
 *   - parseRepoSlug / normalizeGithub / foldersFromMarker / githubPublic 等纯函数
 *   - ghHeaders：GitHub API 请求头拼装（读侧与回写侧共用）
 *
 * PAT 单独存 <repo>/.coordinate/github-token（纯文本一行），**不进 github.json、
 * 不进版本库**（.coordinate/ 已 gitignore）。client 的 Tab 只读 github.json 里的
 * hasToken 布尔，永远拿不到明文。
 *
 * 格式（github.json）：
 *   {
 *     "enabled": true,
 *     "repo": "owner/name",     // 也接受完整 URL
 *     "labels": "",             // 可选：只拉带这些标签的 issue（逗号分隔）
 *     "assignee": "",           // 可选：只拉指派给某人的
 *     "intervalMs": 120000
 *   }
 * 是否已存 token 由 github-token 文件是否存在决定（loadGithub 返回 hasToken）。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 取 default）。
 */
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { CODE_STUDIO_DIR as STUDIO_DIR } from './studio-workspace.js';
export { STUDIO_DIR };
export const GITHUB_FILE = 'github.json';
export const TOKEN_FILE = 'github-token';
export const DEFAULT_INTERVAL_MS = 120000;
export const MIN_INTERVAL_MS = 30000;
export const API_BASE = 'https://api.github.com';

/** 工作区级配置：<repo>/.coordinate/github.json 与 github-token。 */
function githubPath(repoRoot) { return join(repoRoot, STUDIO_DIR, GITHUB_FILE); }
function tokenPath(repoRoot) { return join(repoRoot, STUDIO_DIR, TOKEN_FILE); }

/* ── 会话级变体：直接把 github.json / github-token 放到给定目录（.coordinate/sessions/<sid>/） ── */
function githubFileIn(dir) { return join(dir, GITHUB_FILE); }
function tokenFileIn(dir) { return join(dir, TOKEN_FILE); }

/** 从任意目录读 github.json（与 loadGithub 同构，但 dir 就是「放配置的目录」）。
 *  hasToken 反映「生效的 PAT」：优先本目录 token，其次 workspaceRoot/.coordinate/github-token。 */
export async function loadGithubFrom(dir, workspaceRoot) {
  let text;
  try { text = await readFile(githubFileIn(dir), 'utf8'); } catch { return null; }
  let obj;
  try { obj = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { return null; }
  const cfg = normalizeGithub(obj);
  return { ...cfg, hasToken: !!(await loadTokenFrom(dir, workspaceRoot)) };
}

/** 写 github.json 到指定目录（patch.token 仍写「该目录同级的 token 或回退工作区级」，此处只落 json）。 */
export async function saveGithubTo(dir, patch = {}) {
  const { token, ...rest } = patch && typeof patch === 'object' ? patch : {};
  if (token !== undefined) {
    const f = tokenFileIn(dir);
    const v = String(token ?? '').trim();
    if (!v) await unlink(f).catch(() => {});
    else { await mkdir(dir, { recursive: true }); try { await writeFile(f, v, { encoding: 'utf8', mode: 0o600 }); } catch { await writeFile(f, v, 'utf8'); } }
  }
  const prev = await loadGithubFrom(dir);
  const base = prev ? { ...prev } : {};
  delete base.hasToken;
  const next = normalizeGithub({ ...base, ...rest });
  const file = githubFileIn(dir);
  await mkdir(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(next, null, 2), 'utf8');
  try { await rename(tmp, file); } catch (error) { await unlink(tmp).catch(() => {}); throw error; }
  const hasToken = !!((await readFile(tokenFileIn(dir), 'utf8').catch(() => '')).trim());
  return { ...next, hasToken };
}

/** 读指定目录下的 token（先会话目录，再回退 workspaceRoot/.coordinate/github-token）。 */
export async function loadTokenFrom(dir, workspaceRoot) {
  try { const t = (await readFile(tokenFileIn(dir), 'utf8')).trim(); if (t) return t; } catch { /* 落回退 */ }
  return loadGithubToken(workspaceRoot ?? dir);
}

/** 从 "owner/name"、"https://github.com/owner/name" 或 "git@github.com:owner/name.git" 里取 owner/repo。 */
export function parseRepoSlug(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  const s = raw
    .replace(/^git@github\.com:/i, '')
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  const m = s.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/);
  return m ? { owner: m[1], repo: m[2], slug: `${m[1]}/${m[2]}` } : null;
}

/** 把任意输入规整成合法配置（不含 token —— token 单独存 github-token 文件）。 */
export function normalizeGithub(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  let intervalMs = Number(input.intervalMs);
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) intervalMs = DEFAULT_INTERVAL_MS;
  if (intervalMs < MIN_INTERVAL_MS) intervalMs = MIN_INTERVAL_MS;
  const parsed = parseRepoSlug(input.repo);
  return {
    enabled: input.enabled === true && !!parsed,
    autoMerge: input.autoMerge === true,
    repo: parsed ? parsed.slug : '',
    labels: String(input.labels ?? '').trim(),
    assignee: String(input.assignee ?? '').trim(),
    intervalMs,
  };
}

/** 读 PAT（无则空串）。 */
export async function loadGithubToken(repoRoot) {
  try {
    const text = (await readFile(tokenPath(repoRoot), 'utf8')).trim();
    return text || '';
  } catch { return ''; }
}

/** 存/清 PAT（空串 = 删除）。返回写入后的值。 */
export async function saveGithubToken(repoRoot, token) {
  const file = tokenPath(repoRoot);
  const value = String(token ?? '').trim();
  if (!value) { await unlink(file).catch(() => {}); return ''; }
  await mkdir(dirname(file), { recursive: true });
  try { await writeFile(file, value, { encoding: 'utf8', mode: 0o600 }); }
  catch { await writeFile(file, value, 'utf8'); } // 某些 FS 不支持 mode，退回普通写
  return value;
}

/** 读配置；不存在/坏 → null。带 hasToken（不返回明文）。 */
export async function loadGithub(repoRoot) {
  let text;
  try { text = await readFile(githubPath(repoRoot), 'utf8'); } catch { return null; }
  let obj;
  try { obj = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { return null; }
  const cfg = normalizeGithub(obj);
  return { ...cfg, hasToken: !!(await loadGithubToken(repoRoot)) };
}

/**
 * 写配置（原子 tmp+rename），返回规整后的值（含 hasToken）。
 * patch.token 若给 → 写进 github-token 文件，**不写进 github.json**。
 */
export async function saveGithub(repoRoot, patch = {}) {
  const { token, ...rest } = patch && typeof patch === 'object' ? patch : {};
  if (token !== undefined) await saveGithubToken(repoRoot, token);
  const prev = await loadGithub(repoRoot);
  const base = prev ? { ...prev } : {};
  delete base.hasToken;
  const next = normalizeGithub({ ...base, ...rest });
  const file = githubPath(repoRoot);
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(next, null, 2), 'utf8');
  try { await rename(tmp, file); } catch (error) { await unlink(tmp).catch(() => {}); throw error; }
  return { ...next, hasToken: !!(await loadGithubToken(repoRoot)) };
}

/**
 * 只认显式 `folders:` 标记抽文件夹：`folders: src/a, src/b` 或 `<!-- folders: src/a, src/b -->`。
 * 正文里的路径不是证据 —— 散文里任何带斜杠的短语（`import/export`、`schema/i`、`lib/x.js:14-21`）
 * 都不是这单该碰的目录，留给 semanticRoute 当路由提示，不进写域。
 * 取值只到行尾或 `>` 为止（`folders: src/a > 说明` 仍取 `src/a`），行内 HTML 注释整段剔掉。
 * @returns {string[]}
 */
export function foldersFromMarker(text) {
  const body = String(text ?? '');
  // 先捕获到行尾，再按分隔符裁剪 —— 不在捕获组里排除 `>`：值里一出现 `>`（哪怕不是 `-->`）
  // 就会让正则整条匹配不上，显式声明的写域静默丢失（比抽垃圾更危险）。
  const line = (body.match(/(?:<!--\s*)?folders?\s*[:：]\s*([^\n]*)/im) || [])[1];
  const value = line == null ? '' : line.split('-->')[0].split('<!--')[0].split('>')[0];
  const out = new Set();
  if (value) {
    for (const part of value.split(/[,，、\s]+/)) {
      // 去掉包裹符（引号/反引号/方括号/圆括号含全角），`<!-- folders: src/a) -->` 不该把 `)` 带进目录名。
      const f = part.replace(/[`'"[\]()（）]/g, '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').trim();
      // `<!-- folders: src/a) -->` 的 `-` 残渣同理：只剩标点的片段不是目录。
      if (f && !/^[^\p{L}\p{N}]+$/u.test(f)) out.add(f);
    }
  }
  return [...out].slice(0, 12);
}

/** 只看 github.json 里的字段（不含 hasToken）——给只能读文件的客户端用。 */
export function githubPublic(config) {
  const raw = config && typeof config === 'object' ? config : {};
  return {
    enabled: raw.enabled === true,
    autoMerge: raw.autoMerge === true,
    repo: String(raw.repo ?? ''),
    labels: String(raw.labels ?? ''),
    assignee: String(raw.assignee ?? ''),
    intervalMs: Number(raw.intervalMs) || DEFAULT_INTERVAL_MS,
  };
}

/** 拼接 GitHub API 基础头（含 token）。 */
export function ghHeaders(token) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'dsh-agent-team-autonomy' };
  const t = String(token ?? '').trim();
  if (t) headers.Authorization = `Bearer ${t}`;
  return headers;
}
