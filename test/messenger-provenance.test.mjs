// #184 信使投递的来源标识：跨会话投递落地的首行必须自带 `[来源:…]`，且由插件盖章。
// 判据是「正文里一个字都没有，落地首行仍然有」——手拼 `${from}` 的做法过不了。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { deliveryText, messengerAction } from '../lib/tools-concerto-messenger.js';
import { markChild } from '../lib/session-roles.js';

// 故意不含「来源」「Agent」「投递」任何字样：首行若是手拼的，这题不可能过。
const BODY = '第三轮审校已开始，报告稍后投回。';

const WIRE = /^\[来源:会话Agent worker\/cs-184-sender\]\[跨会话投递 from=cs-184-sender，非用户本人输入；回信用 code_op messenger sessionId=cs-184-sender\]\n/;

test('直投：首行由插件盖章成 [来源:会话Agent <role>/<sid>]', () => {
  const out = deliveryText({ text: BODY, sender: { id: 'cs-184-sender', role: 'worker' }, direct: true });
  assert.match(out, WIRE);
  // 正文逐字节保真：去掉首行后与入参完全相等
  assert.equal(out.split('\n').slice(1).join('\n'), BODY);
});

test('身份判不出：写未知来源，不编 Agent 名，也不编 Agent 段', () => {
  const noId = deliveryText({ text: BODY, sender: { id: '', role: 'unknown' }, direct: true });
  assert.match(noId, /^\[来源:未知（投递方没有会话身份）\]\[跨会话投递 from=未知，非用户本人输入\]\n/);
  // 有会话 id 但没登记角色（CLI 执行器 / fork 子会话）：id 照写，但不冒充 Agent
  const unmarked = deliveryText({ text: BODY, sender: { id: 'cs-cli-x', role: 'unknown' }, direct: true });
  assert.match(unmarked, /^\[来源:未知（会话 cs-cli-x 未登记角色）\]/);
  assert.ok(!unmarked.includes('会话Agent'), '判不出身份时不许出现「会话Agent」');
});

test('work= 按项目投：不加来源段（那条走回信尾注，收件人是项目主管）', () => {
  const out = deliveryText({ text: BODY, sender: { id: 'cs-184-sender', role: 'worker' }, direct: false });
  assert.ok(!out.includes('[来源:'));
  assert.ok(out.startsWith(BODY));
  assert.match(out, /回信：做完后用 `code_op \{"op":"messenger","sessionId":"cs-184-sender"/);
});

// 宿主 ctx 的最小可用形状：`promptSession` 走 safeGet(ctx,'sessionController').prompt()。
function fakeHost(sent) {
  return {
    get: (name) => (name === 'sessionController' ? {
      resolveAgent: async () => ({ agent: null }),
      async prompt(req) { sent.push(req.content[0].text); return { mode: 'queue' }; },
    } : null),
  };
}

test('messengerAction 直投：盖的章来自登记身份，不看 args 里的自称字段', async () => {
  const sent = [];
  const deps = { ctx: fakeHost(sent), workDir: () => process.cwd() };
  const agent = { session: { header: { id: 'cs-184-sender' } } };
  markChild('cs-184-sender', { role: 'worker', label: '184-sender' });
  const r = await messengerAction({
    deps, exec: { agent },
    args: { sessionId: 'cs-184-target', text: BODY, from: 'lead', byRole: 'main' },
  });
  assert.equal(sent.length, 1);
  assert.match(sent[0], WIRE);
  assert.ok(!sent[0].includes('main'), 'args 里的 byRole 不许影响盖章');
  assert.match(r.report, /来源标注：会话Agent worker\/cs-184-sender/);
});

test('messengerAction 身份判不出：落地是未知来源，回执当场说清「身份判不出」', async () => {
  const sent = [];
  const deps = { ctx: fakeHost(sent), workDir: () => process.cwd() };
  const r = await messengerAction({
    deps, exec: { agent: { id: 'cs-unregistered' } },
    args: { sessionId: 'cs-184-target', text: BODY },
  });
  assert.match(sent[0], /^\[来源:未知（会话 cs-unregistered 未登记角色）\]/);
  assert.match(r.report, /身份判不出/);
});
