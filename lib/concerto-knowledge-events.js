/**
 * concerto / concerto-knowledge-events —— 知识层追加式事件日志（§3.4）。
 *
 * 落盘：<主工作区>/.Concerto/memory/audit/knowledge-events.jsonl，一行一条，只追加。
 * 字段固定由本模块生成，调用方覆盖不了 id/at；记录不代表真相，真相仍以主库+VerifyRecord 为准。
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { privateRootOf } from './concerto-private-root.js';

export const KNOWLEDGE_EVENT_REL = join('.Concerto', 'memory', 'audit', 'knowledge-events.jsonl');

export function knowledgeEventsFile(root) {
  return join(privateRootOf(root), KNOWLEDGE_EVENT_REL);
}

export function appendKnowledgeEvent(root, { actor = 'system', action, targetId = '', beforeHash = '', afterHash = '', reason = '', evidence = '' } = {}) {
  const at = new Date().toISOString();
  const act = String(action ?? '').trim() || 'unknown';
  const id = `ke-${createHash('sha256').update(JSON.stringify([act, targetId, at, randomUUID()])).digest('hex').slice(0, 16)}`;
  const rec = {
    id, at, actor: String(actor ?? 'system'), action: act,
    targetId: String(targetId ?? ''), beforeHash: String(beforeHash ?? ''),
    afterHash: String(afterHash ?? ''), reason: String(reason ?? ''),
    evidence: String(evidence ?? ''),
  };
  const file = knowledgeEventsFile(root);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(rec)}\n`, 'utf8');
  return rec;
}

export function readKnowledgeEvents(root) {
  let text = '';
  try { text = readFileSync(knowledgeEventsFile(root), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec && typeof rec === 'object') out.push(rec);
    } catch { /* 坏行跳过 */ }
  }
  return out;
}
