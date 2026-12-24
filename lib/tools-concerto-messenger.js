// lib/tools-concerto-messenger.js — concerto messenger action 的实现（自 tools.js 纯搬家拆出）。
// 跨会话投递一律先落信箱（.Concerto/letters/inbox），再给目标会话发固定唤醒文本。
// 不把正文拼成 user 消息直投：离线目标读得到信，watcher 的来信唤醒也能看见。
import { getIssue } from './concerto-store.js';
import { loadProjects, findProject, projectCandidates, projectsDigest, upsertProject } from './concerto-projects.js';
import { promptSession, ensureSession, resolveSessionCwd, sessionIdForProject } from './concerto-sessions.js';
import { readLiveSync } from './concerto-live.js';
import { auditIdentityOf } from './concerto-review-identity.js';
import { sendLetter, LETTER_WAKE_TEXT, lettersRoot } from './concerto-letters.js';

export async function messengerAction({ deps, args, exec }) {
  const { ctx, workDir } = deps;
  const regDir = String(args.dir ?? '').trim();
  const childId = String(args.childId ?? '').trim();
  if (regDir) {
    await upsertProject({
      path: regDir,
      ...(String(args.title ?? '').trim() ? { name: String(args.title).trim() } : {}),
      ...(childId ? { directorSessionId: childId } : {}),
    });
  } else if (childId && String(args.work ?? '').trim()) {
    const bound = findProject(loadProjects(), args.work);
    if (bound) await upsertProject({ path: bound.path, directorSessionId: childId });
  }
  const text = String(args.text ?? '').trim();
  if (!text) return { report: projectsDigest(loadProjects(), (root) => readLiveSync(root)) };

  // 发送方身份由插件自己判（与 review/audit/approve 同一条判定），只作信件 envelope 的 from。
  const sender = auditIdentityOf(exec?.agent);
  const selfSid = sender.id;
  const from = sender.id || 'agent';

  // 直接投给指定会话（回程用；不经项目绑定，也不需要那个会话属于某个项目）
  // sessionId 也接受 issue:<id>：从台账把单翻成它登记的 childId 再投 —— 主 Agent 不用自己背会话号。
  const directArg = String(args.sessionId ?? '').trim();
  let directSid = directArg;
  let letterRoot = '';
  if (/^issue:/i.test(directArg)) {
    const iid = directArg.slice(6).trim();
    // 台账根要单独算：本分支的 `dir` 是 messenger 的「项目查询词」（见 buildOpTool 的注释），
    // 拿它当仓库根会在按项目名调用时读到别的仓库的台账、省略 work 时落到宿主进程 cwd。
    // 这里走与其余所有 op 同一个解析口径（workDir），不另开第二条规则。
    const issueDir = workDir(args.work, exec);
    const issue = await getIssue(issueDir, iid).catch(() => null);
    if (!issue) return { code: 'NO_CHILD', report: `NO_CHILD：issue #${iid} 不在台账里，没投。` };
    if (!issue.childId) return { code: 'NO_CHILD', report: `NO_CHILD：issue #${iid} 没登记子会话（childId 为空），没投。` };
    // 「不在飞」与 live.json 同口径：只有 RUNNING/PLANNING/AUDITING 有活的子会话。
    // #326：TRIAGING/PARKED 在等主管处置（live 的 awaitingMe），childId 是已结算的旧会话，不能投。
    const status = String(issue.status ?? '').trim().toUpperCase();
    if (!['RUNNING', 'PLANNING', 'AUDITING'].includes(status)) {
      const why = status === 'TRIAGING'
        ? '在等主管分诊'
        : status === 'PARKED'
          ? '已搁置（等恢复条件）'
          : '不在飞';
      return { code: 'NO_CHILD', report: `NO_CHILD：issue #${iid} ${why}（status=${issue.status}），没有在飞子会话，没投。` };
    }
    directSid = issue.childId;
    letterRoot = issueDir;
  }
  if (directSid) {
    if (directSid === selfSid) return { report: 'SELF_TARGET：不能投给自己。' };
    // 信箱根必须是**收件方**的工作区：跨工作区直投时落发送方根 = 收件方永远读到空信箱。
    // 归属来源依次：issue:<id> 的台账根 → 宿主里目标会话的 cwd → projects.json 绑定的项目路径；
    // 都拿不到才退发送方根，而且回执里明说落点与「可能读不到」，不冒充已送达。
    let fallbackRoot = false;
    if (!letterRoot) letterRoot = await resolveSessionCwd(ctx, directSid);
    if (!letterRoot) {
      const bound = loadProjects().find((p) => p.directorSessionId === directSid);
      if (bound) letterRoot = bound.path;
    }
    if (!letterRoot) {
      letterRoot = workDir('', exec);
      fallbackRoot = true;
    }
    const letter = sendLetter(letterRoot, { from, to: directSid, body: text });
    if (!letter.ok) return { report: `投信失败：${letter.reason}` };
    // 唤醒原文固定，宿主按 requestId 去重：必须按「这封信」派发唯一键，否则同目标的后续来信被吞。
    const sentDirect = await promptSession(ctx, directSid, LETTER_WAKE_TEXT, { mode: 'queue', requestId: `letter:${letter.id}` });
    const where = `${lettersRoot(letterRoot)}${fallbackRoot ? '（目标会话归属未知，落在发送方工作区，收件方可能读不到）' : ''}`;
    if (!sentDirect.ok) {
      return { report: `信已落信箱 [${letter.id}]（${where}），唤醒会话 ${directSid} 失败：${sentDirect.error ?? ''}` };
    }
    return { report: `已投给会话 ${directSid}（${sentDirect.mode}）\n信件 [${letter.id}] 已落信箱 ${where}（from=${letter.from}）` };
  }

  const projects = loadProjects();
  const target = findProject(projects, args.work);
  if (!target) {
    const cands = projectCandidates(projects, args.work);
    if (cands.length > 1) {
      return { report: `「${args.work}」命中多个项目，用路径指定：\n${cands.map((p) => `- ${p.name} — ${p.path}`).join('\n')}` };
    }
    return { report: `没找到项目「${args.work}」。先 dir=<仓库路径> 登记一个，或看现有：\n${projectsDigest(projects, (root) => readLiveSync(root))}` };
  }
  // 没有绑定主管会话、或显式 new=true：就地起一个（ensureSession 会先查再建）。
  let targetSession = target.directorSessionId;
  let bornText = '';
  if (!targetSession || args.new === true) {
    const wanted = args.new === true || !targetSession ? sessionIdForProject(target.path) : targetSession;
    const made = await ensureSession(ctx, {
      sessionId: wanted,
      cwd: target.path,
      title: `主管 · ${target.name}`,
      ...(String(args.preset ?? '').trim() ? { agentPreset: String(args.preset).trim() } : {}),
    });
    if (!made.ok) {
      return { report: `给「${target.name}」起主管会话失败：${made.error ?? ''}。改用 code_letter 留信（不依赖会话在不在）。` };
    }
    targetSession = made.sessionId;
    await upsertProject({ path: target.path, directorSessionId: targetSession });
    bornText = made.created ? `（新建会话 ${targetSession}，工作目录 ${target.path}）\n` : `（复用已有会话 ${targetSession}）\n`;
  }
  const letter = sendLetter(target.path, { from, to: targetSession, body: text, project: target.name });
  if (!letter.ok) return { report: `给「${target.name}」投信失败：${letter.reason}` };
  const sent = await promptSession(ctx, targetSession, LETTER_WAKE_TEXT, { mode: 'queue', requestId: `letter:${letter.id}` });
  if (!sent.ok) {
    return { report: `信已落信箱 [${letter.id}]（「${target.name}」），唤醒主管会话 ${targetSession} 失败：${sent.error ?? ''}${bornText}` };
  }
  return { report: `已投给「${target.name}」的主管会话 ${targetSession}（${sent.mode}）${bornText}\n信件 [${letter.id}] 已落信箱` };
}
