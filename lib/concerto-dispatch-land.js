import { normalizeIssueId } from './concerto-ids.js';
import { CLOSED_REASONS } from './concerto-outcome.js';
import { unresolvedReportShas, exemptedReportShas, exemptedReportNote } from './report-sha-check.js';
import { cleanupReviewScratch, cleanupWorkspace } from './concerto-worktree.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadIssues, upsertIssue, getIssue, appendProgress, mutateLedger, isClosed, isLanded, applyIssuePatch } from './concerto-store.js';
import { runDependsWake } from './concerto-depends-wake.js';
import { signalFromIssue } from './concerto-knowledge.js';
import { syncPromotionForIssue } from './concerto-knowledge-audit.js';
import { harvestAndStore } from './concerto-experience.js';
import { tail } from './runner.js';
import { repoIdentity } from './concerto-repo.js';
import { clearCleanedWorkspace } from './concerto-pr.js';
import { forceHeartbeat } from './concerto-heartbeat.js';
import { syncIssueStatusLabel } from './concerto-github-writeback.js';
import { statusLabelSyncNote } from './status-labels.js';
import { loadSessionGithub, loadSessionToken } from './watcher-session.js';
import { sessionMetrics, sessionMetricsLine } from './session-classify.js';
import { raiseAttention } from './concerto-attention.js';
import { changedFiles } from './test-impact.js';
import { mergeTouches, touchesOf, touchesOfMerge } from './trace-touches.js';

export async function buildOnMain(dir, runCommand) {
  const pkgPath = join(dir, 'package.json');
  if (!existsSync(pkgPath)) return { ok: true };
  let scripts = {};
  try { scripts = JSON.parse(readFileSync(pkgPath, 'utf8'))?.scripts ?? {}; } catch { return { ok: true }; }
  if (!scripts['build:web']) return { ok: true };
  const r = await runCommand('npm run build:web', { cwd: dir, timeoutMs: 300000 }).catch((e) => ({ code: -1, stderr: String(e?.message ?? e) }));
  if (r?.code === 0) return { ok: true, note: '构建：已在主干跑过 build:web（产物入库，别在副本里再 build）。' };
  return {
    ok: false,
    note: `构建：合并已落地，但主干 \`npm run build:web\` 失败（exit ${r?.code}）—— 产物与源码不一致，修好前别推。\n\`\`\`\n${tail(String(r?.stderr ?? r?.stdout ?? ''), 1500)}\n\`\`\``,
  };
}

/**
 * #456：算出这次合并的留痕（机器边）。算不出来只回 `{reason}`，不写留痕 —— 一棵声称「没碰过任何文件」
 * 的 touches 会让之后所有反向查询拿到假绿，比不写更坏。
 *
 * 「算不出来」有两种，缺一都会假绿：拿不到 diff；以及**拿到了但指的是别的提交**。后者出现在
 * ALREADY_MERGED 的 ancestry 分支（`lib/concerto-gates-merge.js` 把 `rev-parse HEAD` 当证据回填）——
 * 那时 `${sha}^1..${sha}` 是主干上**别人**的合并 diff，算出来的 modules 会记到本单头上。
 * 判据只认**来源**（`fromAncestry`），不靠台账 `mergeCommit`、subject 或时间猜。
 *
 * importers 必须在合并目标主树（dir）上建图，同 G3 纪律：副本里的 import 关系不是被合进来的那份。
 * @param {{dir?:string, issueId?:string, sha?:string, runCommand?:Function, sessionIdentity?:string,
 *   fromAncestry?:boolean}} opts fromAncestry：sha 是「主干 HEAD」这类回填证据，不是本单的合并提交。
 * @returns {Promise<{touches?:object, reason?:string, keptTouches?:boolean}>} keptTouches：台账里本来
 *   就有上一次真合并留下的 touches（#457：浅合并不清旧字段，回执文案要按它分岔）。
 */
async function mergeTraces({ dir, issueId, sha, runCommand, sessionIdentity, fromAncestry = false }) {
  const row = await getIssue(dir, issueId).catch(() => null);
  // #457：台账是浅合并、不清旧字段 —— 上一次真合并写的 touches 可能还在。回执文案要说的是
  // 「台账里有没有留痕」，不是「这一笔写没写」，否则重试链会对着还在的留痕说「未写」。
  const keptTouches = Boolean(touchesOf(row));
  // #456 复审②：判据只认**来源**，不看台账 `mergeCommit`。ancestry 路径自己就把主干 HEAD 原样写进
  // `mergeCommit`，所以「在册 ⇒ 是本单的合并提交」这个前提会被本单的数据放行 —— 第一次收尾 upsert 成功、
  // `settleIssue` 抛（:133 放行名单里那四个码）后重试，就会算出主干上**别人**那笔合并的 diff。
  if (fromAncestry) return { reason: 'not-own-merge-commit', keptTouches };
  const diff = await changedFiles({ dir, base: `${sha}^1`, head: sha, runCommand });
  if (!diff?.ok) return { reason: 'diff-unavailable', keptTouches };
  const gateTest = row?.gate?.test;
  const reason = String(gateTest?.reason ?? '');
  // G3 的选测闸已经把「哪些测试与这次改动相关」算好了（合并树上的 impact），这里只读账，不重算。
  // `null` = 不知道（skipTest 时闸证据只有 `{ranOn:null, why, total:0, pass:0}`，没有 files）——
  // 与 `importersKnown` 同一条口径：不知道和「确实没有相关测试」在数据上分开，别让下游读成干净的空。
  const docsOnly = reason === 'docs-only' || reason === 'no-changes';
  const tests = docsOnly ? [] : (Array.isArray(gateTest?.files) ? gateTest.files : null);
  return {
    keptTouches,
    touches: mergeTouches(
      touchesOf(row),
      touchesOfMerge({
        dir,
        files: diff.files,
        sha,
        by: { host: null, sessionId: sessionIdentity ?? null, via: 'code_merge' },
        tests,
        // #457：闸只留前 50 条，真实条数在这里，touches.testsTruncated 靠它判。
        filesTotal: gateTest?.filesTotal,
      }),
    ),
  };
}

/**
 * 合并成功后的共享落地序列（唯一实现）：转 DONE → 拆副本 → 清审校草稿 → 主干构建 → 事件心跳。
 *
 * 手动路径（code_merge，lib/tools.js）与审校 PASS 的自动路径（lib/index.js）必须走同一段善后：
 * 抄第二份的话，任一边漏一步（比如忘了清草稿或忘了清 worktree 指针）就会让台账与磁盘分叉，
 * 而这种分叉没有任何闸能发现。
 *
 * @param {{dir?:string, issue?:object, id?:string, runCommand?:Function, mergeCommit?:string, mergedTree?:string, branch?:string, skipBuild?:boolean, sessionId?:string}} opts
 *   skipBuild：没合进任何新代码的收尾（已合过的单）用，见 `settleAlreadyMerged`。
 *   fromAncestry：mergeCommit 是「主干 HEAD」回填的证据（不是本单的合并提交），留痕因此不算 —— 见 `mergeTraces`。
 * @returns {Promise<{ok:boolean, note?:string}>} ok = 主干构建是否成功；合并已落地，note 保留构建提示
 */
export async function landMerge({ dir, issue, id, runCommand, mergeCommit, mergedTree, branch, skipBuild = false, sessionId: sessionIdentity, fromAncestry = false } = {}) {
  const issueId = normalizeIssueId(id ?? issue?.id);
  if (!issueId) return { ok: false, note: 'landMerge 需要 issue.id。' };
  // #128：注释承诺的「先写 mergeCommit、再写 DONE」在这里真正发生。settleIssue 的 closed
  // 判据（store :178 / land :105）读这个字段，所以必须在 settleIssue 之前落。sha 由调用方
  // 的 mergeWorkspace 回执提供（它刚 rev-parse 过，重算等于第二个真相源）。
  const sha = String(mergeCommit ?? '').trim();
  // fallback: mergedTree / branch 都来自 mergeWorkspace 同一次 `rev-parse HEAD "HEAD^{tree}"` 的回执
  // （#135）—— 拿不到 mergeCommit 时才用，别在这里重算 tree，那会多出一个真相源。
  const fallback = [mergedTree, branch].map((v) => String(v ?? '').trim()).filter(Boolean).join('/');
  // #149：台账写盘会抛 LEDGER_WRITE_FAILED。git 已经在主干落地了，但台账没跟上 ——
  // 这时**先别拆副本**（#143 拆掉后只剩 NO_WORKSPACE，只能手工补），把 recovery 路径交回调用方。
  let settleNote = '';
  let ledgerWritten = false;
  // #456：留痕只读不写、先算好，随后与 mergeCommit 同一笔落账（分两笔会留下「已 DONE、无 touches」的单）。
  const traces = sha
    ? await mergeTraces({ dir, issueId, sha, runCommand, sessionIdentity, fromAncestry }).catch(() => ({ reason: 'trace-error' }))
    : { reason: 'no-merge-commit' };
  const touches = traces?.touches ?? null;
  try {
    if (sha) {
      await upsertIssue(dir, {
        id: issueId,
        mergeCommit: sha,
        // 算不出留痕时记下「为什么缺」，否则 #456 的 TOUCHES_MISSING 告警会把这张单当漏写；
        // 原因也一起落（`not-own-merge-commit` / `diff-unavailable` …），否则事后只剩「缺了」没法查。
        ...(touches
          ? { touches }
          : { touchesWriteFailedAt: new Date().toISOString(), touchesWriteFailedReason: String(traces?.reason ?? 'unknown') }),
      });
    } else if (fallback) {
      await appendProgress(dir, issueId, `⚠ 合并已落地但拿不到 mergeCommit，可追溯的替代引用：${fallback}（别写空串骗人）`);
    } else {
      await appendProgress(dir, issueId, '⚠ 合并已落地但没有可追溯的提交引用');
    }
    ledgerWritten = true;
    // 真落地了才转 DONE，再把副本拆掉（树已经没用了）。
    // #152：settleIssue 的第二次写（reportUnverified）失败时会在 note 里如实交代，
    // 这里必须转述 —— 否则回执只说「已落地」，调用方看不见标记没写进去。
    settleNote = String((await settleIssue(dir, issueId, { ok: true, merged: true, sessionId: sessionIdentity }))?.note ?? '');
  } catch (error) {
    // #155 审校：锁分类改按文件存在性后，锁建不出来（.Concerto 不可写）不再伪装成
    // LEDGER_WRITE_FAILED —— 补偿链必须把「台账没落地」的三种码都认下来，否则退化成裸异常，
    // 「git 已落地、副本保留」这条 recovery 路径就丢了。
    const why = String(error?.code ?? '');
    // #352：`WRITE_BUSY` 是「目标文件被占着、可重试」，不是写坏 —— 但 git 已经落地了，
    // 补偿链同样不能退化成裸异常（那样「git 已落地、副本保留」这条 recovery 路径就丢了）。
    if (!['LEDGER_WRITE_FAILED', 'LEDGER_LOCK_TIMEOUT', 'LEDGER_WRITE_CONFLICT', 'WRITE_BUSY'].includes(why)) throw error;
    // #456：进度只是补充说明，写失败绝不能盖掉真正的失败码（why 已在手上）。
    // 按 ledgerWritten 分岔：mergeCommit（和留痕同一笔）已经落账时，再说「需人工补写 mergeCommit/留痕」
    // 与同一回执的 `ledgerWritten:true` 自相矛盾。
    // 按「`touches` 到底写没写」分岔，不能只看 ledgerWritten：只证明 upsert 成功的那笔可能写的是
    // `touchesWriteFailedAt`（ancestry 路径），说「留痕已落账」人就再不会去补。
    // #457：台账浅合并不清旧字段 —— 重试链第二次收尾失败时 touches 是 null，但上一次真合并留下的那份
    // 还在盘上；对着还在的留痕说「未写」是在说反话。按「台账里到底有没有」分岔。
    const tracesNote = touches
      ? 'mergeCommit 与留痕已落账'
      : traces?.keptTouches
        ? `mergeCommit 已落账，沿用上一次真合并的留痕（本次未重算：${traces?.reason ?? 'unknown'}）`
        : `mergeCommit 已落账，留痕未写（${traces?.reason ?? 'unknown'}）`;
    const lost = ledgerWritten
      ? `${tracesNote}，但结算（转 DONE）没写进去`
      : 'mergeCommit/留痕需人工补写';
    await appendProgress(dir, issueId, `⚠ 合并已在 git 落地，但台账写失败（${why}），${lost}。`).catch(() => {});
    const where = error.recoveryPath
      ? `待写内容在 ${error.recoveryPath}`
      : why === 'WRITE_BUSY'
        ? '目标文件被占用（WRITE_BUSY，可重试），待写内容未留档；稍后重跑收尾即可'
        : why === 'LEDGER_WRITE_CONFLICT'
          ? '写被另一条路径并发改动（LEDGER_WRITE_CONFLICT），待写内容未留档'
          : why === 'LEDGER_LOCK_TIMEOUT'
            ? '写被锁超时挡住（LEDGER_LOCK_TIMEOUT），待写内容未留档'
            // #456：写盘本身失败也被归进「锁超时」的话，回执会指着错的根因让人去等锁。
            : '台账写盘失败（LEDGER_WRITE_FAILED），待写内容未留档';
    return {
      ok: false,
      merged: true,
      ledgerFailed: true,
      ledgerWritten,
      // #352 审校②：把原因码带出去 —— 回执层要按它分流（WRITE_BUSY 可重试且**没有** recovery 文件，
      // 让人「把 recovery 并回」是错的指令；硬失败才留档）。
      code: why,
      recoveryPath: String(error.recoveryPath ?? ''),
      note: `${ledgerWritten
        ? `⚠ 合并已在 git 落地，${tracesNote}，但结算（转 DONE）未落地`
        : '⚠ 合并已在 git 落地，但台账未落地'}（${why}），${where}；副本保留未拆（${issue?.worktree ?? '见台账'}），补写台账后再清理。`,
    };
  }
  // 清理失败不再静默吞：抛错记日志；返回 ok:false（含残留目录清不掉的 #130 路径）落进度留痕。
  const cleaned = await cleanupWorkspace({ issue, dir, runCommand }).catch((error) => {
    console.error(`[concerto] cleanupWorkspace(${issueId}) 失败（副本可能残留）：${error instanceof Error ? error.message : String(error)}`);
    return null;
  });
  if (cleaned && cleaned.ok === false) {
    const where = cleaned.path ?? issue?.worktree ?? '未知路径';
    await appendProgress(dir, issueId, `⚠ 副本清理失败（${cleaned.code ?? 'UNKNOWN'}），路径仍存在，留作人工现场：${where}；${String(cleaned.reason ?? '').slice(0, 200)}`).catch(() => { /* 台账写不进去不挡落地 */ });
  }
  // 审校的草稿副本一并清掉（#36）：真副本已合完，草稿没有再存在的理由。
  try { cleanupReviewScratch(dir, issueId); } catch { /* 删不掉下次再删 */ }
  // 构建只在主干跑一次：各副本各 build 一次的话，后合的会把先合的产物盖掉。
  // 产物入库（lib/web-dist）所以这一步失败必须让调用方看见，不能像拆副本那样静默。
  // #210 审校①：已合过的单没合进任何新代码，收尾不许在主干跑 build:web —— 白跑一次构建，
  // dist 若有变化还会多出一个 chore 提交，回执里「没有落地任何新提交」就成了假话。
  // 口径由构造保证（skipBuild），不靠文案承诺。
  const built = skipBuild === true ? { ok: true } : await buildOnMain(dir, runCommand);
  // 主干不许留脏（#86 审校③）：web-dist 已入库且未 ignore，buildOnMain 跑完主干必脏，
  // 下一次合并会被 USER_DRIFT 拒而没人知道原因。用户以前手工 add+commit 补，这里顺手自动化。
  let distNote = '';
  if (built.ok) {
    try {
      const st = await runCommand('git status --porcelain -- lib/web-dist', { cwd: dir, timeoutMs: 30000 });
      if (st?.code === 0 && String(st.stdout ?? '').trim()) {
        const add = await runCommand('git add lib/web-dist', { cwd: dir, timeoutMs: 60000 });
        if (add?.code === 0) {
          const cm = await runCommand(
            `git -c user.name=concerto -c user.email=concerto@local commit -m "chore(web-dist): rebuild after issue-${issueId}"`,
            { cwd: dir, timeoutMs: 60000 },
          );
          if (cm?.code === 0) distNote = `；web-dist 产物已自动入库（chore(web-dist): rebuild after issue-${issueId}）`;
        }
      }
    } catch { /* 提交不动就留给手工，下面 note 说清主干脏了 */ }
  }
  void forceHeartbeat(dir);
  const note = [String(built.note ?? '').trim(), distNote, settleNote].filter(Boolean).join('');
  return { ...built, ...(note ? { note } : {}) };
}

/**
 * 清掉台账里的闸码，保留其余现场证据（ranOn / sha / scene / test / trace）。
 * `signalFromIssue` 只读 `gate.code`；已收尾的单不该继续把它带进归因。
 * 失败只记日志：台账收尾本身已经成功，清码失败不能反过来把成功说成失败。
 */
async function clearGateCode(dir, id) {
  try {
    const row = await getIssue(dir, id);
    if (!row?.gate?.code) return;
    const { code: _cleared, ...rest } = row.gate;
    await upsertIssue(dir, { id, gate: rest });
  } catch (error) {
    console.error(`[concerto] 清理 issue #${id} 的闸码失败（台账仍已收尾）：${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * 已经合过的单怎么收尾（唯一实现）：手动 `code_merge` 与审校 PASS 的自动合并共用这一份。
 *
 * 纪律：**没有合并证据就不许把台账写成 DONE**。`ALREADY_MERGED` 有三个生产者，其中「空壳副本」
 * （lib/concerto-gates-merge.js 的 isShellWorkspace 分支）本来就拿不到 sha —— 对它无条件走 landMerge，
 * 一条 READY 的单会被收成 DONE，progress 里还多出一条「合并已落地但拿不到 mergeCommit」的假证据，
 * 人再也看不见它（#210 审校）。
 *
 * @param {{dir?:string, issue?:object, id?:string, runCommand?:Function, res?:object, sessionId?:string}} opts
 *   res = 合并闸回的 ALREADY_MERGED 回执（`mergeCommit` / `ancestry.sha` / `head` 里哪个有值都认）。
 * @returns {Promise<{ok:boolean, settled?:boolean, noEvidence?:boolean, unreadable?:boolean, sha?:string,
 *   code?:string, ledgerFailed?:boolean, recoveryPath?:string, note?:string}>}
 *   settled=true：台账早已 DONE（**现读**台账判定，不信调用方快照），本次什么都没写；
 *   noEvidence=true：没有 sha，拒绝结案（码是 `ALREADY_MERGED_NO_EVIDENCE` —— 终态，别和可重试的 ALREADY_MERGED 混）；
 *   unreadable=true：台账读不出来，判不了收过尾没有，本次没有走落地序列（码是 `LEDGER_UNREADABLE`）。
 *   有 sha 的收尾走 `landMerge({skipBuild:true})`：没合进新代码，不跑主干 build:web，也不多出 chore 提交。
 */
export async function settleAlreadyMerged({ dir, issue, id, runCommand, res, sessionId: sessionIdentity } = {}) {
  const issueId = normalizeIssueId(id ?? issue?.id);
  if (!issueId) return { ok: false, code: 'NO_ISSUE_ID', note: 'settleAlreadyMerged 需要 issue.id。' };
  const sha = String(res?.mergeCommit || res?.ancestry?.sha || res?.head || '').trim();
  const known = /^[0-9a-f]{7,40}$/i.test(sha) ? sha : '';
  // #456：`ancestry.sha` / `head` 是**主干 HEAD**（`git rev-parse HEAD`），不是本单的合并提交 ——
  // 它只证明「内容已在主干里」，不能当「这次合并的 diff」的基准。来源在这里显式传下去，
  // 让 landMerge 决定留痕能不能算（认不出来就只记 touchesWriteFailedReason，不写假留痕）。
  const fromAncestry = !String(res?.mergeCommit ?? '').trim();
  // #212：判「台账早已 DONE」必须**现读台账**，不许信调用方快照。调用方传的 `issue` 是合并闸开跑
  // （60 秒量级）之前读的；闸跑完后台账可能已被另一路收尾成 DONE，拿旧快照判就会再走一遍 landMerge
  // （多两次台账写 + `git branch -D issue-N` + `git worktree prune`），与 collaboration.md 的
  // 「台账已是 DONE 就直接回执，连落地序列都不走」相反。
  // 读不出来**不算**「没 DONE」：那正是本单要堵的方向（读失败 → 白跑落地序列）。宁可不可结案也不猜。
  let current;
  try {
    current = await getIssue(dir, issueId);
  } catch (error) {
    return {
      ok: false, unreadable: true, code: 'LEDGER_UNREADABLE',
      note: `⚠ 读不到台账（${error?.code ?? 'ERROR'}: ${error?.message ?? error}）—— 判不了这单收过尾没有，本次没有走落地序列。`
        + `确认台账可读后重试 code_merge id=${issueId}；改动没丢：git 侧本来就已合过，没有新提交。`,
    };
  }
  if (!current) {
    return {
      ok: false, unreadable: true, code: 'LEDGER_UNREADABLE',
      note: `⚠ 台账里现读不到 issue ${issueId} —— 判不了这单收过尾没有，本次没有走落地序列。`
        + `确认台账里有这一行（或重建副本）后重试；改动没丢：git 侧本来就已合过，没有新提交。`,
    };
  }
  // 台账已是 DONE = 早收过尾了，这一步本该是空操作：再走 landMerge 只会白拆一次副本、
  // 在主干白跑一次 `npm run build:web`（dist 变了还会多一个 chore 提交）。
  if (String(current.status ?? '').toUpperCase() === 'DONE') {
    return { ok: true, settled: true, sha: String(current.mergeCommit ?? '').trim() || known };
  }
  if (!known) {
    return {
      // #210 审校⑤：这是终态（拿不出证据，再试也是同一个答案），不许和可重试的 ALREADY_MERGED 同码 ——
      // 按 code 重试的后来者会把「永久无证据」当成「能再试一次」。
      ok: false, noEvidence: true, code: 'ALREADY_MERGED_NO_EVIDENCE',
      note: '⚠ 这条 ALREADY_MERGED 没有合并证据（台账没有 mergeCommit，闸也没给出主干 sha）—— 没确认有改动落进主干，台账**没有**转 DONE。',
    };
  }
  // #210 审校③：归因只读 `issue.gate.code`。收尾还留着 ALREADY_MERGED，等于把「这条通知已经合过了」
  // 记成了一次闸拒绝。先清码（只清码，ranOn/sha/scene 等现场证据保留），再走落地序列 —— 结算里的
  // 经验采集也读 gate.code，清晚了就还是会把「成功」采成一条 gate/merge 信号。
  // #212：清码在 landMerge **之前**是刻意的，所以落地失败（`LEDGER_WRITE_FAILED`）时闸码也**已经清了**。
  // 这不是漏清，别把它当顺序 bug 改回去：挪到 landMerge 之后就一定会把一次成功采成一次闸拒绝。
  await clearGateCode(dir, issueId);
  const landed = await landMerge({
    dir, issue, id: issueId, runCommand, mergeCommit: known, skipBuild: true, fromAncestry,
    branch: String(res?.ancestry?.branch ?? '').trim() || `issue-${issueId}`,
    sessionId: sessionIdentity,
  });
  return {
    ok: landed.ok === true,
    settled: false,
    sha: known,
    ledgerFailed: landed.ledgerFailed === true,
    code: landed.code,
    recoveryPath: landed.recoveryPath,
    note: landed.note,
  };
}

/**
 * 「git 已落地、台账未落地」的处置指令，全仓唯一一份（#352 审校②）。
 *
 * 两种失败给的是**互斥**指令，混着说就是骗人：
 * - `WRITE_BUSY`：目标文件被占用，可重试，**不产生 recovery 文件** → 稍后重放即可，别去找文件；
 * - 其余（`LEDGER_WRITE_FAILED`/`LEDGER_LOCK_TIMEOUT`/`LEDGER_WRITE_CONFLICT`）：待写内容有留档（或真的没写出来）
 *   → 并回台账再收尾。
 *
 * @returns {{code: string, retryable?: boolean, recoveryPath?: string, text: string}}
 */
export function describeLedgerFailure({ code, recoveryPath } = {}) {
  const why = String(code ?? 'LEDGER_WRITE_FAILED');
  if (why === 'WRITE_BUSY') {
    return {
      code: why,
      retryable: true,
      text: '目标文件被临时占用（WRITE_BUSY，可重试），没有留下待写副本；稍后重跑同一条命令收尾即可（git 侧已生效，重跑是幂等的）。',
    };
  }
  const path = String(recoveryPath ?? '');
  return {
    code: 'LEDGER_WRITE_FAILED',
    recoveryPath: path,
    text: `待写内容在 ${path || '（recovery 文件也没写出来）'}；把 recovery 内容并回 .Concerto/issues.json 后重跑收尾（或手动清理副本）。`,
  };
}

/**
 * 建 PR 之后拆副本（PR 已推走，副本不再需要）。仓库还有在飞单时调用方先判掉。
 * 抽出来的理由同 landMerge：拆副本 + 清台账指针是两步，散在多个调用方就会漏第二步。
 */
export async function cleanupAfterPr({ issue, dir, runCommand } = {}) {
  const cleaned = await cleanupWorkspace({ issue, dir, runCommand });
  await clearCleanedWorkspace(dir, issue, cleaned);
  return cleaned;
}

/**
 * 子会话结算后的回写：把报告落进 issues.json，Tab 下次读文件就自动刷新。
 * ok=true → status DONE；否则 FAILED，并把原因写进 error。
 *
 * @param {string} dir 仓库目录
 * @param {string} issueId issue 编号
 * @param {{ok:boolean, report?:string, error?:string, changedFiles?:string[], sessionId?:string, metricsSessionId?:string, agent?:object}} outcome
 *   sessionId：**会话级配置的归属会话**（拿它读 GitHub 源/PAT，通常是派单方 = 主会话）。
 *   metricsSessionId：**被结算的那个会话**（worker 自己）。两者不是一回事，见下面报告度量那段。
 *   agent：发起结算的宿主 agent（cancel 路径透传），用于台账写守卫的身份判定（PARKED/TRIAGING 出边只认主 Agent）。
 * @returns {Promise<{ok:boolean, status?:string, code?:string, note?:string}>}
 */
export async function settleIssue(dir, issueId, outcome = {}) {
  const id = normalizeIssueId(issueId);
  if (!id) return { ok: false, code: 'NO_ISSUE_ID', reason: 'issue.id 不能为空。' };
  // #256：关单理由是**枚举**，不是自由文本。入口就拦：拼错的值（如 'abandond'）不许原样落盘 ——
  // 没有白名单时它会绕过读模型的 `gapsOf`（未知理由 = 零告警），把「说不清」伪装成「已交代」。
  const explicitReason = String(outcome.closedReason ?? '').trim();
  if (explicitReason && !CLOSED_REASONS.includes(explicitReason)) {
    return {
      ok: false,
      code: 'BAD_CLOSED_REASON',
      reason: `closedReason 只能是 ${CLOSED_REASONS.join(' / ')} 之一，收到 '${explicitReason}'；台账未改。`,
    };
  }
  const rawReport = String(outcome.report ?? '').trim();
  // #371：报告尾部追加一行**机器记的**会话度量（steps / durationMs / tokens）。实现者写的报告永远
  // 说「很顺利」，而 41 分钟 / 13M token 这种事实只存在会话日志里。只记录、不设上限、不 deny。
  // 没给会话 id 或没有报告正文时不追加 —— 不凭一个度量凭空造出一份报告。
  //
  // #371 审校整改：度量的取数对象是 `metricsSessionId`（被结算的 worker 会话），**不是** `sessionId`。
  // `sessionId` 在本函数里另有语义 —— 结算末尾读会话级 GitHub 配置（label 同步）用的归属会话，
  // 派单路径传的是派单方（主会话）。两者混用会把主管的全程数盖到每条 issue 报告上
  // （实测主管日志：steps=10299｜durationMs=1.8e9ms｜tokens=1.39e9，同步读 136MB 日志 2.5s）。
  // 也正因为 `sessionId` 是「归属会话」，不能索性把它换成 childId：子会话没有自己的
  // `.Concerto/sessions/<sid>/github.json`，换掉会让下面的 loadSessionGithub 落到（通常不存在的）
  // 工作区级配置上 → 状态标签同步与回写静默停摆。两个值各归各位。
  const metricSid = String(outcome.metricsSessionId ?? outcome.sessionId ?? '').trim();
  const report = rawReport && metricSid
    ? `${rawReport}\n${sessionMetricsLine(sessionMetrics(metricSid))}`
    : rawReport;
  // #227：报告里的提交号先验一遍（副本 → 主仓）。一个 token 在两个目录都解析不出来就是编的：
  // 结算拒绝（status 不前移），但报告正文与幽灵 sha 照录 —— 否则这一轮的证据跟着报告一起丢，
  // 事后连「它当时编了什么」都查不到。`null` = 判不了（两边都跑不动 git，如非 git 目录的
  // 纯记账台账）：不拒绝、不写标记。
  const prevRow = await getIssue(dir, id).catch(() => null);
  const unresolved = report
    ? unresolvedReportShas({ copyDir: prevRow?.worktree, repoDir: dir, text: report })
    : [];
  // 施工单第 4 步：`repo@sha` 形态的外部提交不纳入本仓校验，但**必须回显**豁免了哪几个
  // token —— 否则豁免就是编造 sha 的走私通道。
  const exempted = report ? exemptedReportShas(report) : [];
  if (Array.isArray(unresolved) && unresolved.length) {
    const where = prevRow?.worktree ? `副本 ${prevRow.worktree} 与主仓 ${dir}` : `主仓 ${dir}`;
    const logCmd = prevRow?.worktree ? `git -C "${prevRow.worktree}" log --oneline -1` : 'git log --oneline -1';
    // #428：豁免有两种来源（外部仓库写法 / 句子自报临时·示例），回执按来源分别点名。
    const exemptNote = exempted.length ? `报告里${exemptedReportNote(report, exempted)}` : '';
    const note = `⚠ issue #${id} 的报告里有 ${unresolved.length} 个提交号在${where}都解析不出来：${unresolved.join('、')}`
      + ` —— 结算被拒（status 仍是 ${String(prevRow?.status ?? 'UNKNOWN')}，报告与幽灵 sha 已留档）。`
      // #240：worker 的 cwd 是副本，重落必须显式指主仓的台账（#166 的根闸会拒副本）。
      + `把报告里的提交号改成 \`${logCmd}\` 的真实值，再 \`code_op set id=${id} work="${dir}" status=REVIEW report='<修正后的报告>'\` 重落。`
      + exemptNote;
    try {
      await mutateLedger(dir, (data) => applyIssuePatch(data, { id, report, reportUnverified: unresolved }), { ids: [id] });
    } catch (error) {
      return {
        ok: false, code: 'REPORT_SHA_UNVERIFIED', status: String(prevRow?.status ?? ''), unresolved,
        ...(exempted.length ? { exempted } : {}),
        note: `${note}（幽灵 sha 标记也没写入：${error?.code ?? 'ERROR'} ${error?.message ?? error}）`,
      };
    }
    return { ok: false, code: 'REPORT_SHA_UNVERIFIED', status: String(prevRow?.status ?? ''), unresolved, ...(exempted.length ? { exempted } : {}), note };
  }
  // 子会话写完 ≠ 完事：改动还在副本里，没进主干。所以成功先落「待合并区」（REVIEW），
  // 等 code_merge 真落地了才转 DONE —— 这就是 GitHub 的 PR 待合并态。
  // #256：终态还要写「为什么结束」（closedReason）。调用方显式给理由（cancel = 'abandoned'）时
  // 单子就是**关单**，不再借 FAILED 当中止用；没给就按结局推断：落地的 DONE = merged，FAILED = failed。
  // REVIEW 还没结束，不写理由。
  const closedByReason = Boolean(explicitReason) && explicitReason !== 'merged' && explicitReason !== 'failed';
  const status = closedByReason ? 'DONE' : outcome.ok ? (outcome.merged === true ? 'DONE' : 'REVIEW') : 'FAILED';
  const closedReason = status === 'DONE' ? (explicitReason || 'merged') : status === 'FAILED' ? 'failed' : '';
  // #94：结算只许 RUNNING→REVIEW，不许从 DONE 回退。合并（landMerge）先写 mergeCommit、
  // 再调本函数写 DONE，中间子会话迟到的结算会想写 REVIEW —— 这时只更新报告，status 不动。
  // #152：「已落地？」的判断从锁外 `getIssue` 挪进 mutateLedger 的 fn —— 同一个锁内快照既判又写，
  // 窗口里另一路落地（写 mergeCommit/DONE）不会再被这里的 REVIEW 覆盖。
  // #258：这里以前读 isLanded（只认 DONE），#256 把 cancel 改成 DONE+abandoned 之后中止单就漏了 ——
  // 迟到结算会把 REVIEW 写回去、把 abandoned 理由改写成 merged/failed。写入保护读 isClosed。
  const settled = await mutateLedger(dir, (data) => {
    const before = (data.issues ?? []).find((row) => String(row.id) === id);
    // #258：理由锁两条并列 —— ① 已结束且**已经写过理由**的单理由不再改写，否则中止单（DONE+abandoned）
    // 遇到一笔迟到的 merged 结算就会被翻成 merged，谁也不知道它其实是被叫停的；② 已落地（mergeCommit 在册）
    // 但还没写理由的过渡态，只许接着写 merged —— 这时子会话迟到的 {ok:false} 会把理由写成 failed，
    // 随后合并写的 merged 再被①挡住，已合的单在对账视图里就成了跑挂的。
    // 合并窗口的合法顺序是「先写 mergeCommit（此时还没理由）→ 再由本函数写 merged」，② 正是为它放行这条顺序。
    const reasonLocked = isClosed(before)
      && (Boolean(String(before?.closedReason ?? '').trim()) || (isLanded(before) && closedReason !== 'merged'));
    // #258：理由被锁时状态也一起锁住 —— 否则一笔迟到的 cancel（DONE+abandoned）打在被锁理由的 FAILED 单上，
    // 会落成「DONE + 旧理由 failed」：单子没合却自称已落地，合并闸判 ALREADY_MERGED。
    // 迟到的结算只许更新报告，不许改终态。cancel 入口另有直接拒（lib/runtime.js），这里堵的是其余结算路径。
    const keep = isClosed(before) && (status !== 'DONE' || reasonLocked);
    const patched = applyIssuePatch(data, {
      id,
      ...(keep ? {} : { status }),
      ...(report ? { report } : {}),
      ...(Array.isArray(outcome.changedFiles) ? { changedFiles: outcome.changedFiles } : {}),
      // #256：终态带关单理由。非 merged 的理由还要交代谁在什么时候关的、为什么 ——
      // 「abandoned」不写这三个字段，事后谁也说不清是人工叫停还是脚本乱写。
      ...(closedReason && !reasonLocked ? {
        closedReason,
        ...(closedReason === 'merged' ? {} : {
          closedReasonBy: String(outcome.closedBy ?? '').trim() || 'unknown',
          closedReasonAt: new Date().toISOString(),
          reason: String(outcome.reason ?? outcome.error ?? '').trim(),
        }),
      } : {}),
      ...(outcome.ok ? {} : { error: String(outcome.error ?? '子会话非正常结束').trim() }),
    }, { agent: outcome.agent });
    // #326 审校：写守卫的拒绝不能丢 —— 以前不看返回值照报 ok，PARKED/TRIAGING 单的「结算成功」
    // 实际一个字没落盘（release 回执与台账分叉）。拒绝时原样带回码与保持的状态，不写盘。
    if (patched?.ok === false) {
      return {
        refused: true,
        code: String(patched.code ?? 'SETTLE_REFUSED'),
        keptStatus: String(patched.kept ?? before?.status ?? '').trim().toUpperCase(),
        prevStatus: String(before?.status ?? ''),
      };
    }
    // 落账后的实际状态/理由才是事实：keep 时请求的 status/closedReason 与落账值会分叉（迟到结算）。
    const after = (data.issues ?? []).find((row) => String(row.id) === id) ?? before;
    return {
      keep, keptStatus: String(before?.status ?? ''), prevStatus: String(before?.status ?? ''),
      finalStatus: String(after?.status ?? '').trim().toUpperCase(),
      finalClosedReason: String(after?.closedReason ?? '').trim(),
    };
  }, { ids: [id] });
  if (settled?.refused) {
    const why = settled.code === 'REOPEN_APPROVAL_REQUIRED'
      ? 'PARKED/TRIAGING 是冻结态，状态出边只认主 Agent（根会话）'
      : '台账写守卫拒绝';
    return {
      ok: false,
      code: settled.code,
      status: settled.keptStatus,
      note: `⚠ issue #${id} 结算被拒（${settled.code}）：${why}；台账状态仍是 ${settled.keptStatus}，报告与终态都没落盘。`,
    };
  }
  const { keep, keptStatus, prevStatus } = settled ?? {};
  const finalStatus = keep ? keptStatus : status;
  const finalClosedReason = String(settled?.finalClosedReason ?? '').trim();
  // 报告里引用的 commit sha：走到这里说明两级目录都验过了（`unresolved` 为空）或判不了（`null`）。
  // 第二次写只负责**清掉上一轮遗留的幽灵标记**（写空数组）；判不了就什么都不写，也不当作通过。
  // #152：`reportUnverified` 是第二次写。它失败时单子其实已经结算了，回执不许说「整单没落账」，
  // 只能如实说「已结算为 X，未验证标记没写入」并给出补写入口。
  let note = '';
  if (report) {
    let clearNote = '';
    try {
      if (unresolved) {
        const marked = await upsertIssue(dir, { id, reportUnverified: unresolved });
        if (marked?.ok === false) clearNote = `⚠ 已结算为 ${finalStatus}，但 reportUnverified（未验证 sha 标记）没写入（${marked.code}）。`;
      }
    } catch (error) {
      clearNote = `⚠ 已结算为 ${finalStatus}，但 reportUnverified（未验证 sha 标记）没写入（${error?.code ?? 'ERROR'}: ${error?.message ?? error}）。`;
    }
    // 出口必须真能跑通（#174 教训）：`set` 的字段白名单没有 reportUnverified（#227 审校发现 2），
    // 会把幽灵标记重算成空数组的是 `set report=` —— 别再写一条实际被静默丢弃的命令。
    note = clearNote
      ? `${clearNote}；人工清空：code_op set id=${id} report='<重新核验过的报告>'（重算后把幽灵标记写成空数组）`
      : '';
  }
  if (exempted.length) {
    note += `${note ? '；' : ''}报告里${exemptedReportNote(report, exempted)}`;
  }
  // #298 状态真变了才推 status:* 机器标签；失败只告警，绝不回滚结算（合并/失败/中止都在这一条主干的结算里）。
  let statusLabelSynced = false;
  if (!keep && finalStatus !== String(prevStatus ?? '').trim().toUpperCase()) {
    try {
      const ghRow = await getIssue(dir, id);
      if (ghRow && (ghRow.githubNumber || ghRow.source === 'github')) {
        // #298 审校：会话级配置按 sid 存（.Concerto/sessions/<sid>/github.json），不带身份只读得到工作区级。
        const ghCfg = await loadSessionGithub(dir, outcome.sessionId);
        if (ghCfg?.repo) {
          const ghTok = await loadSessionToken(dir, outcome.sessionId);
          const sync = await syncIssueStatusLabel({ repoRoot: dir, cfg: ghCfg, issue: ghRow, status: finalStatus, tokenOverride: ghTok });
          // #298 审校：只有真同步成功才叫「已同步」——失败/未同步不算，调用方会再用 writeBackIssue 补一次。
          statusLabelSynced = sync?.ok === true && !sync.skipped;
          note += statusLabelSyncNote(sync, finalStatus);
        } else {
          note += `；GitHub 状态标签未同步（未找到会话或工作区的 GitHub 仓库配置，本地状态保持 ${finalStatus}）`;
        }
      }
    } catch (error) {
      note += `；GitHub 状态标签未同步（${String(error?.message ?? error)}，本地状态保持 ${finalStatus}）`;
    }
  }
  // 结算钩子（实现者交付时机）：扫报告里的 `- [经验] …` 行进知识库。
  // 全包 try/catch：经验采集抛错绝不挡落账（计划文档写明的风险对策）。
  if (report) {
    try {
      const row = await getIssue(dir, id);
      await harvestAndStore(dir, { text: report, issue: id, role: 'worker', folders: row?.folders, repos: repoIdentity(row, dir), signal: signalFromIssue(row) });
    } catch { /* 经验采集失败不挡结算 */ }
  }
  // 升格单生命周期（#323）：所有终态落账入口共用 audit 的同一份落账后判定；失败不挡结算。
  if (finalStatus === 'DONE' || finalStatus === 'FAILED') {
    try {
      await syncPromotionForIssue(dir, id);
    } catch (error) {
      // #327：不再静默吞掉——写进结算回执，后续轮询的 retryPendingPromotions 会继续重试。
      note += `；升格生命周期同步异常（${String(error?.message ?? error).slice(0, 160)}），已落账等待轮询重试`;
    }
  }
  // #431：落账之后跑一轮依赖唤醒（等这一单的单在这一刻放开）。异常只记 note，不挡结算回执。
  if (finalStatus === 'DONE' || finalStatus === 'FAILED') {
    try {
      await runDependsWake(dir);
    } catch (error) {
      note += `；依赖唤醒异常（${String(error?.message ?? error).slice(0, 160)}），等下一轮 tick 重算`;
    }
  }
  // #436：跑挂的单也进注意力通道 —— 结算完就没人再提它了，这是它最后一次自己说话的机会。
  // raiseAttention 自己永不抛（它挡住的必须是「没人知道」，不能反过来挡住结算回执）。
  if (finalStatus === 'FAILED') {
    raiseAttention({ kind: 'issue-failed', subject: `#${id}`, reason: String(outcome.error ?? '') || note || '子会话非正常结束' }, dir);
  }
  return {
    ok: true, status: finalStatus,
    ...(keep ? { kept: true } : {}),
    ...(statusLabelSynced ? { statusLabelSynced: true } : {}),
    ...(exempted.length ? { exempted } : {}),
    ...(note ? { note } : {}),
  };
}

/** 待合并区：已经写完、但还没合回主干的 issue（GitHub 的 open PR 列表）。 */
export async function pendingMerges(dir) {
  const { issues } = await loadIssues(dir);
  return (Array.isArray(issues) ? issues : []).filter(
    // APPROVING 也是「写完了、还没合」：它只是等人点头，不列出来就永远没人看见。
    (item) => ['REVIEW', 'APPROVING'].includes(String(item?.status ?? '').toUpperCase()) && item?.worktree,
  );
}
