// lib/concerto-watermark.js — B1 会话水位：纯读（一次 stat）、永不抛、永不 ok:false。
// 读数：`<root>/<workspace>/<sid|session-sid>/<session.v4.jsonl[.zstd]>` 的文件字节数；
// token 数只是按 tokensPerMB 的估值，阈值判定只用字节（见 docs/design/b1-watermark.md）。
import { statSync } from 'node:fs';
import { dshSessionsRoot, findDshSessionLogs } from './session-classify.js';

export const DEFAULT_WARN_BYTES = 48 * 1024 * 1024; // 失忆实测点 144.6MB 的 1/3
export const DEFAULT_TOKENS_PER_MB = 11.1e6; // 2026-12 主管会话实测（换模型/宿主/压缩比要重标）

const okNum = (x) => Number.isFinite(Number(x)) && Number(x) > 0;

/**
 * 解析 watermark 配置：缺省 + 非法值回落 + 不抛（同 resolveHeartbeatMs）。
 * `bytesSource` 与 `tokensSource` 分开：只配了 warnBytes 不算标定了 token 比。
 */
export function resolveWatermarkConfig(value) {
  const v = value && typeof value === 'object' ? value : {};
  return {
    warnBytes: okNum(v.warnBytes) ? Number(v.warnBytes) : DEFAULT_WARN_BYTES,
    tokensPerMB: okNum(v.tokensPerMB) ? Number(v.tokensPerMB) : DEFAULT_TOKENS_PER_MB,
    bytesSource: okNum(v.warnBytes) ? 'config' : 'default',
    tokensSource: okNum(v.tokensPerMB) ? 'config' : 'default',
  };
}

/**
 * 读当前会话水位；内部 try 一律降成 unproven，永不抛。
 * 候选 0 → LOG_NOT_FOUND（带 searchedRoot）；候选 >1 → ambiguous（不猜、不报数）。
 * 不 decode（zstd 半帧不影响水位：压缩文件长度本身就是合法读数）。
 * @param {{sid?:string, sessionRoot?:string, warnBytes?:number, tokensPerMB?:number, tokensSource?:string, bytesSource?:string, now?:Date}} [opts]
 */
function readWatermark(opts = {}) {
  const {
    sid, sessionRoot, warnBytes, tokensPerMB, bytesSource, tokensSource, now = new Date(),
  } = opts ?? {};
  let root;
  try {
    root = dshSessionsRoot({ sessionRoot });
    const id = String(sid ?? '').trim();
    if (!id) return { state: 'unproven', reason: 'NO_SID', searchedRoot: root };
    const candidates = findDshSessionLogs(id, { sessionRoot: root });
    if (!candidates.length) return { state: 'unproven', reason: 'LOG_NOT_FOUND', searchedRoot: root };
    if (candidates.length > 1) return { state: 'ambiguous', candidates }; // ponytail: 不解码首帧比 cwd，真要精确再说
    const logPath = candidates[0];
    const bytes = statSync(logPath).size; // ← 唯一 IO
    const wb = okNum(warnBytes) ? Number(warnBytes) : DEFAULT_WARN_BYTES;
    const tpm = okNum(tokensPerMB) ? Number(tokensPerMB) : DEFAULT_TOKENS_PER_MB;
    const tokSrc = tokensSource === 'config' || tokensSource === 'default'
      ? tokensSource : (okNum(tokensPerMB) ? 'config' : 'default');
    const byteSrc = bytesSource === 'config' || bytesSource === 'default'
      ? bytesSource : (okNum(warnBytes) ? 'config' : 'default');
    return {
      state: 'measured',
      logPath,
      bytes,
      estTokens: Math.round((bytes / 1048576) * tpm),
      level: bytes >= wb ? 'warn' : 'ok',
      warnBytes: wb,
      tokensPerMB: tpm,
      bytesSource: byteSrc,
      tokensSource: tokSrc,
      at: now instanceof Date ? now.toISOString() : String(now ?? ''),
    };
  } catch (e) {
    return { state: 'unproven', reason: 'READ_ERROR', detail: String(e?.message ?? e), searchedRoot: root ?? '' };
  }
}

// 导出名对外是 readSessionWatermark；内部名只给本文件用（C10：lib/ 里该调用点只有 tools-introspect 一处）。
export { readWatermark as readSessionWatermark };

const mbLabel = (bytes) => (bytes / 1048576).toFixed(1);
const yiLabel = (tokens) => (tokens / 1e8).toFixed(1);
const ratioLabel = (tpm) => `${(tpm / 1e6).toFixed(1)}M`;
const clockLabel = (now) => {
  const d = now instanceof Date ? now : new Date(now);
  const t = Number.isNaN(d.getTime()) ? '' : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return t;
};

/**
 * 回执水位行（三段固定拼接；未读数返回 ''，不占行）。
 * level:'ok' 只保留前两段；tokensSource:'config' 去掉「未标定」。
 */
export function watermarkLine(wm, now = new Date()) {
  if (!wm || wm.state !== 'measured') return '';
  const head = `水位：${mbLabel(wm.bytes)}MB ≈ ${yiLabel(wm.estTokens)} 亿 tokens`;
  const calibrated = wm.tokensSource === 'config';
  const basis = `（${clockLabel(now)} 读数，按 tokensPerMB=${ratioLabel(wm.tokensPerMB)} tokens/MB 估；`
    + `tokensSource=${calibrated ? 'config' : 'default'}${calibrated ? '' : '，未标定'}）`;
  const advice = wm.level === 'warn' ? ' · 建议先写锚点，再考虑换代' : '';
  return `${head}${basis}${advice}`;
}

/** state.md 锚点行（带 ISO 时间戳；未读数返回 ''，不占行）。 */
export function watermarkAnchorLine(wm, now = new Date()) {
  if (!wm || wm.state !== 'measured') return '';
  const calibrated = wm.tokensSource === 'config';
  const iso = (now instanceof Date ? now : new Date(now)).toISOString();
  return `- 水位：${mbLabel(wm.bytes)}MB ≈ ${yiLabel(wm.estTokens)} 亿 tokens`
    + `（${ratioLabel(wm.tokensPerMB)} tokens/MB${calibrated ? '' : '；未标定'}）· @${iso}`;
}

// ---------------------------------------------------------------------------
// 自检：node lib/concerto-watermark.js（单命中 zstd、多 space 同 sid、截断文件、空根）
// ---------------------------------------------------------------------------
async function demo() {
  const assert = (cond, msg) => { if (!cond) throw new Error(`demo failed: ${msg}`); };
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'concerto-watermark-'));
  const now = new Date('2026-12-30T14:32:00Z');
  try {
    const writeLog = (space, dir, name, bytes) => {
      mkdirSync(join(root, space, dir), { recursive: true });
      const p = join(root, space, dir, name);
      writeFileSync(p, bytes);
      return p;
    };
    // 1) 单命中 zstd
    const one = writeLog('ws-a', 'session-S1', 'session.v4.jsonl.zstd', Buffer.alloc(1024 * 1024));
    const m = readWatermark({ sid: 'S1', sessionRoot: root, now });
    assert(m.state === 'measured' && m.logPath === one && m.bytes === 1024 * 1024, 'measured single hit');
    assert(m.level === 'ok' && !watermarkLine(m, now).includes('建议先写锚点'), 'ok 不给建议');
    assert(watermarkAnchorLine(m, now).includes('@2026-12-30T14:32'), 'anchor ISO time');
    assert(watermarkLine({ ...m, level: 'warn' }, now).includes('建议先写锚点，再考虑换代'), 'warn 给建议');
    assert(!/必须|立即|马上/.test(watermarkLine({ ...m, level: 'warn' }, now)), '不暗含强制');
    // 2) 空根
    const empty = readWatermark({ sid: 'nobody', sessionRoot: root, now });
    assert(empty.state === 'unproven' && empty.reason === 'LOG_NOT_FOUND'
      && resolve(empty.searchedRoot) === resolve(root), 'LOG_NOT_FOUND');
    assert(readWatermark({ sessionRoot: root }).reason === 'NO_SID', 'NO_SID');
    // 3) 多 space 同 sid → ambiguous
    writeLog('ws-b', 'session-S1', 'session.v4.jsonl.zstd', Buffer.alloc(2048));
    const amb = readWatermark({ sid: 'S1', sessionRoot: root, now });
    assert(amb.state === 'ambiguous' && amb.candidates.length === 2 && amb.estTokens === undefined, 'ambiguous');
    assert(watermarkLine(amb, now) === '', 'ambiguous 无水位行');
    // 4) 截断（半帧）仍 measured
    writeLog('ws-c', 'S2', 'session.v4.jsonl.zstd', Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]));
    const trunc = readWatermark({ sid: 'S2', sessionRoot: root, now });
    assert(trunc.state === 'measured' && trunc.bytes === 5, 'truncated still measured');
    console.log('concerto-watermark demo ok');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1]?.endsWith('concerto-watermark.js')) await demo();
