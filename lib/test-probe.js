/**
 * test-probe —— 计数型断言的「正控」闸（#476 / E2）。
 *
 * 病根（#433 ④）：`assert(gitSpawnCountNow() <= 2)` 这样的零断言，探针没接上被测代码时
 * 计数器恒 0 ⇒ 断言恒真 ⇒ 绿得毫无意义。这里把「探针必须先动一次」写进入口形状：
 * 只有 `assertProbe(label, probe, { control, cases })` 一种用法，没有「只给期望值」的入口。
 *
 * 口径（与设计稿 §2.1 一致）：
 *   probe   = { reset(), read() }      // read() 必须返回非负数字（不接受布尔/字符串）
 *   control = async () => {...}        // 一定会产生 ≥1 次事件的动作（正控）
 *   cases   = [{ label, run, expect }] // 被测场景与期望次数（0 是其中一个值）
 *
 * 一个 test 文件内请串行使用（probe 是进程级单例；嵌套调用抛 PROBE_REENTRANT）。
 * 整个函数体在 try/finally 里：探针复位、CONCERTO_GIT_SPAWN_TRACE 复原、重入锁释放，
 * 保证任一 case 失败后下一次调用能自愈。
 */

/** 探针计数开关（与 lib/concerto-worktree.js 的 git spawn trace 共用同一个 env）。 */
const TRACE_ENV = 'CONCERTO_GIT_SPAWN_TRACE';

/** 是否正有一个 assertProbe 在跑（防嵌套）。 */
let inFlight = false;

/** 带错误码的 Error（调用方按 code 判，不做文案匹配）。 */
function probeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** 读探针并把「不是一个非负数字」当 BAD_PROBE（H7：只认计数，不认状态）。 */
function readProbe(probe, where) {
  const value = probe.read();
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw probeError(
      'BAD_PROBE',
      `assertProbe(${where})：probe.read() 必须返回非负数字，实际是 ${JSON.stringify(value)}（${typeof value}）—— 这是计数探针，不是状态断言`,
    );
  }
  return value;
}

/**
 * 跑一组带正控的计数断言。
 * @param {string} label 探针名（出现在报错与日志里）
 * @param {{reset:()=>void, read:()=>number}} probe
 * @param {{control:()=>any|Promise<any>, cases:Array<{label?:string, run:()=>any|Promise<any>, expect:number}>}} options
 * @returns {Promise<{control:number, cases:Array<{label:string, expect:number, actual:number}>}>}
 */
export async function assertProbe(label, probe, options = {}) {
  const name = String(label ?? '').trim() || '(unnamed probe)';
  if (inFlight) {
    throw probeError('PROBE_REENTRANT', `assertProbe(${name}) 重入：同一把探针不能嵌套用（先在外层跑完）—— 一个 test 文件内串行使用`);
  }
  if (!probe || typeof probe.reset !== 'function' || typeof probe.read !== 'function') {
    throw probeError('BAD_PROBE', `assertProbe(${name})：probe 必须是 { reset(), read() }`);
  }
  const { control, cases } = options ?? {};
  if (typeof control !== 'function') {
    throw probeError('BAD_PROBE', `assertProbe(${name})：缺 control（正控函数）—— 没有正控的零断言不许存在`);
  }
  if (!Array.isArray(cases) || cases.length === 0) {
    throw probeError('BAD_PROBE', `assertProbe(${name})：cases 至少一条`);
  }
  for (const c of cases) {
    if (!c || typeof c.run !== 'function') {
      throw probeError('BAD_PROBE', `assertProbe(${name})：每条 case 都需要 run()`);
    }
    if (typeof c.expect !== 'number' || !Number.isFinite(c.expect) || c.expect < 0) {
      throw probeError('BAD_PROBE', `assertProbe(${name})：case 的 expect 必须是非负数字`);
    }
  }

  const prevEnv = process.env[TRACE_ENV];
  inFlight = true;
  process.env[TRACE_ENV] = '1';
  try {
    probe.reset();
    await control();
    const controlRead = readProbe(probe, `${name} 正控`);
    if (controlRead === 0) {
      throw probeError(
        'INSTRUMENT_DEAD',
        `assertProbe(${name})：正控读数是 0 —— 探针没接上被测代码。先修正控，不要改期望值`,
      );
    }
    const results = [];
    for (const c of cases) {
      const caseLabel = String(c.label ?? '').trim() || '(unnamed case)';
      probe.reset();
      await c.run();
      const actual = readProbe(probe, `${name} · ${caseLabel}`);
      if (actual !== c.expect) {
        throw probeError(
          'PROBE_MISMATCH',
          `assertProbe(${name}) · ${caseLabel}：期望 ${c.expect}，实得 ${actual}（正控读数 ${controlRead}）`,
        );
      }
      results.push({ label: caseLabel, expect: c.expect, actual });
    }
    return { control: controlRead, cases: results };
  } finally {
    try { probe.reset(); } catch { /* 收尾重置失败不掩盖原错 */ }
    if (prevEnv === undefined) delete process.env[TRACE_ENV];
    else process.env[TRACE_ENV] = prevEnv;
    inFlight = false;
  }
}

// ---- 模块自检：`node lib/test-probe.js` ------------------------------------------------
if (process.argv[1] && /test-probe\.js$/.test(process.argv[1])) {
  let events = 0;
  const probe = { reset: () => { events = 0; }, read: () => events };

  const ok = await assertProbe('demo', probe, {
    control: () => { events += 2; },
    cases: [
      { label: '空操作不产生事件', run: () => {}, expect: 0 },
      { label: '一次动作', run: () => { events += 1; }, expect: 1 },
    ],
  });
  if (ok.control !== 2 || ok.cases.length !== 2 || ok.cases[0].actual !== 0) {
    throw new Error(`test-probe demo FAIL: ${JSON.stringify(ok)}`);
  }

  // 反证：死探针（read 恒 0）必须抛 INSTRUMENT_DEAD，且文案点明「先修正控」。
  const dead = { reset: () => {}, read: () => 0 };
  let deadCode = null;
  let deadMessage = '';
  try {
    await assertProbe('dead', dead, { control: () => {}, cases: [{ label: 'x', run: () => {}, expect: 0 }] });
  } catch (error) {
    deadCode = error.code;
    deadMessage = error.message;
  }
  if (deadCode !== 'INSTRUMENT_DEAD' || !deadMessage.includes('先修正控')) {
    throw new Error(`test-probe demo FAIL: 死探针没有抛 INSTRUMENT_DEAD：${deadCode} ${deadMessage}`);
  }

  // 失败后自愈：expect 错 → PROBE_MISMATCH，之后还能正常跑。
  let mismatchCode = null;
  try {
    await assertProbe('mismatch', probe, {
      control: () => { events += 1; },
      cases: [{ label: '故意写错', run: () => { events += 2; }, expect: 0 }],
    });
  } catch (error) {
    mismatchCode = error.code;
  }
  if (mismatchCode !== 'PROBE_MISMATCH') throw new Error(`test-probe demo FAIL: 应抛 PROBE_MISMATCH，实际 ${mismatchCode}`);
  const again = await assertProbe('after-failure', probe, {
    control: () => { events += 1; },
    cases: [{ label: '复位后仍可跑', run: () => {}, expect: 0 }],
  });
  if (again.control !== 1) throw new Error('test-probe demo FAIL: 失败后未自愈');
  if ('CONCERTO_GIT_SPAWN_TRACE' in process.env) throw new Error('test-probe demo FAIL: env 未复原');
  console.log(`test-probe: demo OK（control=${ok.control}，cases=${ok.cases.length}）`);
}
