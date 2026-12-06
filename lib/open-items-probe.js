/**
 * dsh-agent-team-autonomy / open-items-probe —— 机器比对：probe 三种、结果判定、台账关联、视图行
 * （自 lib/studio-open-items.js 拆出，纯搬家，零行为变化）。
 *
 * 机器只回答「和上次比变了没有」（probe，本地毫秒级），人按记忆回答「这算不算完成」
 * （verifiedAt）。机器永不下完成结论，也永不清除。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 default）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { dirname, isAbsolute, resolve } from 'node:path';
import { openRoot, normalizeItem } from './open-items-store.js';

/** verifiedAt 超过 7 天没复核 → stale（心跳/面板要报出来，不许无声无息挂着）。 */
export const STALE_MS = 7 * 24 * 60 * 60 * 1000;
const GIT_TIMEOUT_MS = 5000;

function probePathOf(root, p) {
  const raw = String(p ?? '').trim();
  if (!raw) return '';
  return isAbsolute(raw) ? raw : resolve(openRoot(root), raw);
}

/** repo 可给绝对路径、名字（本仓根或其兄弟目录下的同名目录）；空 = 本仓根。 */
function repoDirOf(root, repo) {
  const raw = String(repo ?? '').trim();
  if (!raw) return openRoot(root);
  if (isAbsolute(raw)) return existsSync(raw) ? raw : '';
  const base = openRoot(root);
  for (const dir of [resolve(base, raw), resolve(dirname(base), raw)]) {
    if (existsSync(dir)) return dir;
  }
  return '';
}

/**
 * 跑一次 probe。三种，全部本地毫秒级：
 *   {kind:'path', path}                 → present / absent
 *   {kind:'hash', path}                 → sha256 前 16 位 / absent
 *   {kind:'git-contains', repo, sha}    → yes / no / absent
 * `ok:false` 表示「跑不动」（路径没了、git 报错、未知 kind）→ 上层判 unverifiable，不划掉。
 * @returns {{ok:boolean, value:string, reason?:string}}
 */
export function runProbe(probe, root) {
  const kind = String(probe?.kind ?? '').trim().toLowerCase();
  try {
    if (kind === 'path') {
      const file = probePathOf(root, probe?.path);
      if (!file) return { ok: false, value: 'absent', reason: 'probe.path 缺失' };
      return { ok: true, value: existsSync(file) ? 'present' : 'absent' };
    }
    if (kind === 'hash') {
      const file = probePathOf(root, probe?.path);
      if (!file) return { ok: false, value: 'absent', reason: 'probe.path 缺失' };
      if (!existsSync(file)) return { ok: true, value: 'absent' };
      return { ok: true, value: createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 16) };
    }
    if (kind === 'git-contains') {
      const dir = repoDirOf(root, probe?.repo);
      const sha = String(probe?.sha ?? '').trim();
      if (!dir) return { ok: false, value: 'absent', reason: '找不到 repo' };
      if (!sha) return { ok: false, value: 'absent', reason: 'probe.sha 缺失' };
      try {
        execFileSync('git', ['-C', dir, 'merge-base', '--is-ancestor', sha, 'HEAD'], {
          stdio: 'ignore', timeout: GIT_TIMEOUT_MS, windowsHide: true,
        });
        return { ok: true, value: 'yes' };
      } catch (error) {
        // 退出码 1 = 确实不是祖先（合法结论）；128/超时等 = 跑不动。
        if (error?.status === 1) return { ok: true, value: 'no' };
        return { ok: false, value: 'absent', reason: `git 跑不动（${error?.status ?? error?.message ?? 'error'}）` };
      }
    }
    return { ok: false, value: 'absent', reason: `未知 probe kind：${kind || '(空)'}` };
  } catch (error) {
    return { ok: false, value: 'absent', reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 对照 snapshot 判 unchanged / changed / unverifiable。纯函数（probe 可注入，好测）。
 * 无 probe、无 snapshot 的条目一律 unverifiable —— 没有基线就谈不上「变了没有」。
 * @returns {Array<{key,title,state,value,reason}>}
 */
export function evaluateProbes(items, { root, probe = runProbe } = {}) {
  const rows = [];
  for (const item of Array.isArray(items) ? items : []) {
    const it = normalizeItem(item);
    if (!it) continue;
    if (!it.probe || !it.snapshot) {
      rows.push({ key: it.key, title: it.title, state: 'unverifiable', value: it.snapshot?.value ?? 'absent', reason: '无 probe 或无基线' });
      continue;
    }
    const res = typeof probe === 'function' ? probe(it.probe, root) : { ok: false, value: 'absent' };
    if (!res || res.ok === false) {
      rows.push({ key: it.key, title: it.title, state: 'unverifiable', value: String(res?.value ?? 'absent'), reason: String(res?.reason ?? '') });
      continue;
    }
    const same = String(res.value) === String(it.snapshot.value);
    rows.push({ key: it.key, title: it.title, state: same ? 'unchanged' : 'changed', value: String(res.value), reason: '' });
  }
  return rows;
}

/**
 * 变了之后对台账：这条待办的关联单是「都做完」还是「还在飞」还是「压根没开单」。
 * @param {string} key 待办主键
 * @param {Array} issues 台账里的单（issue.openRef.key 对上即算关联）
 * @returns {'readyToClear'|'inProgress'|'noIssue'}
 */
export function linkOf(key, issues) {
  const id = String(key ?? '').trim();
  const related = (Array.isArray(issues) ? issues : [])
    .filter((issue) => String(issue?.openRef?.key ?? '').trim() === id);
  if (!related.length) return 'noIssue';
  const allDone = related.every((issue) => String(issue?.status ?? '').toUpperCase() === 'DONE');
  return allDone ? 'readyToClear' : 'inProgress';
}

/** 把比对结果与条目拼成视图行：补 stale / neverVerified（三档，别混一档）与 link。 */
export function decorateRows(items, results, now = Date.now()) {
  const rows = [];
  const byKey = results && typeof results === 'object' ? results : {};
  for (const it of (Array.isArray(items) ? items : []).map(normalizeItem).filter(Boolean)) {
    const cached = byKey[it.key] ?? { state: 'unverifiable', value: it.snapshot?.value ?? 'absent', reason: '未比对' };
    const verifiedMs = Date.parse(it.verifiedAt) || 0;
    rows.push({
      seq: it.seq,
      key: it.key,
      title: it.title,
      state: String(cached.state ?? 'unverifiable'),
      value: String(cached.value ?? 'absent'),
      reason: String(cached.reason ?? ''),
      link: cached.link ? String(cached.link) : '',
      verifiedAt: it.verifiedAt,
      // 三档：从没核过（neverVerified，不吓人、不进 openDue）/ 核过但过期（stale）/ 正常。
      neverVerified: !verifiedMs,
      stale: Boolean(verifiedMs) && now - verifiedMs > STALE_MS,
    });
  }
  return rows;
}

/** 计数（total 是全部未清理的待办）。 */
export function summarizeOpen(rows) {
  const list = Array.isArray(rows) ? rows : [];
  return {
    total: list.length,
    changed: list.filter((row) => row.state === 'changed').length,
    unverified: list.filter((row) => row.state === 'unverifiable').length,
    stale: list.filter((row) => row.stale).length,
    neverVerified: list.filter((row) => row.neverVerified).length,
    readyToClear: list.filter((row) => row.link === 'readyToClear').length,
  };
}
