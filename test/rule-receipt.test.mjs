/**
 * #181 规则层回执必须能核对落点：root / file / total / 注入字符，role 过滤要说清「看到 N / 文件 M」。
 * 视图跟人走（root = 调用方会话工作区），回执不报落点，两个工作区就会对「规则层现状」各说各话。
 */
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import assert from 'node:assert/strict';
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createRuntime } from '../lib/runtime.js';
import { createTools } from '../lib/tools.js';
import { addRule, loadRules, rulesPath, rulesSectionText, rulesReceipt, SECTION_MAX_CHARS } from '../lib/concerto-rules.js';

const mkws = () => mkdtempSync(join(tmpdir(), 'cs-rule-receipt-'));

/** createTools + createRuntime 的最小环境；ensureConcerto 走空实现（本单不测骨架创建）。 */
function makeConcertoTool(createToolsImpl, dir) {
  const ctx = { get: () => null };
  const runtime = createRuntime({ ctx, config: {} });
  return createToolsImpl({
    ctx,
    config: {},
    cancelIssue: runtime.cancelIssue,
    workDir: () => dir,
    ensureConcerto: async () => {},
  }).concertoTool;
}

const runRule = (concerto, args) => concerto.execute(args, { agent: null });

/** 第 1 条用例的断言本体；反证用例直接复用它，证明删掉 file 字段时这条会红。 */
function assertNamesTargetFile(report, dir) {
  assert.ok(report.includes(rulesPath(dir)), `回执必须点名目标文件 ${rulesPath(dir)}：${report}`);
}

test('rule add 回执带 root/file/total/注入字符，total 与文件里实际条数一致', async () => {
  const dir = mkws();
  try {
    const concerto = makeConcertoTool(createTools, dir);
    const res = await runRule(concerto, { action: 'rule', ruleOp: 'add', text: '回执必须能核对落点', scope: 'all', answers: { blocks: '测试', without: '测试', machine: '测试' } });
    const report = res.report;
    assertNamesTargetFile(report, dir);
    assert.ok(report.includes(`root=${resolve(dir)}`), `回执必须报解析后的 root：${report}`);
    const onDisk = loadRules(dir).rules.length;
    assert.equal(onDisk, 1, '规则确实写进本工作区');
    assert.ok(report.includes(`现共 ${onDisk} 条`), `total 必须与文件实际条数一致：${report}`);
    assert.ok(report.includes(`注入 ${rulesSectionText(dir).length}/${SECTION_MAX_CHARS}`), `注入字符必须是实时值：${report}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rule list 带 role：同时说清「按角色过滤后 N 条 / 文件共 M 条」', async () => {
  const dir = mkws();
  try {
    await addRule(dir, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '只有实现者看得到', scope: 'implementer' });
    await addRule(dir, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '全员规则', scope: 'all' });
    const concerto = makeConcertoTool(createTools, dir);
    const res = await runRule(concerto, { action: 'rule', ruleOp: 'list', role: 'reviewer' });
    assert.match(res.report, /按角色过滤后 1 条 \/ 文件共 2 条（role=reviewer）/, `过滤差异必须写清：${res.report}`);
    // 首行就是落点，条目在其后
    assert.ok(res.report.split('\n')[0].startsWith(`root=${resolve(dir)}（${rulesPath(dir)}`), `首行应给出落点：${res.report}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('改名前的旧 writer 戳：rule list 正常列规则且不追加旁路假告警', async () => {
  const dir = mkws();
  try {
    mkdirSync(dirname(rulesPath(dir)), { recursive: true });
    writeFileSync(rulesPath(dir), JSON.stringify({
      version: 1,
      rules: [{ id: 'r-old', text: '旧工作区规则', scope: { kind: 'all' }, tags: [], source: 'chat' }],
      _writer: 'stu' + 'dio-rules',
      _writtenAt: '2026-12-01T00:00:00.000Z',
    }, null, 2), 'utf8');
    const concerto = makeConcertoTool(createTools, dir);
    const res = await runRule(concerto, { action: 'rule', ruleOp: 'list' });
    assert.ok(res.report.includes('旧工作区规则'), `旧数据规则应照常列出：${res.report}`);
    assert.ok(!res.report.includes('writeRulesDoc') && !res.report.includes('⚠️'),
      `旧戳不得触发旁路告警：${res.report}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('role 视角：注入字符与该角色实际注入块同源，不是文件全量块', async () => {
  const dir = mkws();
  try {
    await addRule(dir, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '只有实现者看得到', scope: 'implementer' });
    const concerto = makeConcertoTool(createTools, dir);
    const full = rulesSectionText(dir).length;
    assert.ok(full > 0, '前置：文件全量块非空');
    const res = await runRule(concerto, { action: 'rule', ruleOp: 'list', role: 'reviewer' });
    // reviewer 一条都看不到 → 该角色视角的注入块是空的；回执若印 full，就是在报一个谁都不用的数
    assert.equal(rulesSectionText(dir, { role: 'reviewer' }), '', '前置：reviewer 视角注入块为空');
    assert.ok(res.report.includes('注入 0/'), `注入字符必须是 role 视角的真值：${res.report}`);
    assert.ok(res.report.includes('（role=reviewer 视角）'), `必须标明这是哪个视角：${res.report}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('角色滤空：不再补一句「尚无工作区规则」自打嘴', async () => {
  const dir = mkws();
  try {
    await addRule(dir, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '只有实现者看得到', scope: 'implementer' });
    const concerto = makeConcertoTool(createTools, dir);
    const res = await runRule(concerto, { action: 'rule', ruleOp: 'list', role: 'security' });
    assert.match(res.report, /按角色过滤后 0 条 \/ 文件共 1 条（role=security）/, `滤空要说清文件里其实有：${res.report}`);
    assert.ok(!res.report.includes('尚无工作区规则'), `文件里有规则时不能说「尚无」：${res.report}`);
    // 文件真的空时这句话还得留着
    const empty = mkws();
    try {
      const concerto2 = makeConcertoTool(createTools, empty);
      const res2 = await runRule(concerto2, { action: 'rule', ruleOp: 'list' });
      assert.ok(res2.report.includes('尚无工作区规则'), `真空表仍要说「尚无」：${res2.report}`);
    } finally { rmSync(empty, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('坏数据：scope.kind=roles 却没有 roles（tags 也不是数组）时三个命令都还活着，remove 仍能修剪', async () => {
  const dir = mkws();
  try {
    // 手改/外部写入留下的坏 scope —— #181 之前 rulesSectionText 在这里 join 崩掉，
    // 连带 add/remove 一起抛，`code_op rule remove` 这个唯一修剪出口就没了。
    mkdirSync(dirname(rulesPath(dir)), { recursive: true });
    writeFileSync(rulesPath(dir), JSON.stringify({
      version: 1,
      rules: [{ id: 'r-bad', text: '坏范围的老规则', scope: { kind: 'roles' }, tags: 'oops', createdAt: '2026-01-01T00:00:00.000Z' }],
      updatedAt: '2026-01-01T00:00:00.000Z',
    }));
    const concerto = makeConcertoTool(createTools, dir);
    const listed = await runRule(concerto, { action: 'rule', ruleOp: 'list' });
    assertNamesTargetFile(listed.report, dir);
    assert.ok(listed.report.includes('现共 1 条'), `坏数据下 total 仍要报：${listed.report}`);
    const added = await runRule(concerto, { action: 'rule', ruleOp: 'add', text: '坏数据之后仍能加', scope: 'all', answers: { blocks: '测试', without: '测试', machine: '测试' } });
    assertNamesTargetFile(added.report, dir);
    const removed = await runRule(concerto, { action: 'rule', ruleOp: 'remove', text: '坏范围的老规则' });
    assertNamesTargetFile(removed.report, dir);
    assert.ok(removed.report.includes('已删 1 条规则'), `修剪出口必须还能用：${removed.report}`);
    assert.equal(loadRules(dir).rules.length, 1, '删掉的是坏规则，只剩新加的那条');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('反证：回执里没有 file 字段时，第 1 条的「点名目标文件」断言必红（闸不是空转）', async () => {
  const tmp = mkws();
  const dir = mkws();
  const repoModules = (() => {
    let cur = dirname(fileURLToPath(import.meta.url));
    for (;;) {
      const candidate = join(cur, 'node_modules');
      if (existsSync(candidate)) return candidate;
      const parent = dirname(cur);
      if (parent === cur) throw new Error('找不到仓库 node_modules');
      cur = parent;
    }
  })();
  const modulesLink = join(tmp, 'node_modules');
  try {
    // 整份 lib 拷到临时目录再打补丁：工具层真实回执由这份副本产生，不在测试里手拼字符串。
    const libSrc = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib');
    cpSync(libSrc, join(tmp, 'lib'), { recursive: true });
    // 临时目录没有 node_modules；链到仓库的，否则 lib 里 import 'yaml' 等依赖解析失败。
    symlinkSync(repoModules, modulesLink, process.platform === 'win32' ? 'junction' : 'dir');
    const patchedFile = join(tmp, 'lib', 'concerto-rules.js');
    const before = readFileSync(patchedFile, 'utf8');
    const after = before.replace(/^[ \t]*file,\r?\n/m, '');
    assert.equal(before.match(/^[ \t]*file,\r?\n/gm)?.length, 1, '补丁目标必须唯一（rulesReceipt 返回体里的 file 字段）');
    assert.notEqual(after, before, '补丁必须真的删掉 file 字段，否则反证是空转');
    writeFileSync(patchedFile, after);

    const patchedTools = await import(pathToFileURL(join(tmp, 'lib', 'tools.js')).href);
    const concerto = makeConcertoTool(patchedTools.createTools, dir);
    const res = await runRule(concerto, { action: 'rule', ruleOp: 'add', text: '没有 file 字段的回执', scope: 'all', answers: { blocks: '测试', without: '测试', machine: '测试' } });
    assert.throws(() => assertNamesTargetFile(res.report, dir), /必须点名目标文件/, `缺 file 字段时断言必须红：${res.report}`);
  } finally {
    try {
      if (lstatSync(modulesLink).isSymbolicLink()) {
        if (process.platform === 'win32') rmdirSync(modulesLink);
        else unlinkSync(modulesLink);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    rmSync(tmp, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#324 回执分开报「可注入条数」与「已落判据条数」，@gate 文本写入被拒', async () => {
  const dir = mkws();
  try {
    await addRule(dir, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '普通纪律' });
    const refused = await addRule(dir, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '判据纪律 @gate:doc-line-ref-basis' });
    assert.equal(refused.error, 'RULE_GATE_REFUSED');
    // 存量 gate 数据仍按「已落判据」统计，不混进可注入条数。
    const doc = loadRules(dir);
    mkdirSync(dirname(rulesPath(dir)), { recursive: true });
    doc.rules.push({ id: 'r-legacy-gate', text: '旧判据纪律', scope: { kind: 'gate' }, tags: [], createdAt: '2026-01-01T00:00:00.000Z' });
    writeFileSync(rulesPath(dir), JSON.stringify(doc, null, 2));
    const res = await runRule(makeConcertoTool(createTools, dir), { action: 'rule', ruleOp: 'list' });
    assert.match(res.report, /现共 1 条，另有 1 条已落判据（不进注入）/);
    assert.match(res.report, /旧判据纪律（已落判据）/, 'ruleScopeLabel 不该把 gate 说成全 Agent');
    assert.equal(rulesReceipt(dir).total, 2, 'total 仍是文件真实条数');
    assert.equal(rulesReceipt(dir).injectable, 1);
    assert.equal(rulesReceipt(dir).gate, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#284 opts.tags 空值语义进回执：null/[] 是「只留无标签规则」，不给才是不收窄', async () => {
  const dir = mkws();
  try {
    assert.equal(rulesReceipt(dir).tagFilter, 'off');
    assert.equal(rulesReceipt(dir, { tags: ['docs'] }).tagFilter, 'intersection');
    // 反证：改回「空 tags 与不给 tags 混为一谈」的旧写法，这两条会报 off。
    assert.equal(rulesReceipt(dir, { tags: [] }).tagFilter, 'core-only');
    assert.equal(rulesReceipt(dir, { tags: null }).tagFilter, 'core-only');
    await addRule(dir, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '核心纪律', tags: [] });
    await addRule(dir, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '文档纪律', tags: ['docs'] });
    assert.ok(!rulesSectionText(dir, { tags: [] }).includes('文档纪律'), '空标签确实会挡掉有标签规则');
    assert.ok(rulesSectionText(dir).includes('文档纪律'), '不给 tags 才不收窄');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#284 预算告警的「共 N 条」排除已落判据规则', async () => {
  const dir = mkws();
  try {
    const manual = Array.from({ length: 20 }, (_, i) => ({
      id: `r-manual-${i}`, text: `手工 ${i} ${'填'.repeat(100)}`,
      scope: { kind: 'all' }, tags: [], kind: 'manual', owner: 'tech-lead',
      answers: { blocks: '测试', without: '测试', machine: '测试' },
      createdAt: new Date(2026, 0, i + 1).toISOString(), source: 'chat',
    }));
    const gates = Array.from({ length: 3 }, (_, i) => ({
      id: `r-gate-${i}`, text: `判据 ${i}`, scope: { kind: 'gate' }, tags: [],
      createdAt: new Date(2026, 0, i + 1).toISOString(), source: 'chat',
    }));
    mkdirSync(dirname(rulesPath(dir)), { recursive: true });
    writeFileSync(rulesPath(dir), JSON.stringify({ version: 1, rules: [...manual, ...gates], updatedAt: '' }));
    const sec = rulesSectionText(dir);
    // 反证：改回「用 doc.rules.length」的旧写法，告警会说 23 条。
    assert.match(sec, /工作区规则共 20 条，已超出每会话预算/, sec);
    assert.match(sec, /已落判据 3 条不计入上述条数/, sec);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
