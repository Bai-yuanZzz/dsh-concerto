/**
 * 自 lib/index.js 原样搬出（重构 #131）：压缩守望块（原 141–193 行）。
 * 检测子会话日志缩水 >35% + 5 分钟冷却，命中就追发一句锚点提醒。
 * 自己持有 setInterval 与两张冷却表，返回 disposer（与 ctx.effect 用法同形）。
 */

import { homedir } from 'node:os';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { listMarks } from './session-roles.js';
import { DETACHED_SIGNAL } from './dispatch.js';

// 子会话疑似被上下文压缩后追发的提醒（纯通用文案，与任何提示词系统无关）。
const COMPACTION_NUDGE = '（系统提醒：你的上下文刚被压缩过。请重读工作区的规则文件与任务台账，确认当前任务的约束、进度与待办没有丢失，再继续工作。）';

/**
 * @param {{ctx: object}} env
 * @returns {() => void} disposer：清掉定时器
 */
export function installCompactionWatch({ ctx }) {
  const childSizes = new Map();
  const lastNudge = new Map();
  const findSessionLog = (childId) => {
    const root = join(homedir(), '.dsh', 'sessions');
    let dirs = [];
    try {
      dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return null;
    }
    for (const ws of dirs) {
      const log = join(root, ws, `session-${childId}`, 'session.v4.jsonl.zstd');
      if (existsSync(log)) return log;
    }
    return null;
  };
  const watchCompaction = () => {
    const subagents = ctx.get?.('subagents');
    const agents = ctx.get?.('agents');
    if (typeof subagents?.sendMessage !== 'function') return;
    for (const [childId, mark] of listMarks()) {
      // #402：结算过的元角色登记是留档（带 settledAt），会话早结束了 —— 别再给它发压缩提醒。
      if (mark?.settledAt) continue;
      const log = findSessionLog(childId);
      if (!log) continue;
      let size = 0;
      try {
        size = statSync(log).size;
      } catch {
        continue;
      }
      const prev = childSizes.get(childId);
      childSizes.set(childId, size);
      if (!prev || size >= prev * 0.65) continue;
      if (Date.now() - (lastNudge.get(childId) ?? 0) < 5 * 60_000) continue;
      const parent = mark?.parentId && typeof agents?.get === 'function' ? agents.get(mark.parentId) : undefined;
      if (!parent) continue;
      Promise.resolve(subagents.sendMessage(parent, childId, [{ type: 'text', text: COMPACTION_NUDGE }], { signal: DETACHED_SIGNAL }))
        .then(() => {
          lastNudge.set(childId, Date.now());
          ctx.logger?.info?.(`concerto: 子会话 ${childId} 会话日志缩水，疑似被压缩，已追发提醒`);
        })
        .catch(() => {});
    }
  };
  const compactTimer = setInterval(watchCompaction, 20_000);
  compactTimer.unref?.();
  return () => clearInterval(compactTimer);
}
