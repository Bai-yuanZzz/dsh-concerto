#!/usr/bin/env node
/**
 * migrate-memory.mjs —— 把旧 md 记忆流水迁成 JSONL 事件（#21 / docs §9）。
 *
 * 迁移源（**只迁这两处**）：
 *   <root>/.Concerto/sessions/<sid>/memory.md
 *   <root>/.Concerto/memory/workspace.md（若存在）
 * 不迁 `sessions/<sid>/agents/<child>.md`：旧结算把同一段 block 同时写进 memory.md 与 agents/<child>.md，
 * 两处都迁会让每条历史变成两条。agents/*.md 只改名 `.migrated` 归档，不计数。
 *
 * 只看以 `- ` 开头的行；每行转一条事件（ts 取文件 mtime，issue 从 `- #16 …` 抽）。
 * 迁完把旧文件改名 `.migrated`，不删。重复跑不会重复迁（源已改名）。
 *
 * 用法：node scripts/migrate-memory.mjs [root]
 */
import { existsSync, readFileSync, readdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { appendEvent } from '../lib/concerto-memory-events.js';

const root = process.argv[2] ? join(process.argv[2]) : process.cwd();
const sessionRoot = join(root, '.Concerto', 'sessions');
let migrated = 0;
let archivedDupes = 0;

function migrateFile(file, { sid } = {}) {
  let text;
  // 去 BOM：Windows 上 Notepad/PowerShell 写的 md 常带 U+FEFF，否则首行 `- ` 永远匹配不上。
  try { text = readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch { return; }
  let base;
  try { base = statSync(file).mtime.getTime(); } catch { base = Date.now(); }
  const rows = text.split(/\r?\n/).map((line) => (line.startsWith('- ') ? line.slice(2).trim() : '')).filter(Boolean);
  let count = 0;
  // 同一文件的历史行按文件顺序每行错开 1 秒（mtime 只精确到文件级）：否则整个文件压成同一时刻，
  // since/until 对历史时间线无效、尾部排序也看不出先后。真实时刻无法还原，这里只保证单调。
  rows.forEach((body, i) => {
    const ts = new Date(base - (rows.length - 1 - i) * 1000).toISOString();
    const issue = /^#(\d+)/.exec(body)?.[1];
    const ev = {
      ts,
      ...(issue ? { issue } : {}),
      role: 'worker',
      text: body,
      summary: body,
    };
    appendEvent(root, { ev });
    if (sid) appendEvent(root, { scope: 'session', sid, ev });
    count += 1;
  });
  if (count) {
    renamed(file);
    migrated += count;
    console.log(`迁移 ${count} 条 ← ${file}`);
  }
}

function renamed(file) {
  try { renameSync(file, `${file}.migrated`); } catch { /* 改名失败下次再来 */ }
}

/** `<sid>/memory.md` + `memory/workspace.md`；`agents/*.md` 只改名不迁。 */
function walk() {
  const targets = [];
  try {
    for (const sid of readdirSync(sessionRoot, { withFileTypes: true })) {
      if (!sid.isDirectory()) continue;
      const dir = join(sessionRoot, sid.name);
      const main = join(dir, 'memory.md');
      if (existsSync(main)) targets.push({ file: main, sid: sid.name });
      const agents = join(dir, 'agents');
      if (existsSync(agents)) {
        for (const name of readdirSync(agents)) {
          if (!name.endsWith('.md')) continue;
          renamed(join(agents, name));
          archivedDupes += 1;
        }
      }
    }
  } catch { /* 无 sessions 目录 */ }
  const ws = join(root, '.Concerto', 'memory', 'workspace.md');
  if (existsSync(ws)) targets.push({ file: ws });
  return targets;
}

for (const t of walk()) migrateFile(t.file, { sid: t.sid });
if (archivedDupes) console.log(`归档重复副本 ${archivedDupes} 个 agents/*.md（不迁，避免与 memory.md 双计）`);
console.log(`迁移 ${migrated} 条`);
