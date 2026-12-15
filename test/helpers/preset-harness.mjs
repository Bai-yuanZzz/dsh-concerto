/**
 * #289 测试夹具：假 ctx 装 installPreset，抓 prompt.section 与 agent/pre-step 处理器，
 * 通过真实 pre-step 入口取注入文本（不直接调内部函数）。
 */
import { installPreset } from '../../lib/preset.js';

export function makePresetHarness() {
  const sections = new Map();
  const listeners = [];
  const prompt = {
    section: (spec) => { sections.set(spec.name, spec); return () => {}; },
    getSectionOrder: () => 3100,
  };
  const ctx = {
    get: (key) => (key === 'systemPrompt' ? prompt : undefined),
    on: (event, handler, opts) => {
      if (event === 'agent/pre-step') listeners.push({ handler, opts });
      return () => {};
    },
  };
  installPreset({ ctx });

  let turn = 0;
  const preStep = async (args, decision = { kind: 'ok', messages: [] }) => {
    const listener = listeners[0];
    return listener.handler(args, async () => decision);
  };

  return {
    sections,
    prompt,
    preStep,
    listeners,
    async injectText(header) {
      turn += 1;
      // 注入器只对真实带消息的 turn 生效（空 decision.messages 保留宿主空 turn 语义），
      // 所以这里给一条真实 user 消息，模拟宿主正常调用模型前的 pre-step。
      const real = { id: 'real-user', role: 'user', content: [{ type: 'text', text: '用户原话' }] };
      const decision = await preStep(
        { agent: { session: { header } }, turn, step: 1, signal: { aborted: false } },
        { kind: 'ok', messages: [real] },
      );
      const list = decision?.messages ?? [];
      return list.length > 1 ? String(list[0]?.content?.[0]?.text ?? '') : '';
    },
  };
}
