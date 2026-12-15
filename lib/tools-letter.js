// lib/tools-letter.js — code_letter（信件层）工具的构建（自 tools.js 纯搬家拆出）。
import { reportOutput, textResult } from './toolkit.js';
import { DEFAULT_TO, archiveLetters, pendingLetters, sendLetter, readLetters, replyLetter } from './concerto-letters.js';
import { auditIdentityOf } from './concerto-review-identity.js';
import { sessionIdOf } from './concerto-workspace.js';

export function buildLetterTool({ workDir }) {
  return {
    name: 'code_letter',
    description:
      '工作区级信件。用户委派、主管回话都走它，'
      + '不塞进对话流水。三个 action：\n'
      + '· send —— 投一封。`from` 由插件按会话身份判，**不收调用方填写**；`to` 缺省 director。\n'
      + '· inbox —— 收件箱，新的在前；缺省读寄给你的（自己的会话 id，主 Agent 另含 director）；'
      + '读即归档：本次真正返回的信（to 匹配、受 limit 约束）以完整正文'
      + '落进归档，之后不再算未读。\n'
      + '带 since 或 all:true 是只读回看（不归档）；坏信跳过并计 bad。\n'
      + '· reply —— 回某封信。`by` 同样由插件判；原信 state 置 replied。\n'
      + '这是工具级能力，不占 code_op 的 op 表。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['send', 'inbox', 'reply'], description: '要做的事' },
        work: { type: 'string', description: '仓库名或目录；省略时用会话工作区' },
        to: { type: 'string', description: 'send 收件人 / inbox 过滤；可填会话 id。缺省：send→director，inbox→你自己（主 Agent 另含 director）' },
        body: { type: 'string', description: 'send / reply 的正文（超 4000 字符截断）' },
        project: { type: 'string', description: 'send：这封信属于哪个项目（可选）' },
        id: { type: 'string', description: 'reply：要回的那封信的 id' },
        since: { type: 'string', description: 'inbox：只要该 ISO 时间之后的信（历史查询，只读不归档）' },
        all: { type: 'boolean', description: 'inbox：只读回看全部历史（含已归档），不归档' },
        limit: { type: 'number', description: 'inbox：最多几封，默认 20' },
      },
      required: ['action'],
    },
    output: reportOutput((_args, value) => textResult(value.report)),
    execute: (args, exec) => (async () => {
      const action = String(args.action ?? '').trim();
      const dir = workDir(args.work, exec);
      const from = sessionIdOf(exec?.agent) || 'agent';
      // inbox 缺省读「寄给我的」：自己的会话 id；主 Agent（根会话）另含缺省收件键 director
      // ——主管自己若只认 sid，`to:'director'` 的信同样读不到、同样永不归档，只是把坏循环
      // 从收件人搬到主管身上（#281 审校发现的阻断项）。
      const toArg = String(args.to ?? '').trim();
      const me = sessionIdOf(exec?.agent);
      const selfKeys = !toArg && me
        ? [me, ...(auditIdentityOf(exec?.agent).role === 'main' ? [DEFAULT_TO] : [])]
        : undefined;
      const to = toArg || selfKeys;
      if (action === 'send') {
        const sent = sendLetter(dir, { from, to: args.to, body: args.body, project: args.project });
        if (!sent.ok) return { report: `投信失败：${sent.reason}` };
        const tag = sent.project ? `（${sent.project}）` : '';
        return { report: `已投递 [${sent.id}] ${sent.from} → ${sent.to}${tag}` };
      }
      if (action === 'reply') {
        const id = String(args.id ?? '').trim();
        if (!id) return { report: '回信要带 id（原信 id）。' };
        const replied = replyLetter(dir, { id, by: from, body: args.body });
        if (!replied.ok) {
          return { report: replied.code === 'LETTER_NOT_FOUND' ? `没找到信 ${id}。` : `回信失败：${replied.reason}` };
        }
        return { report: `已回信 [${replied.id}] → ${replied.to}（回的是 ${id}）` };
      }
      if (action === 'inbox') {
        // 历史查询只读：查一次历史不许把信箱清空。
        const readOnly = args.all === true || Boolean(String(args.since ?? '').trim());
        const max = Number.isFinite(Number(args.limit)) && Number(args.limit) > 0 ? Number(args.limit) : 20;
        const inbox = readOnly
          // 只读回看不收窄：`since` / `all` 承诺「回看全部历史（含已归档）」，收窄成自己的
          // 收件键会静默改承诺口径（且历史回看不归档、不产生重复唤醒）。
          ? readLetters(dir, { to: args.to, since: args.since, limit: args.all === true ? Number.MAX_SAFE_INTEGER : max })
          : pendingLetters(dir, { to });
        if (!inbox.ok) return { report: `读信箱失败：${inbox.reason}` };
        const letters = readOnly ? inbox.letters : inbox.letters.slice(0, max);
        const archived = readOnly
          ? { ok: true, archived: 0 }
          : archiveLetters(dir, letters, { by: sessionIdOf(exec?.agent) });
        const head = `收件箱 ${letters.length} 封${inbox.bad ? `（跳过 ${inbox.bad} 行坏数据）` : ''}`;
        const rows = letters.map((letter) => {
          const body = String(letter?.body ?? '').replace(/\s+/gu, ' ').slice(0, 120);
          const re = letter?.re ? ` ↩${letter.re}` : '';
          return `[${letter?.id}] ${letter?.from} → ${letter?.to}${re} ${letter?.at}: ${body}`;
        });
        const tail = archived.ok ? `本次归档 ${archived.archived} 封` : archived.reason;
        return { report: [head, ...rows, tail].join('\n') };
      }
      return { report: `不认识的 action：${action || '(空)'}。可用 send / inbox / reply。` };
    })(),
  };
}
