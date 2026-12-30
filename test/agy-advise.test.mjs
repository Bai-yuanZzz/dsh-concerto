/**
 * #425 agy 只读方案顾问：窄测试。
 *
 * 边界：`--help` 走真进程（execFileSync 新进程），其余只测纯函数。
 * 不联网、不真调 agy —— 真调用要花额度，也不该进 CI。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  assertSafeArgv, buildArgv, buildPrompt, parseOutput, validateAdvice,
} from '../scripts/agy-advise.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPT = join(ROOT, 'scripts', 'agy-advise.mjs');
const SCHEMA = join(ROOT, 'schemas', 'agy-advisor.schema.json');

const SAMPLE = {
  verdict: 'REJECT',
  summary: '前提不成立。',
  premise_issues: ['仓库里没有 lib/foo.js'],
  objective: '给 x 加 y',
  plan_steps: ['第一步'],
  touched_paths: ['lib/x.js'],
  out_of_scope_paths: [{ path: 'lib/y.js', reason: '归另一个单' }],
  contracts: [],
  constraints: [],
  acceptance: [],
  risks: ['a', 'b'],
  alternatives: ['另一条路：更快但更难维护'],
  evidence: [{ path: 'package.json', quote: '"type": "module"' }],
  open_questions: [],
};

/** 进程内取 console.error 的落点；真进程那条（git 兜底 + 假 agy）见文件末尾的端到端用例。 */
function captureStderr(fn) {
  const chunks = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    return { value: fn(), stderr: chunks.join('') };
  } finally {
    process.stderr.write = original;
  }
}

test('--help 走真进程：退出码 0，列出六个固定参数与禁传清单', () => {
  // execFileSync 在非零退出时直接抛，所以这一行同时断言了退出码 0。
  const out = execFileSync(process.execPath, [SCRIPT, '--help'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const fixed of ['--mode plan', '--disable-slash-commands', '--output-format json', '--json-schema', '--print-timeout', '-p <prompt>']) {
    assert.ok(out.includes(fixed), `--help 缺固定参数：${fixed}`);
  }
  for (const banned of ['--continue', '--conversation', '--resume', '--prompt-interactive', '--dangerously-skip-permissions']) {
    assert.ok(out.includes(banned), `--help 缺禁传旗标：${banned}`);
  }
  // 死开关不留：只有一个合法取值的传输开关已删除，将来真有第二路传输再连同文档一起加回来。
  assert.ok(!out.includes('--transport'), '--help 不该再有只有一个取值的 --transport 开关');
});

/** 起一支假 agy 跑一次真进程（AGY_BIN 指向 .mjs 时脚本用当前 node 执行它），返回 spawnSync 结果。 */
function runWithFakeAgy(stdoutText) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-fake-'));
  const fake = join(dir, 'fake-agy.mjs');
  writeFileSync(fake, `process.stdout.write(${JSON.stringify(stdoutText)});\n`);
  const run = spawnSync(process.execPath, [SCRIPT, '--repo', ROOT, '--prompt', 'x'], {
    encoding: 'utf8',
    env: { ...process.env, AGY_BIN: fake },
  });
  rmSync(dir, { recursive: true, force: true });
  return run;
}

test('assertSafeArgv 对每个禁传旗标各抛一次，对合法组合不抛', () => {
  for (const bad of [['-c'], ['--continue'], ['-r'], ['--conversation'], ['--resume'], ['-i'], ['--prompt-interactive'], ['--dangerously-skip-permissions'], ['--mode', 'plan', '--resume=abc']]) {
    assert.throws(() => assertSafeArgv(bad), /禁传旗标/, `应拒绝：${bad.join(' ')}`);
  }
  assert.doesNotThrow(() => assertSafeArgv(buildArgv({ prompt: '看看这个方案' })));
});

test('buildArgv 给齐六个固定参数，且时限是 Go duration 写法', () => {
  const argv = buildArgv({ prompt: 'p', timeoutSec: 600, model: 'm', effort: 'high' });
  assert.equal(argv[0], '-p');
  assert.equal(argv[1], 'p');
  assert.ok(argv.includes('--disable-slash-commands'), '缺 --disable-slash-commands');
  for (const pair of ['--mode plan', '--output-format json', '--print-timeout 600s']) {
    const [flag, value] = pair.split(' ');
    const at = argv.indexOf(flag);
    assert.ok(at >= 0, `缺 ${flag}`);
    assert.equal(argv[at + 1], value);
  }
  assert.equal(argv[argv.indexOf('--model') + 1], 'm');
  assert.equal(argv[argv.indexOf('--effort') + 1], 'high');
  // 裸数字会被 agy 当非法 duration 拒掉（实测 time: missing unit），这里钉死单位。
  assert.ok(!argv.includes('600'), '不得传裸秒数');
});

test('buildPrompt 把请求元数据渲染成头部一行，缺省写 -', () => {
  const head = buildPrompt({ issue: '425', tags: 'agy,advisor', body: 'x' }).split('\n')[0];
  assert.equal(head, '[请求元数据] issueId=425 tags=agy,advisor');
  assert.equal(buildPrompt({ body: 'x' }).split('\n')[0], '[请求元数据] issueId=- tags=-');
  assert.ok(buildPrompt({ scenario: 'review', body: 'BODY' }).includes('BODY'));
});

test('parseOutput 解一层 {result|response} 外壳', () => {
  assert.deepEqual(parseOutput(JSON.stringify(SAMPLE)), SAMPLE);
  assert.deepEqual(parseOutput(JSON.stringify({ result: JSON.stringify(SAMPLE) })), SAMPLE);
  assert.deepEqual(parseOutput(JSON.stringify({ response: JSON.stringify(SAMPLE) })), SAMPLE);
  // 外壳把结论放在对象而不是字符串里（审校实测形状）：序列化后再解一层，别把外壳本体当答案。
  assert.deepEqual(parseOutput(JSON.stringify({ status: 'SUCCESS', response: SAMPLE })), SAMPLE);
  assert.throws(() => parseOutput('   '), /没有输出/);
  assert.throws(() => parseOutput('not json'), /Unexpected|JSON/);
});

test('parseOutput 认外壳的两个失败信号：status 非 SUCCESS、空 response 带 denied_actions', () => {
  // 实测外壳：无头模式下工具被拒时 agy 仍退出 0，response 是空串，denied_actions 记着被拒的工具。
  assert.throws(
    () => parseOutput(JSON.stringify({ status: 'ERROR', response: '' })),
    /status=ERROR/,
  );
  assert.throws(
    () => parseOutput(JSON.stringify({ status: 'SUCCESS', response: '', denied_actions: [{ action: 'command', display_name: 'Bash' }] })),
    /拒绝了 command 工具/,
  );
  assert.throws(() => parseOutput(JSON.stringify({ status: 'SUCCESS', response: '' })), /空串/);
});

test('提示词自己带「只用文件工具取证」约束，不依赖仓库规则文件被加载', () => {
  // 实测：headless 下 --print 不保证加载 .agents/rules，靠规则文件拦不住顾问去调命令行。
  assert.match(buildPrompt({ body: 'x' }), /不要调命令行/);
});

test('schema 是 JSON 且 required 十四项含关键字段', () => {
  const schema = JSON.parse(readFileSync(SCHEMA, 'utf8'));
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.required.length, 14);
  for (const key of ['verdict', 'plan_steps', 'touched_paths', 'risks']) {
    assert.ok(schema.required.includes(key), `required 缺 ${key}`);
  }
  assert.deepEqual(schema.properties.verdict.enum, ['APPROVE', 'REVISE_PREMISE', 'REJECT']);
  assert.equal(schema.properties.alternatives.minItems, 1);
  assert.equal(schema.properties.risks.minItems, 2);
  assert.equal(schema.properties.out_of_scope_paths.items.type, 'object');
  assert.equal(schema.properties.evidence.items.type, 'object');
});

test('validateAdvice：合法输出零问题，缺字段/越枚举/空前提各报一条，假证据只警告', () => {
  const schema = JSON.parse(readFileSync(SCHEMA, 'utf8'));
  assert.deepEqual(validateAdvice(SAMPLE, { schema }), []);

  const missing = { ...SAMPLE };
  delete missing.risks;
  assert.match(validateAdvice(missing, { schema }).join(), /缺必需字段：risks/);
  assert.match(validateAdvice({ ...SAMPLE, verdict: 'MAYBE' }, { schema }).join(), /verdict 不在/);
  assert.match(validateAdvice({ ...SAMPLE, alternatives: [] }, { schema }).join(), /alternatives 少于 1/);
  assert.match(validateAdvice({ ...SAMPLE, risks: ['只有一条'] }, { schema }).join(), /risks 少于 2/);
  assert.match(validateAdvice({ ...SAMPLE, premise_issues: [] }, { schema }).join(), /REJECT 却没给 premise_issues/);
  assert.match(validateAdvice({ ...SAMPLE, extra: 1 }, { schema }).join(), /多余字段：extra/);

  // evidence 的 path 不存在**不再阻断**：「某文件/接口根本不存在」正是 REVISE_PREMISE 最该引用的证据，
  // 判成无效等于逼用户把话塞进 summary。只往 stderr 记一行（repo = 本测试所在的仓库根）。
  const bad = { ...SAMPLE, evidence: [{ path: 'lib/definitely-not-here.js', quote: 'x' }] };
  const warned = captureStderr(() => validateAdvice(bad, { schema, repo: ROOT }));
  assert.deepEqual(warned.value, [], '路径不存在不得变成校验失败');
  assert.match(warned.stderr, /evidence 路径不存在，仅记录不阻断：lib\/definitely-not-here\.js/);

  const good = { ...SAMPLE, evidence: [{ path: 'package.json', quote: 'x' }] };
  const quiet = captureStderr(() => validateAdvice(good, { schema, repo: ROOT }));
  assert.deepEqual(quiet.value, []);
  assert.equal(quiet.stderr, '', '存在的路径不该报警');
});

test('--scenario / --effort 非法值：退出 2 并列出允许值（真进程）', () => {
  const scope = spawnSync(process.execPath, [SCRIPT, '--repo', ROOT, '--prompt', 'x', '--scenario', 'bogus'], { encoding: 'utf8' });
  assert.equal(scope.status, 2);
  assert.match(scope.stderr, /--scenario 只接受 new\|review，收到：bogus/);

  const effort = spawnSync(process.execPath, [SCRIPT, '--repo', ROOT, '--prompt', 'x', '--effort', 'ultra'], { encoding: 'utf8' });
  assert.equal(effort.status, 2);
  assert.match(effort.stderr, /--effort 只接受 none\|low\|medium\|high\|xhigh\|max，收到：ultra/);
});

test('禁传旗标从参数位漏进来：退出 2 且不吐栈帧（真进程）', () => {
  // `--model --resume`：`--model` 把 `--resume` 当自己的值吃掉，禁传断言到 buildArgv 末尾才看见。
  // 以前这次调用落在 try/catch 之外 → 未捕获异常 + exit 1，与退出码表「1 = agy 自身失败、2 = 用法错」相反。
  const run = spawnSync(process.execPath, [SCRIPT, '--repo', ROOT, '--prompt', 'x', '--model', '--resume'], { encoding: 'utf8' });
  assert.equal(run.status, 2, `应是用法错退出 2，实际 ${run.status}：${run.stderr}`);
  assert.match(run.stderr, /禁传旗标：--resume/);
  assert.doesNotMatch(run.stderr, /^\s+at .*\.mjs:/m, 'stderr 不该出现栈帧');
});

test('evidence 路径不存在：整条链路仍退出 0，stderr 留一行警告（真进程 + 真 git 兜底）', () => {
  // 假 agy：忽略 argv，只把一份「证据指向不存在路径」的顾问输出吐到 stdout。
  const advice = { ...SAMPLE, evidence: [{ path: 'lib/definitely-not-here.js', quote: 'x' }] };
  const run = runWithFakeAgy(JSON.stringify(advice));

  assert.equal(run.status, 0, `应放行，实际退出 ${run.status}：${run.stderr}`);
  assert.match(run.stderr, /evidence 路径不存在，仅记录不阻断：lib\/definitely-not-here\.js/);
  assert.equal(JSON.parse(run.stdout).verdict, 'REJECT');
});

test('外壳把答案放在对象里（{status,response:{…}}）：整条链路退出 0 并拿到校验过的答案', () => {
  // 旧行为：parseOutput 把这个外壳本体当答案交下去，validateAdvice 报 14 条缺字段 + 3 条多余字段，
  // 运维看不出真因是「外壳该再解一层」。这里钉住的是 exit 0 + 输出等于那份答案，不是「不报那些条数」。
  const run = runWithFakeAgy(JSON.stringify({ status: 'SUCCESS', response: SAMPLE }));
  assert.equal(run.status, 0, `应放行，实际退出 ${run.status}：${run.stderr}`);
  assert.deepEqual(JSON.parse(run.stdout), SAMPLE);
});
