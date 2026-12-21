// #326：approve / skip* 身份只认宿主会话头（根会话 = parentSession 为空且非 subagent），
// 不认调用方自称。测试里显式传这个替身代表「主 Agent 发起」，不靠跳过身份闸。
export function rootAgent(id = 'root-326-test') {
  return { session: { header: { id, parentSession: null, origin: 'user' } } };
}
export const ROOT_AGENT = rootAgent();
