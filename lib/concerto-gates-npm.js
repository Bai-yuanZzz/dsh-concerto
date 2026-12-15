/**
 * npm 系测试闸：脚本族识别、段切分、生命周期接管。
 *
 * 从 lib/concerto-dispatch.js 拆分而来（#89），纯搬家，未改逻辑。
 */



/**
 * npm 系命令：闸把脚本交给它们，等于把「跑哪条命令」的决定权交回 cwd（副本）。
 * 不锚段首——`cross-env NODE_ENV=test npm run x`、`env npm test` 这类前置包装同样是再派发。
 */
const NPM_FAMILY = /(?:^|\s)(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?(?:\s|$)/i;

/**
 * 按 shell 分隔符切段，用来找命令里**任何位置**的 npm 系再派发（`node prep.js && npm run test:unit`）。
 * 引号内容对检测不可见（`node -e "console.log('npm test')"` 不算再派发）。
 * 已知上限：`sh -c "npm run x"` 这类外层包装器里的再派发因此检测不到——宁可漏报，不为它加 shell 解析器。
 */
function shellSegments(cmd) {
  const out = [];
  let cur = '';
  let quote = null;
  for (const ch of String(cmd)) {
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '&' || ch === '|' || ch === ';' || ch === '\n' || ch === '\r') { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

export const delegatesToNpm = (cmd) => shellSegments(cmd).some((s) => NPM_FAMILY.test(s));

/**
 * 闸接管 npm 生命周期：按 pretest → test → posttest 逐段跑**原文**（存在才跑，依次）。
 * 返回 null = 全过；否则 { stage, run, error } 指出第一段没跑成/没过的。
 */
export async function runLifecycle(stages, opts, runCommand) {
  for (const stage of stages) {
    let run = null;
    try {
      run = await runCommand(stage.script, opts);
    } catch (error) {
      return { stage, error };
    }
    if (!run || run.timedOut || run.code === null || run.code !== 0) return { stage, run };
  }
  return null;
}

/**
 * 把一条 issue 的副本合并回主工作目录（git worktree）：
 * 先查主工作树脏不脏，再提交副本改动、`git merge --no-ff issue-<id>`。冲突一律不落地。
 *
 * @param {{issue?:object, dir?:string, runCommand?:Function, allowDrift?:boolean, rebased?:boolean, skipReview?:boolean, skipAudit?:boolean}} opts
 *        rebased=true 表示冲突已在副本里解掉了（merger 干完活），合并提交据此再走一次
 *        skipReview=true 显式跳过审校闸（账本留痕 reviewSkip），其余情况无 PASS 一律拒
 *        skipAudit=true  显式跳过判据闸（账本留痕 auditSkip）；审计票是可选人工复核，
 *                        无票不影响合并，但 audit.verdict==='FAIL' 仍然拒（AUDIT_FAILED）
 *        skipTest=true   显式跳过测试闸（账本留痕 testSkip）；默认在**合并树**上跑 npm test
 *                        （#189：merge --no-commit 之后、commit 之前；副本改写 scripts.test 时
 *                        由闸接管：目标三段原文 + npm 系拒）
 * @returns {Promise<{ok:boolean, code?:string, reason?:string, mergedTree?:string, backup?:string, conflicts?:string[]}>}
 */
