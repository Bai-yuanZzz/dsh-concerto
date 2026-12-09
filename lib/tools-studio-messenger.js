// lib/tools-studio-messenger.js — code_studio messenger action 的实现（自 tools.js 纯搬家拆出）。
import { getIssue } from './studio-store.js';
import { loadProjects, findProject, projectCandidates, projectsDigest, upsertProject } from './studio-projects.js';
import { promptSession, ensureSession, sessionIdForProject } from './studio-sessions.js';
import { readLiveSync } from './studio-live.js';
import { sessionIdOf } from './studio-workspace.js';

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

  // 回程：收件方会话没有「回话给我」的通道，它的回复只留在自己会话里。
  // 所以「按项目投」时附一条固定尾注，让它把结论投回来。
  // 直投（sessionId）不附：那本身就是回信，再附一条就变成两个会话互相回信的乒乓球。
  const selfSid = sessionIdOf(exec?.agent);
  const replyLine = selfSid
    ? `\n\n---\n回信：做完后用 \`code_op {"op":"messenger","sessionId":"${selfSid}","text":"<结论与证据>"}\` 投回发起方会话。只在本会话里说话，发起方看不到。`
    : '';
  const payload = text + replyLine;

  // 直接投给指定会话（回程用；不经项目绑定，也不需要那个会话属于某个项目）
  // sessionId 也接受 issue:<id>：从台账把单翻成它登记的 childId 再投 —— 主 Agent 不用自己背会话号。
  const directArg = String(args.sessionId ?? '').trim();
  let directSid = directArg;
  if (/^issue:/i.test(directArg)) {
    const iid = directArg.slice(6).trim();
    // 台账根要单独算：本分支的 `dir` 是 messenger 的「项目查询词」（见 buildOpTool 的注释），
    // 拿它当仓库根会在按项目名调用时读到别的仓库的台账、省略 work 时落到宿主进程 cwd。
    // 这里走与其余所有 op 同一个解析口径（workDir），不另开第二条规则。
    const issueDir = workDir(args.work, exec);
    const issue = await getIssue(issueDir, iid).catch(() => null);
    if (!issue) return { code: 'NO_CHILD', report: `NO_CHILD：issue #${iid} 不在台账里，没投。` };
    if (!issue.childId) return { code: 'NO_CHILD', report: `NO_CHILD：issue #${iid} 没登记子会话（childId 为空），没投。` };
    // 「不在飞」与 live.json 同口径：RUNNING/PLANNING/AUDITING 才有活的子会话
    if (!['RUNNING', 'PLANNING', 'AUDITING'].includes(issue.status)) {
      return { code: 'NO_CHILD', report: `NO_CHILD：issue #${iid} 不在飞（status=${issue.status}），没投。` };
    }
    directSid = issue.childId;
  }
  if (directSid) {
    if (directSid === selfSid) return { report: 'SELF_TARGET：不能投给自己。' };
    const sentDirect = await promptSession(ctx, directSid, text, { mode: 'queue' });
    if (!sentDirect.ok) {
      return { report: `投递到会话 ${directSid} 失败：${sentDirect.error ?? ''}${/send_message/.test(sentDirect.error ?? '') ? '' : '。改用 code_letter 留信。'}` };
    }
    return { report: `已投给会话 ${directSid}（${sentDirect.mode}）\n${text}` };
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
  const sent = await promptSession(ctx, targetSession, payload, { mode: 'queue' });
  if (!sent.ok) {
    return { report: `投递到「${target.name}」失败：${sent.error ?? ''}${/send_message/.test(sent.error ?? '') ? '' : '。改用 code_letter 留信更稳。'}` };
  }
  return { report: `已投给「${target.name}」的主管会话 ${targetSession}（${sent.mode}）${bornText}\n${text}` };
}
