// lib/concerto-receipt-notes.js — #132：把「本次生效的写域」与「被牵动的 status」写进回执。
// 背景（#118/#129/#130 复发链）：dispatch 用「本次 args」重归一化 issue，回执却不回显
// 最终生效的 write_scope —— 显式 scope 被 folders 派生值顶替这件事，只有到合并闸 FAIL 才暴露。
// set 写 write_scope/folders 会牵动 status（台账没有该行时会新建行，status 落成 READY），
// 调用方同样看不到。本模块只产文本，不改任何行为。

/** 把写域数组压成回执用的短语；空数组 = 无写域。 */
function scopeTextOf(list) {
  const eff = (Array.isArray(list) ? list : []).map((s) => String(s ?? '').trim()).filter(Boolean);
  return eff.length ? eff.join('、') : '空（合并审计跳过越界判据）';
}

/**
 * dispatch/submit 回执的写域说明行。
 * @param {object} p
 * @param {string} p.action            'dispatch' | 'submit'（提示语里引用）
 * @param {string[]} p.effective       本次归一化后生效的 write_scope
 * @param {boolean} p.argsHadWriteScope 本次 args 是否显式给了 write_scope（看键，不看归一化值）
 * @param {boolean} p.argsHadFolders   本次 args 是否给了 folders
 * @param {string[]} p.prevExplicit    台账既有行在本次 args 覆盖**之前**的显式 write_scope（没有则空）
 * @returns {string} 拼进回执的一行；永不返回空串（写域状态本身就该可见）。
 */
export function scopeReceiptNote({ action, effective, argsHadWriteScope, argsHadFolders, prevExplicit }) {
  const prev = (Array.isArray(prevExplicit) ? prevExplicit : []).filter(Boolean);
  const text = scopeTextOf(effective);
  const effectiveList = (Array.isArray(effective) ? effective : []).filter(Boolean);
  // 显式给了（含空数组）：照实陈述本次生效值。
  if (argsHadWriteScope) return `写域（本次生效）：${text}。`;
  // 没给 write_scope 但有台账显式写域：沿用就是沿用，被换掉就是顶替，都不能含糊。
  if (prev.length) {
    const same = prev.length === effectiveList.length && prev.every((p, i) => p === effectiveList[i]);
    if (same) return `写域（本次生效）：${text}（沿用台账显式写域）。`;
    return `注意：本次未显式给 write_scope，台账原显式写域（${prev.join('、')}）已被 ${text} 顶替（folders 派生或未给）；要与原值一致请在同一个 ${action} 调用里带上 write_scope。`;
  }
  // 台账也没有显式写域、本次也没给：生效值只可能来自 folders 派生 —— 复发链的堵点就在这里点名。
  if (effectiveList.length) {
    return `注意：未显式给 write_scope，已按 folders 派生为 ${text}；要与本次不同请在同一个 ${action} 调用里带上 write_scope。`;
  }
  return `写域（本次生效）：${text}。`;
}

/**
 * set 回执的 status 说明。
 * @param {object} p
 * @param {object|null} p.prev         本次写入之前的台账行（不存在则 null）
 * @param {object|null} p.saved        写入之后的台账行
 * @param {boolean} p.argsHadStatus    调用方是否显式写了 status（显式改不算「顺手重置」）
 * @returns {string} 无事发生返回空串；只在真相成立时产文字。
 */
export function statusReceiptNote({ prev, saved, argsHadStatus }) {
  const prevStatus = String(prev?.status ?? '').trim();
  const newStatus = String(saved?.status ?? '').trim();
  if (!prev) {
    // upsertIssue 对不存在的 id 是「新建行」：set 打错 id/指错仓库目录时会静默造出一行
    // status=READY 的幽灵单（#129 实测的「顺手重置成 READY」就是这条形状）。
    return `（注意：台账里原本没有这条，本次 set 新建了行，status=${newStatus || 'READY'}；若只想改字段，请先确认 id 与仓库目录没指错。）`;
  }
  if (!argsHadStatus && prevStatus && newStatus
      && prevStatus.toUpperCase() !== newStatus.toUpperCase()) {
    return `（status 从 ${prevStatus} 重置为 ${newStatus}：本次写入牵动了状态位）`;
  }
  return '';
}

// ---------------------------------------------------------------------------
// 自检：node lib/concerto-receipt-notes.js
// ---------------------------------------------------------------------------
if (process.argv[1] && process.argv[1].endsWith('concerto-receipt-notes.js')) {
  const assert = (cond, msg) => { if (!cond) throw new Error(`concerto-receipt-notes demo FAIL: ${msg}`); };
  const has = (s, sub) => s.includes(sub);
  // 显式 write_scope：照实陈述
  assert(has(scopeReceiptNote({ action: 'dispatch', effective: ['lib/index.js'], argsHadWriteScope: true, argsHadFolders: true, prevExplicit: [] }), '写域（本次生效）：lib/index.js。'));
  // 只给 folders：派生提示（首次）
  const derived = scopeReceiptNote({ action: 'dispatch', effective: ['lib/**'], argsHadWriteScope: false, argsHadFolders: true, prevExplicit: [] });
  assert(has(derived, '未显式给 write_scope'));
  assert(has(derived, '派生为 lib/**'));
  // 顶替措辞（台账原有显式写域且被换掉）
  const replaced = scopeReceiptNote({ action: 'dispatch', effective: ['lib/**'], argsHadWriteScope: false, argsHadFolders: true, prevExplicit: ['CHANGELOG.md'] });
  assert(has(replaced, '顶替'));
  // 沿用台账：不算顶替，照实说
  assert(has(scopeReceiptNote({ action: 'dispatch', effective: ['CHANGELOG.md'], argsHadWriteScope: false, argsHadFolders: true, prevExplicit: ['CHANGELOG.md'] }), '沿用台账显式写域'));
  // 空写域
  assert(has(scopeReceiptNote({ action: 'submit', effective: [], argsHadWriteScope: true, argsHadFolders: false, prevExplicit: [] }), '空（合并审计跳过越界判据）'));
  // set：幽灵行
  const ghost = statusReceiptNote({ prev: null, saved: { status: undefined }, argsHadStatus: false });
  assert(has(ghost, '新建了行'));
  assert(has(ghost, 'status=READY'));
  // set：真实重置
  assert(has(statusReceiptNote({ prev: { status: 'REVIEW' }, saved: { status: 'READY' }, argsHadStatus: false }), 'status 从 REVIEW 重置为 READY'));
  // set：显式改 status 不算「顺手重置」
  assert(statusReceiptNote({ prev: { status: 'REVIEW' }, saved: { status: 'DONE' }, argsHadStatus: true }) === '');
  // set：status 没变不写
  assert(statusReceiptNote({ prev: { status: 'REVIEW' }, saved: { status: 'REVIEW' }, argsHadStatus: false }) === '');
  console.log('concerto-receipt-notes: demo OK');
}
