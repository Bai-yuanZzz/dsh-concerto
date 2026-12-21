// lib/tools-concerto-messenger.js — concerto messenger action 的实现（自 tools.js 纯搬家拆出）。
import { getIssue } from './concerto-store.js';
import { loadProjects, findProject, projectCandidates, projectsDigest, upsertProject } from './concerto-projects.js';
import { promptSession, ensureSession, sessionIdForProject } from './concerto-sessions.js';
import { readLiveSync } from './concerto-live.js';
import { auditIdentityOf } from './concerto-review-identity.js';

// 投递文本 = 来源信息 + 正文。跨会话直投时接收方只看到一条 user 消息，与用户本人
// 输入完全同形，只能靠语气猜「谁说的」——所以来源行由投递侧**盖章**：
// 身份只认插件自己知道的事实（会话登记的 role + 宿主会话头），与 review/audit/approve
// 同一条 `auditIdentityOf`，**不认调用方传参**（让人自己报身份 = 跟没修一样）。
// 这是信息，不是权限：任何授权/问责判断都不许读它（正文可被粘贴伪造）。
// 人侧零改动：用户消息永远裸文本，不要求也不建议用户自报身份。
function isMarked({ id, role }) {
  return Boolean(id) && Boolean(role) && role !== 'unknown';
}

function sourceTag({ id, role }) {
  // 判不出就不编：CLI 执行器 / fork 出来的子会话没有可核的身份（同 APPROVAL_IDENTITY_UNKNOWN 一族）
  if (isMarked({ id, role })) return `[来源:会话Agent ${role}/${id}]`;
  return id ? `[来源:未知（会话 ${id} 未登记角色）]` : '[来源:未知（投递方没有会话身份）]';
}

function directHead(sender) {
  const tag = sourceTag(sender);
  if (!sender.id) return `${tag}[跨会话投递 from=未知，非用户本人输入]`;
  return `${tag}[跨会话投递 from=${sender.id}，非用户本人输入；回信用 code_op messenger sessionId=${sender.id}]`;
}

/**
 * 造投递正文。`direct`（给了 sessionId / issue:<id>）加来源行；
 * 按项目投（work=）保持原样：那条已在附回信尾注，收件人是项目主管，身份由会话标题承载。
 * @param {{text:string, sender?:{id:string, role:string}, direct:boolean}} p
 * @returns {string}
 */
export function deliveryText({ text, sender, direct }) {
  const body = String(text ?? '');
  const who = { id: String(sender?.id ?? '').trim(), role: String(sender?.role ?? 'unknown').trim() || 'unknown' };
  if (direct) return `${directHead(who)}\n${body}`;
  const replyLine = who.id
    ? `\n\n---\n回信：做完后用 \`code_op {"op":"messenger","sessionId":"${who.id}","text":"<结论与证据>"}\` 投回发起方会话。只在本会话里说话，发起方看不到。`
    : '';
  return body + replyLine;
}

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
  // 直投（sessionId）不附尾注：那本身就是回信，再附一条就变成两个会话互相回信的乒乓球；
  // 但直投要加来源行，否则接收方分不出这是用户本人还是另一个会话的 Agent。
  // 身份由插件自己判（与 review/audit/approve 同一条判定），不看 args 里的任何自称字段。
  const sender = auditIdentityOf(exec?.agent);
  const selfSid = sender.id;
  const payload = deliveryText({ text, sender, direct: false });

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
  }
  if (directSid) {
    if (directSid === selfSid) return { report: 'SELF_TARGET：不能投给自己。' };
    const sentDirect = await promptSession(ctx, directSid, deliveryText({ text, sender, direct: true }), { mode: 'queue' });
    if (!sentDirect.ok) {
      return { report: `投递到会话 ${directSid} 失败：${sentDirect.error ?? ''}${/send_message/.test(sentDirect.error ?? '') ? '' : '。改用 code_letter 留信。'}` };
    }
    // 身份判不出就直说，别让调用方以为对方收到的是一条有名字的来信
    const identityNote = isMarked(sender)
      ? `来源标注：会话Agent ${sender.role}/${sender.id}`
      : `来源标注：未知（身份判不出，落地写的是「${sourceTag(sender)}」；插件只认会话登记角色与宿主会话头）`;
    return { report: `已投给会话 ${directSid}（${sentDirect.mode}）\n${identityNote}\n${text}` };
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
