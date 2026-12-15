/**
 * 面板令牌：证明「这次调用来自Concerto 面板页面」的唯一凭据。
 *
 * 为什么不能用 exec.agent 判人机：面板 iframe 带 ?sid=，web-server 会解析出活 Agent 再传给 op，
 * 于是真人点面板反而被当成 Agent 拒掉；而 MCP 入口 exec={} 又让外部 Agent 照样能自验自清。
 * 会话身份区分不了这两者 —— 只有「面板页面拿得到、Agent 拿不到」的东西可以。
 *
 * 令牌是进程内随机串，只随面板 HTML 的 bootstrap 下发；不落盘、不进日志、不进工具 schema 的默认值。
 * ponytail: 同进程随机串 + 明文比较，localhost 面板足够；要防同机进程读取就得换成宿主级授权通道。
 */
import { randomBytes } from 'node:crypto';

const TOKEN = randomBytes(16).toString('hex');

/** 面板页面 bootstrap 用的令牌。 */
export function panelToken() {
  return TOKEN;
}

/** 校验调用方带来的令牌；缺省/错误一律 false（不抛）。 */
export function checkPanelToken(value) {
  return typeof value === 'string' && value.length === TOKEN.length && value === TOKEN;
}

if (process.argv[1] && process.argv[1].endsWith('concerto-panel-token.js')) {
  const assert = (c, m) => { if (!c) { console.error('FAIL: ' + m); process.exit(1); } };
  assert(panelToken().length === 32, '令牌应为 32 位 hex');
  assert(checkPanelToken(panelToken()) === true, '自己的令牌应通过');
  assert(checkPanelToken('') === false && checkPanelToken(undefined) === false, '空令牌应拒');
  // 翻首位而不是改末位：末位本来就是 '0' 时「改」出来仍是原令牌，断言会 1/16 概率误报。
  const t = panelToken();
  const wrong = (t[0] === '0' ? '1' : '0') + t.slice(1);
  assert(wrong !== t && checkPanelToken(wrong) === false, '错令牌应拒');
  assert(checkPanelToken(panelToken().slice(0, 31)) === false, '长度不对应拒');
  console.log('concerto-panel-token: demo OK');
}
