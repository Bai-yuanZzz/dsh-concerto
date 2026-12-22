/**
 * concerto-knowledge-v2-state —— v2 切换标记的轻量读取（无 codec/store 依赖，避免循环导入）。
 * 切换标记：<privateRoot>/.Concerto/memory/knowledge-v2.json；存在即运行时走 v2。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { privateRootOf } from './concerto-private-root.js';

export const V2_SWITCH_REL = join('.Concerto', 'memory', 'knowledge-v2.json');

export function v2SwitchPath(mainRoot) {
  return join(mainRoot, V2_SWITCH_REL);
}

export function isKnowledgeV2Active(root) {
  return existsSync(v2SwitchPath(privateRootOf(root)));
}

export function readV2SwitchState(root) {
  try {
    return JSON.parse(readFileSync(v2SwitchPath(privateRootOf(root)), 'utf8'));
  } catch { return null; }
}
