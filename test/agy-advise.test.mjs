/**
 * #425 agy 只读方案顾问：窄测试。
 *
 * 边界：`--help` 走真进程（execFileSync 新进程），其余只测纯函数。
 * 不联网、不真调 agy —— 真调用要花额度，也不该进 CI。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
  assert.ok(out.includes('--transport'), '--help 缺 --transport');
});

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

test('validateAdvice：合法输出零问题，缺字段/越枚举/空前提/假证据各报一条', () => {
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

  // evidence 的 path 必须真实存在：用本文件所在的仓库根作 repo。
  const bad = { ...SAMPLE, evidence: [{ path: 'lib/definitely-not-here.js', quote: 'x' }] };
  assert.match(validateAdvice(bad, { schema, repo: ROOT }).join(), /不存在的路径/);
  const good = { ...SAMPLE, evidence: [{ path: 'package.json', quote: 'x' }] };
  assert.deepEqual(validateAdvice(good, { schema, repo: ROOT }), []);
});
