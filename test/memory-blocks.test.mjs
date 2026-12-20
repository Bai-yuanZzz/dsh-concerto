/**
 * #291 记忆层核心 lib/memory-blocks.js：I1–I6 不变式 + 反证（改回旧实现必红）。
 * 只跑：node --test test/memory-blocks.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classify, project, recall, expand, resolveArchiveRoot, renderReminder, isWithin, Budget, selfCheck, eventSurfaces,
  MAX_INLINE_BYTES, MAX_RECALL_BYTES, MAX_EVENTS, MAX_BYTES, COMMANDS, HINT_PHASES, RELATIONS,
} from '../lib/memory-blocks.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const libSource = readFileSync(path.resolve(here, '../lib/memory-blocks.js'), 'utf8');

function ev(seq, type, extra = {}) {
  return { seq, ts: '2026-12-15T10:00:00.000Z', type, issue: '291', sid: 's-1', ...extra };
}
const contains = (obj, s) => JSON.stringify(obj).includes(s);

test('常量与导出：限额/命令表/纯函数导出，无 export default', () => {
  assert.equal(MAX_INLINE_BYTES, 4096);
  assert.equal(MAX_RECALL_BYTES, 32768);
  assert.equal(MAX_EVENTS, 5000);
  assert.equal(MAX_BYTES, 2 * 1024 * 1024);
  for (const fn of [classify, project, recall, expand, resolveArchiveRoot, renderReminder, isWithin, selfCheck]) {
    assert.equal(typeof fn, 'function');
  }
  assert.ok(new Budget() instanceof Budget);
  assert.equal(HINT_PHASES.length, 3);
  assert.ok(RELATIONS.includes('turn-step'));
  assert.ok(!libSource.split('\n').some((l) => /^\s*export\s+default\b/.test(l)), '不得有 export default');
  assert.ok(!/from\s+['"]node:fs['"]/.test(libSource), '根模块无 fs IO');
  // COMMANDS 是唯一命令名来源：源码里 code_memory 字面量只出现在 COMMANDS 常量。
  const literalCount = (libSource.match(/code_memory/g) ?? []).length;
  const inCommands = Object.values(COMMANDS).filter((v) => v.includes('code_memory')).length;
  assert.equal(literalCount, inCommands);
});

test('宿主面位：非 surface 事件缺省 log-only，surface 事件缺省 current；replace 探针保持 current/shadowed', () => {
  const plain = [
    ev(1, 'request/header'), ev(2, 'tool/call'), ev(3, 'compaction/summary'), ev(4, 'user/message'),
  ];
  assert.deepEqual(eventSurfaces(plain), ['log-only', 'log-only', 'log-only', 'current'],
    '真实缺省形状（无 surface 字段）：request/header、tool/call、compaction/summary → log-only，user/message → current');
  const replaced = [
    ev(1, 'user/message'),
    ev(2, 'user/message'),
    ev(3, 'user/message', { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 } }),
    ev(4, 'tool/call'),
  ];
  assert.deepEqual(eventSurfaces(replaced), ['current', 'shadowed', 'current', 'log-only'],
    'replace 链保持：被替换目标 shadowed，替换者 current，非 surface 事件 log-only');
});

test('I1 单一真相：块/索引无正文，只有 seq 引用+统计；preview 现算', () => {
  const secret = '机密正文_不落块索引_7c1e';
  const events = [
    ev(1, 'user/message', { data: { message: { content: [{ type: 'text', text: secret }] } }, terms: ['合并失败'] }),
    ev(2, 'tool/result', { turn: 1, step: 1, callId: 'call_1', len: 5000, terms: ['big'], data: { content: `${secret}${'z'.repeat(4990)}` } }),
  ];
  const p = project(events);
  assert.equal(contains(p.blocks, secret), false, 'blocks 不得含正文');
  assert.equal(contains(p.index, secret), false, 'index 不得含正文');
  for (const b of p.blocks) {
    for (const r of b.rows) {
      for (const k of ['preview', 'text', 'content', 'body', 'arguments']) {
        assert.equal(Object.hasOwn(r, k), false, `row 不得含 ${k}`);
        assert.equal(Object.hasOwn(r.columns, k), false, `columns 不得含 ${k}`);
      }
      assert.ok(Object.hasOwn(r, 'refs') && r.refs.seq !== undefined, '行必须有 seq 引用');
    }
  }
  const r = recall('合并失败', { index: p.index, blocks: p.blocks });
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].derived, true, 'preview 标 derived 现算');
  assert.ok(r.hits[0].preview.length <= 200);
  assert.equal(contains(r.hits[0].preview, secret), false, 'preview 也应从结构列派生，不复制正文');
});

test('I2 单向派生：project 纯确定性、重建幂等、不改入参', () => {
  const events = [
    ev(1, 'user/message', { terms: ['alpha'] }),
    ev(2, 'assistant/message', { turn: 1, step: 1, data: { message: { content: [{ type: 'reasoning', text: '想' }, { type: 'text', text: '答' }, { type: 'tool-call', id: 'call_a', name: 'pwsh', arguments: '{}' }] } } }),
    ev(3, 'tool/call', { turn: 1, step: 1, callId: 'call_a', tool: 'pwsh' }),
    ev(4, 'tool/result', { turn: 1, step: 1, callId: 'call_a', tool: 'pwsh', len: 100 }),
    ev(5, 'agent/inbox/spliced', { ts: '2026-12-15T10:05:00.000Z', terms: ['inbox'] }),
  ];
  const snapshot = JSON.stringify(events);
  const a = project(events);
  const b = project(events);
  assert.equal(JSON.stringify(a), JSON.stringify(b), '两次投影逐字节相同');
  assert.equal(JSON.stringify(events), snapshot, 'project 不得改入参');
  // 同行归并：同 turn/step 的 L1 行挂上 L2 指针，而不是复制 arguments。
  const assistant = a.blocks[0].rows.find((r) => r.kind === 'reasoning');
  assert.ok(assistant && Array.isArray(assistant.refs.l2) && assistant.refs.l2.length >= 1);
  assert.equal(contains(a.blocks, 'call_a'), true);
});

test('回归：index.bytes 等于终局行序列字节（refs.l2 回填后再统计）', () => {
  const p = project([
    ev(1, 'user/message', { turn: 1, step: 1, terms: ['kw'] }),
    ev(2, 'tool/call', { turn: 1, step: 1, callId: 'c1', tool: 'pwsh' }),
    ev(3, 'tool/result', { turn: 1, step: 1, callId: 'c1', tool: 'pwsh', len: 10 }),
  ]);
  const l1 = p.blocks[0].rows.find((r) => r.layer === 'L1');
  assert.ok(Array.isArray(l1.refs.l2) && l1.refs.l2.length > 0, '夹具必须回填 refs.l2');
  for (const b of p.blocks) {
    const actual = b.rows.reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r), 'utf8') + 1, 0);
    const payload = `${b.rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
    const idx = p.index.find((x) => x.block === b.block);
    assert.equal(idx.bytes, actual, `${b.block} 索引 bytes 应等于含指针的终局行字节`);
    assert.equal(actual, Buffer.byteLength(payload, 'utf8'), 'bytes 与终局 JSONL 字节同源');
    assert.equal(idx.sha256, createHash('sha256').update(payload, 'utf8').digest('hex'), 'sha256 与 bytes 同一份字节（含尾换行）');
  }
});

test('I2 切块：单 scope 单月超 MAX_EVENTS 等软边界（空档≥1h）才切片；跨月连续写 carry 指针', () => {
  const events = [];
  const base = Date.parse('2026-12-01T00:00:00.000Z');
  for (let i = 0; i < MAX_EVENTS + 1; i += 1) {
    events.push({ seq: i + 1, ts: new Date(base + i * 1000).toISOString(), type: 'user/message', issue: '291', sid: 's-1' });
  }
  // 第 5001 条只隔 1 秒：overLimit 但软边界未到 → 仍同一块（软边界不立刻切）。
  let p = project(events);
  assert.equal(p.blocks.length, 1);
  assert.equal(p.blocks[0].block, 'i-291:202612');
  assert.equal(p.blocks[0].count, MAX_EVENTS + 1);
  // 再隔 2 小时来一条：软边界到达 → 切到 -2。
  events.push({ seq: MAX_EVENTS + 2, ts: new Date(base + (MAX_EVENTS + 1) * 1000 + 2 * 3600_000).toISOString(), type: 'user/message', issue: '291', sid: 's-1' });
  p = project(events);
  assert.deepEqual(p.blocks.map((b) => b.block), ['i-291:202612', 'i-291:202612-2']);
  assert.equal(p.index.length, 2);

  // 跨月连续（gap 20 分钟 < 1h）：carryIn/carryOut 指针，不复制内容。
  const cross = project([
    { seq: 1, ts: '2026-12-31T23:50:00.000Z', type: 'user/message', issue: '291' },
    { seq: 2, ts: '2027-01-01T00:10:00.000Z', type: 'user/message', issue: '291' },
  ]);
  assert.deepEqual(cross.blocks.map((b) => b.block), ['i-291:202612', 'i-291:202701']);
  assert.equal(cross.blocks[0].carryOut.length, 1);
  assert.equal(cross.blocks[0].carryOut[0].block, 'i-291:202701');
  assert.equal(cross.blocks[0].carryOut[0].ts, '2027-01-01T00:10:00.000Z', 'carryOut.ts 取下一块 from');
  assert.equal(cross.blocks[0].carryOut[0].lastLine, 1);
  assert.equal(cross.blocks[1].carryIn.length, 1);
  assert.equal(cross.blocks[1].carryIn[0].block, 'i-291:202612');
  assert.equal(cross.blocks[1].carryIn[0].ts, '2026-12-31T23:50:00.000Z', 'carryIn.ts 取前一块 to');
  assert.equal(cross.blocks[1].carryIn[0].lastLine, cross.blocks[0].count, 'carryIn.lastLine 取前一块行数');
  assert.equal(cross.index[0].carryOut.length, 1);
});

test('I3 单一分类入口：白名单准入；request/header(162553B)、system/message(20492B) 拒收并计数；derived 零索引', () => {
  assert.equal(classify(ev(1, 'user/message')).admitted, true);
  assert.equal(classify(ev(2, 'tool/call', { callId: 'c', tool: 'pwsh' })).layer, 'L2');
  assert.equal(classify(ev(3, 'tool/result', { callId: 'c' })).layer, 'L2');
  assert.equal(classify(ev(4, 'agent/inbox/spliced')).admitted, true);
  const asst = classify(ev(5, 'assistant/message', { data: { message: { content: [
    { type: 'reasoning', text: 'r' }, { type: 'text', text: 't' }, { type: 'tool-call', id: 'c1', name: 'pwsh', arguments: 'x'.repeat(100) },
  ] } } }));
  assert.equal(asst.admitted, true);
  assert.equal(asst.parts.filter((x) => x.layer === 'L1').length, 2);
  assert.equal(asst.parts.filter((x) => x.layer === 'L2').length, 1);
  assert.equal(contains(asst, 'x'.repeat(50)), false, 'tool-call arguments 不复制');

  const bigHeader = ev(10, 'request/header', { len: 162553, data: { header: 'H'.repeat(162553) } });
  const bigSystem = ev(11, 'system/message', { len: 20492, data: { message: { content: [{ type: 'text', text: 'S'.repeat(20492) }] } } });
  assert.equal(classify(bigHeader).admitted, false);
  assert.equal(classify(bigSystem).admitted, false);
  const p = project([
    ev(1, 'user/message', { terms: ['ok'] }),
    bigHeader,
    bigSystem,
    ev(12, 'plugin:timeline/request', { data: { big: 'Q'.repeat(1000) } }),
    ev(13, 'user/message', { hintLayer: 'R0', terms: ['derived-token'] }),
    ev(14, 'user/message', { source: { kind: 'plugin' }, terms: ['derived-token-2'] }),
  ]);
  assert.equal(p.unknownTypeCount, 3, '两个元数据 + 一个未知类型');
  assert.equal(p.hintSkipped, 2, '两条 derived 零索引');
  assert.equal(contains(p.blocks, 'derived-token'), false);
  assert.equal(contains(p.blocks, 'H'.repeat(100)), false);
  assert.equal(contains(p.blocks, 'S'.repeat(100)), false);
  const kinds = p.blocks[0].rows.map((r) => r.type);
  assert.ok(!kinds.includes('request/header') && !kinds.includes('system/message'));
});

test('I4 单一召回出口：Budget 分账扣减；10 组 L2 命中 ≤ Budget，超限 TRUNCATED + remainingSeq，hops ≤1', () => {
  const b0 = new Budget({ bytes: 999999, rows: 999, hops: 9 });
  assert.equal(b0.bytes, MAX_RECALL_BYTES, 'bytes 上限 MAX_RECALL_BYTES');
  assert.equal(b0.hops, 1, 'hops 上限 1');
  assert.equal(b0.spend({ bytes: 10, rows: 1 }, 'hits'), true);
  assert.equal(b0.spend({ bytes: 999999 }, 'hits'), false, '不够时原子拒绝');
  assert.equal(b0.bytes, MAX_RECALL_BYTES - 10);
  assert.equal(b0.spend({ bytes: 5, rows: 1 }, 'hints'), true);
  assert.equal(b0.bytes, MAX_RECALL_BYTES - 10, 'hints 扣账不动 hits');

  const events = [];
  for (let g = 1; g <= 10; g += 1) {
    events.push(ev(100 + g, 'tool/call', { turn: g, step: 1, callId: `call_${g}`, tool: 'pwsh', len: 5000, terms: ['needle'], data: { arguments: 'N'.repeat(5000) } }));
    events.push(ev(200 + g, 'tool/result', { turn: g, step: 1, callId: `call_${g}`, tool: 'pwsh', len: 5000, terms: ['needle'], data: { content: 'M'.repeat(5000) } }));
  }
  const p = project(events);
  assert.equal(contains(p.blocks, 'N'.repeat(100)), false);
  const budget = new Budget({ bytes: 20000, rows: 50, hops: 1 });
  const r = recall({ q: 'needle', layer: 'L2', hops: 5 }, { index: p.index, blocks: p.blocks, budget });
  assert.equal(r.layer, 'L2');
  assert.equal(r.truncated, 'TRUNCATED');
  assert.ok(Array.isArray(r.remainingSeq) && r.remainingSeq.length > 0, '超限要给剩余 seq 指针');
  assert.ok(r.hits.length > 0 && r.hits.length < 20);
  assert.ok(budget.bytes >= 0, '预算不得扣成负数');
  assert.ok(r.hits.length <= 50);
  assert.equal(r.hops <= 1, true, 'hops 请求 5 仍限 1');
  assert.equal(contains(r, 'M'.repeat(100)), false, '不返回正文');
  assert.equal(contains(r, 'N'.repeat(100)), false);
  for (const h of r.hits) {
    assert.ok(h.preview.length <= 200);
    assert.ok(h.len === 5000);
    if (h.len > MAX_INLINE_BYTES) {
      assert.ok(Array.isArray(h.segments) && h.segments.length >= 1, '大行给分段指针');
      assert.equal(typeof h.first200, 'string');
    }
  }

  // 默认 32768 上限：8×4096=32768 满，第 9 条起截断。
  const rDefault = recall({ q: 'needle', layer: 'L2' }, { index: p.index, blocks: p.blocks });
  assert.equal(rDefault.truncated, 'TRUNCATED');
  assert.equal(rDefault.hits.length, 8);
  assert.ok(rDefault.remainingSeq.length > 0);
});

test('I4 多跳被限：expand 只扩一跳，第二次因 hops 预算耗尽不再扩（A-B-C 不达 C）', () => {
  const A = { seq: 1, ts: '2026-12-15T10:00:00.000Z', layer: 'L1', kind: 'user', columns: { turn: 1, step: 1 }, refs: {} };
  const B = { seq: 2, ts: '2026-12-15T10:00:01.000Z', layer: 'L2', kind: 'tool-call', columns: { turn: 1, step: 1, callId: 'c2' }, refs: {} };
  const C = { seq: 3, ts: '2026-12-15T10:00:02.000Z', layer: 'L2', kind: 'tool-result', columns: { callId: 'c2' }, refs: {} };
  const budget = new Budget({ rows: 10, hops: 1 });
  const first = expand([A], [A, B, C], budget);
  assert.ok(first.map((x) => x.seq).includes(2), '一跳能到 B');
  assert.ok(!first.map((x) => x.seq).includes(3), 'A 与 C 无直接关系，一跳不到 C');
  const second = expand(first, [A, B, C], budget, { hops: 5 });
  assert.deepEqual(second.map((x) => x.seq), first.map((x) => x.seq), 'hops 预算耗尽后不再扩');
});

test('I5 显式层与显式面：L0 兜底带 degraded；L1/L2 带 layer+surface；不混 R2 用法文本', () => {
  const p = project([
    ev(1, 'user/message', { terms: ['合并失败'] }),
    ev(2, 'tool/result', { turn: 1, step: 1, callId: 'c1', len: 10, terms: ['toolword'] }),
  ]);
  const l0 = recall('完全没命中', { index: p.index, blocks: p.blocks });
  assert.equal(l0.layer, 'L0');
  assert.equal(l0.degraded, 'L0 only');
  assert.equal(l0.surface, 'current');
  assert.deepEqual(l0.hits, []);
  assert.ok(Array.isArray(l0.catalog) && l0.catalog.includes('i-291:202612'));
  const l0Empty = recall('x', { index: [], blocks: [] });
  assert.equal(l0Empty.layer, 'L0');
  assert.equal(l0Empty.degraded, 'L0 only');

  const l1 = recall('合并失败', { index: p.index, blocks: p.blocks });
  assert.equal(l1.layer, 'L1');
  assert.equal(l1.surface, 'current');
  assert.ok(l1.hits.length >= 1);
  assert.ok(l1.hits.every((h) => h.layer === 'L1' && h.surface === 'current'));
  const l2 = recall('toolword', { index: p.index, blocks: p.blocks, layer: 2 });
  assert.equal(l2.layer, 'L2');
  assert.equal(l2.surface, 'current');
  assert.ok(l2.hits.every((h) => h.layer === 'L2'));
  for (const res of [l0, l1, l2]) {
    const text = JSON.stringify(res);
    assert.equal(/\bR2\b|--guide|MAX_INLINE_BYTES|预算：/.test(text), false, '召回返回不混 R2 用法文本');
    assert.equal(Object.hasOwn(res, 'hintLayer'), false, 'hintLayer 只属提醒，不属召回');
  }
});

test('I5 端到端：关键词命中 L1 → 一跳扩到同 turn.step 的 tool/call/tool/result 指针；L2 显式才出 L2 hits', () => {
  const events = [
    ev(1, 'user/message', { turn: 1, step: 2, terms: ['合并失败'] }),
    ev(2, 'assistant/message', {
      turn: 1, step: 2, terms: ['合并失败'],
      data: { message: { content: [
        { type: 'reasoning', text: '分析合并失败' }, { type: 'text', text: '我来查' },
        { type: 'tool-call', id: 'call_x', name: 'pwsh', arguments: '{"cmd":"git merge"}' },
      ] } },
    }),
    ev(3, 'tool/call', { turn: 1, step: 2, callId: 'call_x', tool: 'pwsh' }),
    ev(4, 'tool/result', { turn: 1, step: 2, callId: 'call_x', tool: 'pwsh', len: 2000 }),
  ];
  const p = project(events);
  const r1 = recall('合并失败', { index: p.index, blocks: p.blocks });
  assert.equal(r1.layer, 'L1');
  assert.ok(r1.hits.length >= 1);
  assert.ok(r1.hits.every((h) => h.layer === 'L1'));
  assert.ok(Array.isArray(r1.l2Pointers) && r1.l2Pointers.some((x) => x.kind === 'tool-result'), 'current 面一跳扩展到 tool/result 指针（tool/call 属 log-only，不混入 current）');
  const asstHit = r1.hits.find((h) => h.kind === 'reasoning' || h.kind === 'text');
  assert.ok(asstHit && Array.isArray(asstHit.l2) && asstHit.l2.some((x) => x.callId === 'call_x'), 'L1 行挂 l2 指针');
  assert.equal(r1.l2Pointers.some((x) => x.kind === 'tool-result'), true);

  const r2 = recall({ q: '合并失败', layer: 'L2' }, { index: p.index, blocks: p.blocks });
  assert.equal(r2.layer, 'L2');
  assert.ok(r2.hits.length >= 1);
  assert.ok(r2.hits.every((h) => h.layer === 'L2'));
  assert.ok(r2.hits.some((h) => h.seq === 4 && h.kind === 'tool-result') && !r2.hits.some((h) => h.seq === 3 && h.kind === 'tool-call'), 'current 面只出 tool/result 事件（assistant 内嵌 tool-call 分片仍属 current）');
  const rLogOnly = recall({ q: 'call_x', layer: 'L2', surface: 'log-only' }, { index: p.index, blocks: p.blocks });
  assert.ok(rLogOnly.hits.some((h) => h.seq === 3 && h.kind === 'tool-call'), 'log-only 面显式取回 tool/call');
});

test('I6 根唯一：写侧副本 cwd 与读侧主仓 root 同根；a/../b、尾斜杠、大小写变体不越界', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'memory-blocks-root-'));
  try {
    const main = path.join(root, 'repo');
    const wt = path.join(main, '.Concerto', 'worktrees', 'issue-291');
    mkdirSync(path.join(main, '.Concerto'), { recursive: true });
    mkdirSync(wt, { recursive: true });
    const a = resolveArchiveRoot({ cwd: wt });
    const b = resolveArchiveRoot({ cwd: main, root: main });
    const c = resolveArchiveRoot(wt, { root: main });
    const d = resolveArchiveRoot({ cwd: `${wt}/a/../b/` });
    const e = resolveArchiveRoot({ cwd: `${wt}/`, root: `${main}/` });
    assert.equal(a, b);
    assert.equal(c, a);
    assert.equal(d, a);
    assert.equal(e, a);
    assert.ok(a.replace(/\\/g, '/').endsWith('/.Concerto/memory/archive'));
    assert.equal(resolveArchiveRoot({ cwd: `${main}/.Concerto/../` }), a);

    // sub 越界拦截（前缀补分隔符）
    assert.equal(isWithin('C:/repo', 'a/../b'), true);
    assert.equal(isWithin('C:/repo', '../outside'), false);
    assert.equal(isWithin('C:/repo', 'C:/repo2/x'), false);
    assert.equal(resolveArchiveRoot({ cwd: 'C:/repo', root: 'C:/repo', sub: 'a/../b' }), 'C:/repo/.Concerto/memory/archive');
    assert.throws(() => resolveArchiveRoot({ cwd: 'C:/repo', root: 'C:/repo', sub: '../outside' }), (err) => err.code === 'ARCHIVE_ROOT_ESCAPE');
    assert.throws(() => resolveArchiveRoot({ cwd: 'C:/repo1/.Concerto/worktrees/issue-1', root: 'C:/repo2' }), (err) => err.code === 'ARCHIVE_ROOT_MISMATCH');

    // 本仓真实布局：按 `.Concerto/worktrees/<name>` 标记回卷主仓；主检出（无该标记）即自身。
    const worktree = path.resolve(here, '..');
    const segs = worktree.split(path.sep);
    const marker = segs.findIndex((s, i) => s === '.Concerto' && segs[i + 1] === 'worktrees');
    const repoMain = marker >= 0 ? (segs.slice(0, marker).join(path.sep) || path.parse(worktree).root) : worktree;
    assert.equal(resolveArchiveRoot(worktree), resolveArchiveRoot(repoMain));

    // 索引行 logPath 绝对化（相对路径补 /）
    const p = project([ev(1, 'user/message', { logPath: 'sessions/s-1/session.v4.jsonl.zstd' })]);
    assert.ok(p.index[0].logPath.startsWith('/') && p.index[0].logPath.endsWith('session.v4.jsonl.zstd'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('I6 logPath：~/ 展开为绝对路径（不保留 ~），反斜杠归一', () => {
  const p = project([ev(1, 'user/message', { logPath: '~\\dsh\\sessions\\ws\\s-1\\session.v4.jsonl.zstd' })]);
  const lp = p.index[0].logPath;
  assert.ok(/^(\/|[A-Za-z]:\/)/.test(lp), `logPath 应为绝对路径：${lp}`);
  assert.equal(lp.includes('~'), false);
  assert.ok(lp.endsWith('/dsh/sessions/ws/s-1/session.v4.jsonl.zstd'));
});

test('I4 真字节封顶：小 len 行也按返回 hit 的实际序列化字节扣账，预算不够不给 hit', () => {
  const events = Array.from({ length: 20 }, (_, i) => ev(100 + i, 'user/message', { ts: `2026-12-15T10:00:${String(i).padStart(2, '0')}.000Z`, len: 1, terms: ['kw'] }));
  const p = project(events);
  const tiny = new Budget({ bytes: 100, rows: 100, hops: 0 });
  const rTiny = recall('kw', { index: p.index, blocks: p.blocks, budget: tiny });
  const usedTiny = rTiny.hits.reduce((n, h) => n + Buffer.byteLength(JSON.stringify(h), 'utf8'), 0);
  assert.ok(usedTiny <= 100, `返回 hit 字节 ${usedTiny} 应 ≤ 100`);
  assert.ok(rTiny.hits.length < 20, '20 条 len=1 不能全部返回');
  assert.equal(rTiny.truncated, 'TRUNCATED');
  assert.ok(rTiny.remainingSeq.length > 0);

  // 预算够时：实际返回 hit 字节之和 ≤ 预算扣账上限
  const mid = new Budget({ bytes: 2000, rows: 100, hops: 0 });
  const rMid = recall('kw', { index: p.index, blocks: p.blocks, budget: mid });
  const usedMid = rMid.hits.reduce((n, h) => n + Buffer.byteLength(JSON.stringify(h), 'utf8'), 0);
  assert.ok(rMid.hits.length > 0 && usedMid <= 2000, `返回 hit 字节 ${usedMid} 应 ≤ 2000`);
  assert.ok(mid.bytes <= 2000 && mid.bytes >= 0);
});

test('日期谓词：q="YYYY-MM-DD" 只命中当日（读 pred.since/pred.until，不是空 q.since/q.until）', () => {
  const p = project([
    ev(1, 'user/message', { ts: '2026-12-15T10:00:00.000Z', terms: ['kw'] }),
    ev(2, 'user/message', { ts: '2026-12-14T10:00:00.000Z', terms: ['kw'] }),
    ev(3, 'user/message', { ts: '2026-12-13T10:00:00.000Z', terms: ['kw'] }),
  ]);
  const r = recall({ q: '2026-12-14', hops: 0 }, { index: p.index, blocks: p.blocks });
  assert.deepEqual(r.hits.map((h) => h.seq), [2]);

  const rL2 = recall({ q: '2026-12-15', layer: 'L2', hops: 0 }, { index: p.index, blocks: p.blocks });
  assert.equal(rL2.hits.length, 0);
});

test('carry 指针仅同 scope 连续时写；跨 scope 即使间隔 <1h 也不互连', () => {
  const crossScope = project([
    { seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', issue: '291' },
    { seq: 2, ts: '2026-12-15T10:10:00.000Z', type: 'user/message', issue: '292' },
  ]);
  assert.deepEqual(crossScope.blocks.map((b) => b.block), ['i-291:202612', 'i-292:202612']);
  assert.deepEqual(crossScope.blocks[0].carryOut, []);
  assert.deepEqual(crossScope.blocks[1].carryIn, []);
  assert.deepEqual(crossScope.index[0].carryOut, []);

  // 同 scope 跨月连续仍写 carry
  const sameScope = project([
    { seq: 1, ts: '2026-12-31T23:50:00.000Z', type: 'user/message', issue: '291' },
    { seq: 2, ts: '2027-01-01T00:10:00.000Z', type: 'user/message', issue: '291' },
  ]);
  assert.equal(sameScope.blocks[0].carryOut.length, 1);
  assert.equal(sameScope.blocks[1].carryIn.length, 1);
});

test('hops:0 真正关闭扩展；expand 逐行扣 rows 预算', () => {
  const p = project([
    ev(1, 'user/message', { turn: 1, step: 1, terms: ['kw'] }),
    ev(2, 'tool/call', { turn: 1, step: 1, callId: 'c1', tool: 'pwsh', terms: [] }),
    ev(3, 'tool/result', { turn: 1, step: 1, callId: 'c1', tool: 'pwsh', len: 10 }),
  ]);
  const r0 = recall({ q: 'kw', hops: 0 }, { index: p.index, blocks: p.blocks, budget: new Budget({ rows: 20, hops: 1 }) });
  assert.equal(r0.hops, 0);
  assert.equal(Object.hasOwn(r0, 'l2Pointers'), false, 'hops:0 不应带出扩展指针');

  // 直接命中关键词的 L2 种子行：hops:0 也不得变成 l2Pointers；仅命中 L2 时显式 L0 兜底。
  const p2 = project([
    ev(1, 'user/message', { turn: 1, step: 1, terms: ['kw'] }),
    ev(2, 'tool/call', { turn: 1, step: 1, callId: 'c1', tool: 'pwsh', terms: ['kw'] }),
  ]);
  const rNoHop = recall({ q: 'kw', hops: 0 }, { index: p2.index, blocks: p2.blocks });
  assert.deepEqual(rNoHop.hits.map((h) => h.seq), [1]);
  assert.equal(Object.hasOwn(rNoHop, 'l2Pointers'), false, 'hops:0 关闭扩展，直接命中的 L2 种子也不进 l2Pointers');
  const onlyL2 = project([ev(2, 'tool/call', { turn: 1, step: 1, callId: 'c1', tool: 'pwsh', terms: ['onlytool'] })]);
  const rOnly = recall({ q: 'onlytool', hops: 0 }, { index: onlyL2.index, blocks: onlyL2.blocks });
  assert.equal(rOnly.layer, 'L0');
  assert.equal(rOnly.degraded, 'L0 only');
  assert.equal(Object.hasOwn(rOnly, 'l2Pointers'), false, 'L0 兜底不带 L2 指针');
  // 默认 hops=1：L1 无命中、一跳只带出 L2 指针时也不得返回「hits 空却标 L1」，必须显式 L0 兜底。
  const onlyL2Linked = project([
    ev(2, 'tool/call', { turn: 1, step: 1, callId: 'c1', tool: 'pwsh', terms: ['onlytool'] }),
    ev(3, 'tool/result', { turn: 1, step: 1, callId: 'c1', tool: 'pwsh', terms: [] }),
  ]);
  const rOnlyDefault = recall({ q: 'onlytool' }, { index: onlyL2Linked.index, blocks: onlyL2Linked.blocks, terms: onlyL2Linked.terms });
  assert.equal(rOnlyDefault.layer, 'L0');
  assert.equal(rOnlyDefault.degraded, 'L0 only');
  assert.deepEqual(rOnlyDefault.hits, []);
  assert.equal(Object.hasOwn(rOnlyDefault, 'l2Pointers'), false, 'L0 兜底不返回半层 L2 指针');

  const A = { seq: 1, ts: '2026-12-15T10:00:00.000Z', layer: 'L1', columns: { turn: 1, step: 1 }, refs: {} };
  const B = { seq: 2, ts: '2026-12-15T10:00:01.000Z', layer: 'L1', columns: { turn: 1, step: 1 }, refs: {} };
  const C = { seq: 3, ts: '2026-12-15T10:00:02.000Z', layer: 'L1', columns: { turn: 1, step: 1 }, refs: {} };
  const b0 = new Budget({ rows: 5, hops: 1 });
  const out0 = expand([A], [A, B, C], b0, { hops: 0 });
  assert.deepEqual(out0.map((x) => x.seq), [1]);
  assert.equal(b0.rows, 5, 'hops:0 不扣预算');

  const b1 = new Budget({ rows: 1, hops: 1 });
  const out1 = expand([A], [A, B, C], b1);
  assert.equal(out1.length, 1 + 1, 'rows 预算 1 只允许多扩 1 行');
  assert.equal(b1.rows, 0, 'expand 新增行从 rows 预算扣减');
});

test('renderReminder：R0≤3 / R1≤3 / R0+R1≤6、hintLayer 枚举、命令名来自 COMMANDS、目录 shown/total/truncated、R2 显式', () => {
  const index = Array.from({ length: 5 }, (_, i) => ({
    block: `i-291:2026${String(10 + i).padStart(2, '0')}`,
    seqFrom: i * 100 + 1,
    seqTo: i * 100 + 50,
    from: `2026-${String(10 + i).padStart(2, '0')}-01T00:00:00.000Z`,
    to: `2026-${String(10 + i).padStart(2, '0')}-28T00:00:00.000Z`,
    count: 10 + i,
    bytes: 1000 + i,
  }));
  const r0 = renderReminder('R0', { index });
  const r1 = renderReminder('R1', { index });
  assert.ok(r0.length <= 3 && r1.length <= 3 && r0.length + r1.length <= 6);
  assert.equal(r0.hintLayer, 'R0');
  assert.equal(r1.hintLayer, 'R1');
  assert.ok(r0.every((line) => line.startsWith('[R0]')));
  assert.ok(r1.every((line) => line.startsWith('[R1]')));
  assert.ok(r0.join('\n').includes('5 块'));
  assert.ok(r0.join('\n').includes(`${COMMANDS.QUERY} ${COMMANDS.Q}`));
  assert.ok(r0.join('\n').includes(COMMANDS.CATALOG));
  assert.equal(r1.shown, 3);
  assert.equal(r1.total, 5);
  assert.equal(r1.truncated, true);
  assert.ok(r1.join('\n').includes('shown=3/total=5/truncated=true'));
  assert.ok(r1.join('\n').includes('M 行=60'), '行数只在 R1 展开时给');
  assert.ok(r1.join('\n').includes('i-291:202612'), '目录取最近3块（最新在前）');
  assert.ok(!r1.join('\n').includes('i-291:202610'), '更老的块不展开');
  assert.ok(r1.join('\n').includes('L1') && r1.join('\n').includes('turn.step.callId'));
  assert.ok(RELATIONS.every((rel) => r1.join('\n').includes(rel)));

  // R0 不随块内行数/字节变化（块号不变则逐字相同）
  const mutated = index.map((x) => ({ ...x, count: x.count + 99, bytes: x.bytes + 999 }));
  assert.deepEqual(renderReminder('R0', { index: mutated }), r0);

  // 命令 token 全部来自 COMMANDS（改回硬编码即红）
  const allowed = new Set(Object.values(COMMANDS));
  const tokens = [...r0, ...r1].join('\n').match(/code_memory \w+|--[a-z][a-z-]+/g) ?? [];
  assert.ok(tokens.length >= 2);
  for (const tok of tokens) assert.ok(allowed.has(tok), `命令 token 应来自 COMMANDS：${tok}`);

  // R2 只在 --guide / 首次 --full 显式出现
  assert.deepEqual(renderReminder('R2', { index }), []);
  const guide = renderReminder('R2', { index, guide: true });
  const fullFirst = renderReminder('R2', { index, fullFirst: true });
  assert.ok(guide.length > 0 && fullFirst.length > 0);
  assert.ok(guide.join('\n').includes(COMMANDS.EXPAND) && guide.join('\n').includes(COMMANDS.FULL));
  assert.ok(guide.join('\n').includes(`MAX_INLINE_BYTES=${MAX_INLINE_BYTES}`));
  assert.ok(guide.join('\n').includes(`MAX_RECALL_BYTES=${MAX_RECALL_BYTES}`));

  // phase 为只读枚举：非法 phase 返回 []；stats 里自由文本标签不改变输出
  assert.deepEqual(renderReminder('R9', { index }), []);
  assert.deepEqual(renderReminder('R1', { index, tags: ['自由文本', '合并失败'], label: 'x', phase: 'R2' }), renderReminder('R1', { index }));

  // hintBudget 与 hits 分账：提醒只扣 hints 账本
  const budget = new Budget({ bytes: 32768, rows: 50 });
  renderReminder('R0', { index, hintBudget: budget });
  assert.ok(budget.hintBudget.bytes < 32768);
  assert.equal(budget.bytes, 32768, '提醒字节不计入 hits 账本');
});

test('recall 的 hintBudget 与 hits 分账：hints 再大也不挤掉 hits', () => {
  const p = project([
    ev(1, 'user/message', { terms: ['kw'] }),
    ev(2, 'user/message', { ts: '2026-12-15T10:00:05.000Z', terms: ['kw'] }),
  ]);
  const b1 = new Budget({ bytes: 20000, rows: 50 });
  const r1 = recall('kw', { index: p.index, blocks: p.blocks, budget: b1 });
  const b2 = new Budget({ bytes: 20000, rows: 50 });
  const r2 = recall('kw', { index: p.index, blocks: p.blocks, budget: b2, hints: ['x'.repeat(30000)] });
  assert.equal(r2.hits.length, r1.hits.length, 'hints 不挤占 hits');
  assert.equal(b2.bytes, b1.bytes);
  assert.ok(b2.hintBudget.bytes < 32768, 'hints 从自己的账本扣');
});

test('反证①：旧实现把正文/preview 写进块 → I1 判据必红', () => {
  const secret = '旧实现写进块的正文_5d2b';
  const p = project([ev(1, 'user/message', { terms: ['x'], data: { message: { content: [{ type: 'text', text: secret }] } } })]);
  assert.equal(contains(p.blocks, secret), false, '真实现不含正文');
  assert.equal(contains(p.index, secret), false, '索引行也不含正文');
  const row = p.blocks[0].rows[0];
  // 旧实现把 preview 落进块，这两条断言直接红（不依赖伪造对象）。
  assert.equal(Object.hasOwn(row, 'preview'), false, '索引行不得落 preview（只能 recall 现算）');
  assert.equal(Object.hasOwn(row.columns, 'preview'), false);
  assert.equal(contains(row, secret), false);
  const r = recall('x', { index: p.index, blocks: p.blocks });
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].derived, true, 'preview 由 recall 现算并标 derived');
  assert.equal(contains(r.hits[0].preview, secret), false, '现算 preview 也不复制正文');
});

test('反证②：旧黑名单准入 request/header、system/message → I3 判据必红', () => {
  const bigHeader = ev(10, 'request/header', { len: 162553, data: { header: 'H'.repeat(162553) } });
  const bigSystem = ev(11, 'system/message', { len: 20492, data: { message: { content: [{ type: 'text', text: 'S'.repeat(20492) }] } } });
  // 旧实现按黑名单（只排 plugin:timeline）会放进这两种元数据；白名单口径必须在 classify/project 里拒收。
  for (const e of [bigHeader, bigSystem]) {
    assert.equal(String(e.type).startsWith('plugin:'), false, '旧黑名单口径会收下该元数据');
  }
  const p = project([bigHeader, bigSystem]);
  assert.equal(classify(bigHeader).admitted, false);
  assert.equal(classify(bigSystem).admitted, false);
  assert.equal(p.unknownTypeCount, 2, '白名单口径计入 unknownTypeCount');
  assert.equal(p.blocks.length, 0, '被拒元数据不建空块');
  assert.equal(contains(p.index, 'H'.repeat(100)), false);
});

test('反证③：命令名硬编码 / 24 行固定目录 / 无预算旧 recall / 静默降级 L1 → 对应判据必红', () => {
  // 硬编码命令名：COMMANDS 不含旧名，真实提醒输出里的命令 token 全部来自 COMMANDS
  assert.ok(!Object.values(COMMANDS).includes('code_memories query'));
  // 24 行固定目录：12 个块下 R1 仍只列最近 3 块；回到 24 行即红。
  const idx = Array.from({ length: 12 }, (_, i) => ({
    block: `i-291:2026${String(i + 1).padStart(2, '0')}`,
    seqFrom: i * 10 + 1, seqTo: i * 10 + 10,
    from: `2026-${String(i + 1).padStart(2, '0')}-01T00:00:00.000Z`,
    to: `2026-${String(i + 1).padStart(2, '0')}-28T00:00:00.000Z`,
    count: 10, bytes: 100,
  }));
  const rr0 = renderReminder('R0', { index: idx });
  const rr1 = renderReminder('R1', { index: idx });
  assert.ok(rr0.length <= 3 && rr1.length <= 3, 'R0/R1 各 ≤3 行');
  assert.ok(rr0.join('\n').length > 0 && rr1[0].includes('shown=3/total=12/truncated=true'), 'R1 标出只展示 3/12');
  assert.equal((rr1[0].match(/i-291:2026\d\d/g) ?? []).length, 3, 'R1 目录只写最近 3 块，不是 24 行固定目录');
  // 无预算旧 recall：20 条 L2 事件在 20000B 预算下必须截断并给剩余 seq。
  const p = project(Array.from({ length: 20 }, (_, i) => ev(100 + i, 'tool/result', {
    turn: i + 1, step: 1, callId: `c${i}`, tool: 'pwsh', len: 5000, terms: ['needle'],
  })));
  const r = recall({ q: 'needle', layer: 'L2' }, { index: p.index, blocks: p.blocks, budget: new Budget({ bytes: 20000, rows: 50 }) });
  assert.equal(r.truncated, 'TRUNCATED');
  assert.ok(Array.isArray(r.remainingSeq) && r.remainingSeq.length > 0, '超限必须给 remainingSeq');
  assert.ok(r.hits.length > 0 && r.hits.length < 20, '预算只放行一部分命中');
  // 静默降级 L1：无命中必须显式 L0 + degraded，回到 {hits:[], layer:'L1'} 即红。
  const l0 = recall('没命中', { index: p.index, blocks: p.blocks });
  assert.equal(l0.layer, 'L0');
  assert.equal(l0.degraded, 'L0 only');
  assert.deepEqual(l0.hits, []);
});

test('回归：L1→L2 指针按 scope 隔离，不跨 issue 挂 refs.l2', () => {
  const p = project([
    { seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', issue: '1', turn: 1, step: 1 },
    { seq: 3, ts: '2026-12-15T10:00:01.000Z', type: 'tool/call', issue: '2', turn: 1, step: 1, callId: 'call_b' },
  ]);
  const l1 = p.blocks.find((b) => b.scope === 'i-1').rows[0];
  assert.deepEqual(l1.refs.l2, [], 'issue 1 的 L1 行不得指向 issue 2 的 call_b');
});

test('回归：同层不是关系边；不同 scope 的同类行不被默认一跳带入', () => {
  const p = project([
    { seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', issue: '1', sid: 'a', terms: ['alpha'] },
    { seq: 2, ts: '2026-12-15T10:00:10.000Z', type: 'user/message', issue: '2', sid: 'b', terms: ['beta'] },
    { seq: 3, ts: '2026-12-15T10:00:20.000Z', type: 'user/message', issue: '2', sid: 'b', terms: ['gamma'] },
  ]);
  const r = recall('alpha', { index: p.index, blocks: p.blocks });
  assert.deepEqual(r.hits.map((h) => h.seq), [1], '只返回关键词命中的 seq 1');
});

test('回归：扩展与命中共用预算时先保证命中，rows 不重复扣减', () => {
  const base = Date.parse('2026-12-15T10:00:00.000Z');
  const events = Array.from({ length: 30 }, (_, i) => ({
    seq: i + 1,
    ts: new Date(base + i * 60_000).toISOString(),
    type: 'user/message',
    issue: '291',
    sid: 's-1',
    terms: i < 10 ? ['needle'] : ['other'],
  }));
  const p = project(events);
  const b = new Budget({ rows: 20, hops: 1 });
  const r = recall('needle', { index: p.index, blocks: p.blocks, budget: b });
  assert.ok(r.hits.length >= 10, `10 条种子命中不能因扩展归零：${r.hits.length}`);
  for (let seq = 1; seq <= 10; seq += 1) {
    assert.ok(r.hits.some((h) => h.seq === seq), `种子 seq ${seq} 应返回`);
  }
  assert.ok(r.hits.length <= 20, '种子 + 扩展合计不得超过 rows 预算');
  assert.ok(b.rows >= 0 && b.rows <= 20);

  const r0 = recall({ q: 'needle', hops: 0 }, { index: p.index, blocks: p.blocks });
  assert.deepEqual(r0.hits.map((h) => h.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test('回归：无 seq 行不把块 seqFrom/seqTo 写成 0', () => {
  const p = project([{ ts: '2026-12-15T10:00:00.000Z', type: 'user/message', issue: '291' }]);
  assert.equal(p.blocks[0].rows[0].seq, null);
  assert.equal(p.blocks[0].seqFrom, null);
  assert.equal(p.blocks[0].seqTo, null);
  assert.equal(p.index[0].seqFrom, undefined);
  assert.equal(p.index[0].seqTo, undefined);
});

test('回归：text/path 命中与结构化过滤同一路径（issue/sid/since/until 不被旁路）', () => {
  const p = project([
    ev(1, 'user/message', { issue: '1', sid: 's-1', ts: '2026-12-10T10:00:00.000Z', terms: ['kw'] }),
    ev(2, 'user/message', { issue: '2', sid: 's-1', ts: '2026-12-14T10:00:00.000Z', terms: ['kw'] }),
    ev(3, 'user/message', { issue: '1', sid: 'other', ts: '2026-12-15T10:00:00.000Z', terms: ['kw'] }),
    ev(4, 'user/message', { issue: '1', sid: 's-1', ts: '2026-12-15T11:00:00.000Z', terms: ['kw'], path: 'src/file.js' }),
  ]);
  const ctx = { index: p.index, blocks: p.blocks };
  assert.deepEqual(recall({ q: 'kw', issue: '2', hops: 0 }, ctx).hits.map((h) => h.seq), [2]);
  assert.deepEqual(recall({ q: 'kw', sid: 'other', hops: 0 }, ctx).hits.map((h) => h.seq), [3]);
  assert.deepEqual(recall({ q: 'kw', since: '2026-12-14T00:00:00.000Z', hops: 0 }, ctx).hits.map((h) => h.seq), [2, 3, 4]);
  assert.deepEqual(recall({ q: 'kw', until: '2026-12-11T00:00:00.000Z', hops: 0 }, ctx).hits.map((h) => h.seq), [1]);
  assert.equal(recall({ q: 'src/file.js', issue: '2', hops: 0 }, ctx).hits.length, 0);
  assert.deepEqual(recall({ q: 'src/file.js', issue: '1', hops: 0 }, ctx).hits.map((h) => h.seq), [4]);
});

test('回归：L2 指针计入 Budget 且超限标 TRUNCATED', () => {
  const events = [
    ev(1, 'user/message', { turn: 1, step: 1, terms: ['needle'] }),
    ...Array.from({ length: 200 }, (_, i) => ev(1000 + i, 'tool/result', {
      turn: i + 2, step: 1, callId: `c${i}`, tool: 'pwsh', terms: [], len: 5000,
    })),
  ];
  const p = project(events);
  const budget = new Budget({ bytes: 1200, rows: 40, hops: 1 });
  const r = recall({ q: 'needle', hops: 1 }, { index: p.index, blocks: p.blocks, budget });
  assert.deepEqual(r.hits.map((h) => h.seq), [1], 'L1 种子命中');
  assert.ok(Array.isArray(r.l2Pointers) && r.l2Pointers.length > 0 && r.l2Pointers.length < 200, '一跳扩展的 L2 邻行以指针返回');
  assert.ok(Buffer.byteLength(JSON.stringify(r.l2Pointers), 'utf8') <= 1200, 'L2 指针序列化后也应在预算内');
  assert.equal(r.truncated, 'TRUNCATED');
  assert.ok(r.remainingSeq.length > 0);
  assert.ok(budget.bytes >= 0 && budget.rows >= 0);
});

test('回归：callId / turn.step 可检索，expand 支持 <seq|turn.step|callId> 入口', () => {
  const p = project([
    ev(1, 'user/message', { turn: 1, step: 1, terms: ['hello'] }),
    ev(2, 'tool/call', { turn: 1, step: 1, callId: 'call_x', tool: 'pwsh', len: 10 }),
    ev(3, 'tool/result', { turn: 1, step: 1, callId: 'call_x', tool: 'pwsh', len: 2000 }),
    ev(4, 'tool/call', { turn: 2, step: 1, callId: 'call_y', tool: 'pwsh', len: 10 }),
  ]);
  const ctx = { index: p.index, blocks: p.blocks };
  // 自由词按 callId 命中 L2 tool/call 与 tool/result（旧 rowTokens 漏 callId 时返回 []）
  const byFree = recall({ q: 'call_x', layer: 'L2', hops: 0 }, ctx);
  assert.deepEqual(byFree.hits.map((h) => h.seq), [3], 'current 面自由词 callId 命中 tool/result（tool/call 属 log-only）');
  const byFreeLogOnly = recall({ q: 'call_x', layer: 'L2', hops: 0, surface: 'log-only' }, ctx);
  assert.deepEqual(byFreeLogOnly.hits.map((h) => h.seq), [2], 'log-only 面自由词 callId 命中 tool/call');
  assert.ok(byFree.hits.every((h) => h.layer === 'L2'));
  const byLower = recall({ q: 'call_x', layer: 'l2', hops: 0 }, ctx);
  assert.equal(byLower.layer, 'L2', "layer:'l2' 小写与 'L2' 等价");
  assert.deepEqual(byLower.hits.map((h) => h.seq), [3]);
  // turn.step 谓词（旧实现把它误判成 path，命中为空）
  const byTurnStep = recall({ q: '1.1', layer: 'L2', hops: 0 }, ctx);
  assert.deepEqual(byTurnStep.hits.map((h) => h.seq), [3], 'turn.step 谓词在当前面命中同轮 tool/result');
  // expand 目标入口：callId / turn.step / seq
  for (const target of ['call_x', '1.1', '3']) {
    const out = recall({ expand: target }, ctx);
    assert.equal(out.layer, 'L2', `expand=${target} 展开 L2`);
    assert.deepEqual(out.hits.map((h) => h.seq), [3], `expand=${target} 命中对应行`);
  }
  const outLogOnly = recall({ expand: '2', surface: 'log-only' }, ctx);
  assert.equal(outLogOnly.layer, 'L2');
  assert.deepEqual(outLogOnly.hits.map((h) => h.seq), [2], 'log-only 面 expand=seq 命中 tool/call');
  // 提醒文案宣称的可查列 callId 必须与检索入口一致（文案与实现的同源回归）
  const r1hint = renderReminder('R1', { index: p.index });
  assert.ok(r1hint.join('\n').includes('callId'));
  const r2hint = renderReminder('R2', { index: p.index, guide: true });
  assert.ok(r2hint.join('\n').includes(`${COMMANDS.EXPAND} <seq|turn.step|callId>`));
});

test('回归：L2 邻行 rows 只扣一次（Budget{rows:2,hops:1} 不丢项、不误标 TRUNCATED）', () => {
  const p = project([
    ev(1, 'user/message', { turn: 1, step: 1, terms: ['seed'] }),
    ev(2, 'tool/result', { turn: 1, step: 1, callId: 'call_n', tool: 'pwsh', len: 100 }),
  ]);
  const b = new Budget({ rows: 2, hops: 1 });
  const r = recall({ q: 'seed' }, { index: p.index, blocks: p.blocks, budget: b });
  assert.deepEqual(r.hits.map((h) => h.seq), [1], 'L1 种子命中');
  assert.equal(b.rows, 0, '种子 1 行 + 同 turn.step 邻行 1 行，正好 2 行预算');
  assert.ok(Array.isArray(r.l2Pointers) && r.l2Pointers.some((x) => x.seq === 2), '邻行作为 L2 指针返回，不因双扣丢失');
  assert.equal(r.truncated, undefined, '不因双扣误标 TRUNCATED');
  assert.ok(r.remainingSeq === undefined || r.remainingSeq.length === 0);
});

test('回归：renderReminder 实际受 hintBudget 约束（扣不下丢行并标 truncated；R2 零预算）', () => {
  const index = [{
    block: 'i-291:202611', seqFrom: 1, seqTo: 9,
    from: '2026-11-01T00:00:00.000Z', to: '2026-11-30T00:00:00.000Z', count: 9, bytes: 100,
  }];
  const tiny = new Budget({ hintBytes: 1, hintRows: 1 });
  const rTiny = renderReminder('R0', { index, hintBudget: tiny });
  assert.equal(rTiny.length, 0);
  assert.equal(rTiny.truncated, true);
  assert.deepEqual(tiny.hintBudget, { bytes: 1, rows: 1, hops: 0 });

  const oneRow = new Budget({ hintBytes: 1000, hintRows: 1 });
  const rOne = renderReminder('R0', { index, hintBudget: oneRow });
  assert.equal(rOne.length, 1);
  assert.equal(rOne.truncated, true);
  assert.equal(oneRow.hintBudget.rows, 0);
  assert.ok(oneRow.hintBudget.bytes < 1000);

  const guideBudget = new Budget({ hintBytes: 1, hintRows: 1 });
  const guide = renderReminder('R2', { index, guide: true, hintBudget: guideBudget });
  assert.ok(guide.length > 0);
  assert.deepEqual(guideBudget.hintBudget, { bytes: 1, rows: 1, hops: 0 });
});

test('selfCheck() 六条不变式真跑通过', () => {
  assert.match(selfCheck(), /I1–I6 OK/);
});

test('回归：terms 倒排 index 由 project 派生，recall 走倒排候选（ctx.terms 缺省时现建回退）', () => {
  const p = project([
    ev(1, 'user/message', { terms: ['合并失败'], path: 'src/file.js' }),
    ev(2, 'user/message', { terms: ['other'] }),
  ]);
  assert.ok(p.terms && typeof p.terms === 'object');
  const bucket = p.terms['合并失败'];
  assert.ok(Array.isArray(bucket) && bucket.length === 1);
  assert.equal(bucket[0].block, p.index[0].block);
  assert.equal(bucket[0].line, 1);
  assert.equal(bucket[0].seq, 1);
  assert.ok(Array.isArray(p.terms['src/file.js']), 'path 进倒排');

  const viaTerms = recall('合并失败', { index: p.index, blocks: p.blocks, terms: p.terms, hops: 0 });
  const fallbackBuild = recall('合并失败', { index: p.index, blocks: p.blocks, hops: 0 });
  assert.deepEqual(viaTerms.hits.map((h) => h.seq), [1]);
  assert.deepEqual(fallbackBuild.hits.map((h) => h.seq), [1], '未传 terms 时按块现建同一倒排');
  const emptyTerms = recall('合并失败', { index: p.index, blocks: p.blocks, terms: {}, hops: 0 });
  assert.equal(emptyTerms.hits.length, 0, 'ctx.terms 作为候选入口被实际使用，不是绕回全行扫描');
});

test('回归：单 query 整体 JSON 字节（含信封、hits 数组逗号与 remainingSeq）≤ Budget', () => {
  const base = Date.parse('2026-12-15T10:00:00.000Z');
  const p = project(Array.from({ length: MAX_EVENTS }, (_, i) => ev(10000 + i, 'user/message', {
    ts: new Date(base + i * 1000).toISOString(),
    terms: ['needle'],
    len: 1,
  })));
  const budget = new Budget({ bytes: MAX_RECALL_BYTES, rows: 1000, hops: 1 });
  const r = recall({ q: 'needle' }, { index: p.index, blocks: p.blocks, terms: p.terms, budget });
  const total = Buffer.byteLength(JSON.stringify(r), 'utf8');
  assert.ok(total <= MAX_RECALL_BYTES, `整包 JSON ${total} 应 ≤ ${MAX_RECALL_BYTES}`);
  assert.ok(r.hits.length > 0 && r.hits.length < MAX_EVENTS);
  assert.equal(r.truncated, 'TRUNCATED');
  assert.ok(Array.isArray(r.remainingSeq) && r.remainingSeq.length > 0, '截断后仍保留剩余 seq 指针');
  assert.ok(budget.bytes >= 0);

  const tiny = new Budget({ bytes: 100, rows: 100, hops: 0 });
  const rTiny = recall({ q: 'needle', hops: 0 }, { index: p.index, blocks: p.blocks, terms: p.terms, budget: tiny });
  assert.ok(Buffer.byteLength(JSON.stringify(rTiny), 'utf8') <= 100, '极小预算下整包也不超上限');
  assert.equal(rTiny.truncated, 'TRUNCATED');
});

test('#319 真实宿主事件形状：正文提取走 data.content / data.message.content / data.arguments / inserted，len 不再为 0', () => {
  const userParts = [{ type: 'text', text: '真实宿主 user 消息正文' }];
  const asstParts = [
    { type: 'reasoning', text: '想' },
    { type: 'text', text: '答' },
    { type: 'tool-call', id: 'call_1', name: 'pwsh', arguments: '{"command":"ls"}' },
  ];
  const resultParts = [{ type: 'text', text: 'out' }];
  const inboxParts = [{ type: 'text', text: 'inbox' }];
  // 宿主真实形状（无 ev.len、无 ev.ts，只有 time）：取自真实 DSH 会话日志的字段路径。
  const real = [
    { seq: 1, time: 1796611468742, type: 'user/message', surfaceOp: 'append', data: { role: 'user', content: userParts, source: { kind: 'user' }, id: 'u1' } },
    { seq: 2, time: 1796611492359, type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: asstParts } } },
    { seq: 3, time: 1796611492360, type: 'tool/call', data: { turn: 1, step: 1, callId: 'call_1', name: 'pwsh', arguments: '{"command":"ls"}' } },
    { seq: 4, time: 1796611493088, type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call_1', content: resultParts } } },
    { seq: 5, time: 1796611466177, type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, inserted: [{ role: 'user', content: inboxParts, id: 'i1' }] } },
  ];
  const b64 = (v) => Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v), 'utf8');

  // classify：显式 ev.len 缺省时按真实字段计算。
  assert.equal(classify(real[0]).len, b64(userParts), 'user/message → data.content');
  assert.ok(classify(real[0]).len > 0, 'user/message len 必须非 0（#318 实测缺口）');
  assert.equal(classify(real[1]).len, b64(asstParts), 'assistant/message → data.message.content');
  assert.equal(classify(real[2]).len, b64('{"command":"ls"}'), 'tool/call → data.arguments');
  assert.equal(classify(real[3]).len, b64(resultParts), 'tool/result → data.message.content');
  assert.equal(classify(real[4]).len, b64([inboxParts]), 'agent/inbox/spliced → data.inserted[].content');

  // project：块行 len 与 classify 一致，assistant 子项拆分同样共用内容路径。
  const p = project(real);
  const rows = p.blocks.flatMap((b) => b.rows);
  const row = (seq, kind) => rows.find((r) => r.seq === seq && (!kind || r.kind === kind));
  assert.equal(row(1).len, b64(userParts), '块行 user/message len 正确');
  assert.ok(row(1).len > 0);
  assert.equal(row(2, 'reasoning').len, b64('想'));
  assert.equal(row(2, 'text').len, b64('答'));
  assert.equal(row(2, 'tool-call').len, b64('{"command":"ls"}'));
  assert.equal(row(3).len, b64('{"command":"ls"}'));
  assert.equal(row(4).len, b64(resultParts));
  assert.equal(row(5).len, b64([inboxParts]));
});

test('#319 内容边界：字符串 / 数组 / 空内容 / 缺失内容 / 显式 len 覆盖', () => {
  const b64 = (v) => Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v), 'utf8');
  const cls = (extra) => classify({ seq: 1, type: 'user/message', ...extra });
  assert.equal(cls({ data: { role: 'user', content: 'hello' } }).len, 5, '字符串内容按 UTF-8 字节');
  assert.equal(cls({ data: { role: 'user', content: [{ type: 'text', text: '你好' }] } }).len,
    b64([{ type: 'text', text: '你好' }]), '数组内容按 byteLen 现有语义（JSON 字节）');
  assert.equal(cls({ data: { role: 'user', content: '' } }).len, 0, '空字符串内容 = 0');
  assert.equal(cls({ data: { role: 'user' } }).len, 0, '缺失内容 = 0（不是 NaN）');
  assert.equal(cls({ data: { role: 'user', content: 'hello' }, len: 5000 }).len, 5000, '显式合法 len 优先（流式/预计算）');
  assert.equal(cls({ data: { role: 'user', content: 'hello' }, len: 0 }).len, 0, '显式 0 也是合法值');
  assert.equal(cls({ data: { role: 'user', content: 'hello' }, len: null }).len, 5, 'null 不算显式 len（不走 Number(null)=0）');
  assert.equal(cls({ data: { role: 'user', content: 'hello' }, len: '' }).len, 5, '空串不算显式 len');
  assert.equal(cls({ data: { role: 'user', content: 'hello' }, len: -1 }).len, 5, '负数不算合法 len');
  assert.equal(cls({ data: { role: 'user', content: 'hello' }, len: 'abc' }).len, 5, '非数值不算合法 len');

  // 旧夹具形状保留回退：data.message.content / message.content / content / columns.content。
  assert.equal(cls({ data: { message: { content: 'legacy' } } }).len, 6, '旧夹具 data.message.content 仍可读');
  assert.equal(classify({ seq: 2, type: 'assistant/message', message: { content: [{ type: 'text', text: '答' }] } }).parts[0].len, 3,
    'assistantParts 与 lenOf 共用内容提取 helper');
});
