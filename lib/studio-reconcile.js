/**
 * dsh-agent-team-autonomy / studio-reconcile —— 进程重启后的「谁在飞」收敛。
 *
 * 台账里的 RUNNING 是「这个子会话正在干这单」的唯一记录。进程一死，`subagent/end`
 * 不会再发，那一行就永远挂着 RUNNING：在飞计数虚高（串行闸 `queue:true` 永远不放行、
 * `TOO_MANY_GROUPS` 永远拒新单），而实际上没人在跑，也没人知道该派谁。
 *
 * 判据不需要探活：本进程刚起来，任何子会话都不可能已经在跑。所以启动时台账上
 * 还挂 RUNNING 的单，按定义就是上一进程留下的孤儿 —— 直接放回 READY，等人重派。
 * 不猜「它可能还在跑」：真在跑的话，它结算时会自己把状态写回去，收敛一次不丢东西。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 exports.default）。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadIssues, mutateLedger, STUDIO_DIR } from './studio-store.js';

/** 这个目录里有台账吗（看 .coordinate）。 */
export function hasLedger(dir) {
  const base = String(dir ?? '');
  if (!base) return false;
  return existsSync(join(base, STUDIO_DIR));
}

/**
 * 把一条 issue 从 RUNNING 收回 READY。
 * @returns {boolean} 真的改了才 true
 */
function revive(issue, now, isLive) {
  const status = String(issue?.status ?? '').toUpperCase();
  if (status !== 'RUNNING') return false;
  const childId = String(issue?.childId ?? '');
  // 会话还活着就不动它：apply() 若在同进程里再跑一次，正在干活的单必须原样留着。
  if (childId && isLive(childId)) return false;
  issue.status = 'READY';
  // childId 留着会让人以为还有个会话在跑（code_state 会照实打出来）。
  // 但它是「这单上一轮是谁干的」的唯一线索，挪进 staleRun 而不是丢掉。
  delete issue.childId;
  issue.staleRun = { at: now, childId, reason: '进程重启：子会话已不在，无人推进' };
  return true;
}

/**
 * 扫一批仓库目录，把孤儿 RUNNING 收回 READY。
 * @param {{dirs?:string[], now?:string, dryRun?:boolean, isLive?:(childId:string)=>boolean}} opts
 * @returns {Promise<{scanned:number, revived:number, repos:string[], issues:Array<{dir:string,id:string,childId:string}>,
 *   refused:Array<{dir:string,code:string,reason:string}>}>}
 */
export async function reconcileOrphanRuns({ dirs = [], now = new Date().toISOString(), dryRun = false, isLive = () => false } = {}) {
  // refused（#240）：被台账根闸拒掉的目录。这些不是「下次再收」，重试一万次都是同一个拒 ——
  // 吞掉就等于「从副本里跑一次收敛、没人知道它白跑了」。其它错误（锁超时、盘坏）仍按下次启动再收吞掉。
  const stats = { scanned: 0, revived: 0, repos: [], issues: [], refused: [] };
  const seen = new Set();
  for (const raw of Array.isArray(dirs) ? dirs : []) {
    const dir = String(raw ?? '').trim();
    if (!dir || seen.has(dir) || !hasLedger(dir)) continue;
    seen.add(dir);
    let data;
    try { data = await loadIssues(dir); } catch { continue; } // 坏台账不挡启动
    const issues = Array.isArray(data?.issues) ? data.issues : [];
    if (!issues.length) continue;
    stats.repos.push(dir);
    stats.scanned += issues.length;
    // #160：写走 mutateLedger（唯一写口），revive 在锁内最新快照上做；dryRun 只读内存快照、不写盘。
    const collect = (data) => {
      let touched = 0;
      for (const issue of Array.isArray(data?.issues) ? data.issues : []) {
        if (!revive(issue, now, isLive)) continue;
        touched += 1;
        stats.issues.push({ dir, id: String(issue?.id ?? ''), childId: String(issue?.staleRun?.childId ?? '') });
      }
      return touched;
    };
    let touched = 0;
    if (dryRun) touched = collect(data);
    else {
      try { touched = await mutateLedger(dir, collect); } catch (error) {
        // #240：根闸拒绝要出回执，别和无害错误一起吞掉（见 stats.refused 的说明）。
        if (error?.code === 'LEDGER_NOT_AT_ROOT') {
          stats.refused.push({ dir, code: error.code, reason: String(error.message ?? '') });
        }
        // 其它：写不进去就下次启动再收，不挡启动。
      }
    }
    if (!touched) continue;
    stats.revived += touched;
  }
  return stats;
}

// ---------------------------------------------------------------------------
// 自检：node lib/studio-reconcile.js
// ---------------------------------------------------------------------------
if (process.argv[1] && process.argv[1].endsWith('studio-reconcile.js')) {
  // #191：夹具要造「上一进程留下的 RUNNING + childId」，而台账写 childId 之前必须先有会话登记 ——
  // 登记落在 coordinate 目录，自检不许碰生产（照 lib/session-roles.js 自检的老办法：带临时目录重跑自己）。
  if (!process.env.DSH_COORDINATE_DIR) {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { spawnSync } = await import('node:child_process');
    const { tmpdir: osTmpdir } = await import('node:os');
    const tmp = mkdtempSync(join(osTmpdir(), 'cs-reconcile-coord-'));
    const child = spawnSync(process.execPath, [process.argv[1]], {
      env: { ...process.env, DSH_COORDINATE_DIR: tmp },
      stdio: 'inherit',
    });
    rmSync(tmp, { recursive: true, force: true });
    process.exit(child.status ?? 1);
  }
  const assert = (cond, msg) => { if (!cond) throw new Error(`studio-reconcile demo FAIL: ${msg}`); };
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { mkdirSync } = await import('node:fs');
  const { upsertIssue, getIssue } = await import('./studio-store.js');
  const { clearMarks, markChild } = await import('./session-roles.js');

  const root = await mkdtemp(join(tmpdir(), 'cs-reconcile-'));
  mkdirSync(join(root, '.coordinate'), { recursive: true });
  const other = await mkdtemp(join(tmpdir(), 'cs-reconcile-noledger-'));

  // 三单：在飞的、已完成的、待派的（在飞那单先登记身份，再写台账）
  clearMarks();
  markChild('cs-11-old', { role: 'worker', issue: '11', repo: root });
  await upsertIssue(root, { id: '11', status: 'RUNNING', childId: 'cs-11-old', title: '在飞' });
  await upsertIssue(root, { id: '12', status: 'DONE', report: '合了' });
  await upsertIssue(root, { id: '13', status: 'READY' });

  const dry = await reconcileOrphanRuns({ dirs: [root], dryRun: true });
  assert(dry.revived === 1 && dry.scanned === 3, `dry run counts: ${JSON.stringify(dry)}`);
  assert((await getIssue(root, '11'))?.status === 'RUNNING', 'dry run writes nothing');

  const res = await reconcileOrphanRuns({ dirs: [root, root, other] });
  assert(res.revived === 1, `one revived: ${JSON.stringify(res)}`);
  assert(res.issues[0]?.id === '11' && res.issues[0]?.childId === 'cs-11-old', 'records who ran it');

  const back = await getIssue(root, '11');
  assert(back?.status === 'READY', 'revived to READY');
  assert(back?.childId === undefined, 'dead childId cleared');
  assert(back?.staleRun?.childId === 'cs-11-old' && back?.staleRun?.at, 'staleRun keeps the trail');
  assert((await getIssue(root, '12'))?.status === 'DONE', 'DONE untouched');
  assert((await getIssue(root, '13'))?.status === 'READY', 'READY untouched');

  // 再跑一次：已经收敛过，不该再动
  const again = await reconcileOrphanRuns({ dirs: [root] });
  assert(again.revived === 0, 'idempotent');

  console.log('studio-reconcile: demo OK');
}
