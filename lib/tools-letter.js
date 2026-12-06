// lib/tools-letter.js — code_letter（信件层）工具的构建（自 tools.js 纯搬家拆出）。
import { reportOutput, textResult } from './toolkit.js';
import { sendLetter, readLetters, replyLetter } from './studio-letters.js';
import { sessionIdOf } from './studio-workspace.js';

export function buildLetterTool({ workDir }) {
  return {
    name: 'code_letter',
    description:
      '工作区级信件（<root>/.coordinate/letters/letters.jsonl）。用户委派、主管回话都走它，'
      + '不塞进对话流水。三个 action：\n'
      + '· send —— 投一封。`from` 由插件按会话身份判，**不收调用方填写**；`to` 缺省 director。\n'
      + '· inbox —— 收件箱，新的在前；可按 to / since 过滤，坏行跳过并计 bad。\n'
      + '· reply —— 回某封信。`by` 同样由插件判；原信 state 置 replied。\n'
      + '这是工具级能力，不占 code_op 的 op 表。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['send', 'inbox', 'reply'], description: '要做的事' },
        work: { type: 'string', description: '仓库名或目录；省略时用会话工作区' },
        to: { type: 'string', description: 'send 收件人 / inbox 过滤；缺省 director' },
        body: { type: 'string', description: 'send / reply 的正文（超 4000 字符截断）' },
        project: { type: 'string', description: 'send：这封信属于哪个项目（可选）' },
        id: { type: 'string', description: 'reply：要回的那封信的 id' },
        since: { type: 'string', description: 'inbox：只要该 ISO 时间之后的信' },
        limit: { type: 'number', description: 'inbox：最多几封，默认 20' },
      },
      required: ['action'],
    },
    output: reportOutput((_args, value) => textResult(value.report)),
    execute: (args, exec) => (async () => {
      const action = String(args.action ?? '').trim();
      const dir = workDir(args.work, exec);
      const from = sessionIdOf(exec?.agent) || 'agent';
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
        const inbox = readLetters(dir, { to: args.to, since: args.since, limit: args.limit });
        if (!inbox.ok) return { report: `读信箱失败：${inbox.reason}` };
        const head = `收件箱 ${inbox.letters.length} 封${inbox.bad ? `（跳过 ${inbox.bad} 行坏数据）` : ''}`;
        const rows = inbox.letters.map((letter) => {
          const body = String(letter?.body ?? '').replace(/\s+/gu, ' ').slice(0, 120);
          const re = letter?.re ? ` ↩${letter.re}` : '';
          return `[${letter?.id}] ${letter?.from} → ${letter?.to}${re} ${letter?.at}: ${body}`;
        });
        return { report: [head, ...rows].join('\n') };
      }
      return { report: `不认识的 action：${action || '(空)'}。可用 send / inbox / reply。` };
    })(),
  };
}
