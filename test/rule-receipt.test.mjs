/**
 * #181 规则层回执必须能核对落点：root / file / total / 注入字符，role 过滤要说清「看到 N / 文件 M」。
 * 视图跟人走（root = 调用方会话工作区），回执不报落点，两个工作区就会对「规则层现状」各说各话。
 */
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createRuntime } from '../lib/runtime.js';
import { createTools } from '../lib/tools.js';
import { addRule, loadRules, rulesPath, rulesSectionText, SECTION_MAX_CHARS } from '../lib/studio-rules.js';

const mkws = () => mkdtempSync(join(tmpdir(), 'cs-rule-receipt-'));

/** createTools + createRuntime 的最小环境；ensureStudio 走空实现（本单不测骨架创建）。 */
function makeStudioTool(createToolsImpl, dir) {
  const ctx = { get: () => null };
  const runtime = createRuntime({ ctx, config: {} });
  return createToolsImpl({
    ctx,
    config: {},
    cancelIssue: runtime.cancelIssue,
    workDir: () => dir,
    ensureStudio: async () => {},
  }).studioTool;
}

const runRule = (studio, args) => studio.execute(args, { agent: null });

/** 第 1 条用例的断言本体；反证用例直接复用它，证明删掉 file 字段时这条会红。 */
function assertNamesTargetFile(report, dir) {
  assert.ok(report.includes(rulesPath(dir)), `回执必须点名目标文件 ${rulesPath(dir)}：${report}`);
}

test('rule add 回执带 root/file/total/注入字符，total 与文件里实际条数一致', async () => {
  const dir = mkws();
  try {
    const studio = makeStudioTool(createTools, dir);
    const res = await runRule(studio, { action: 'rule', ruleOp: 'add', text: '回执必须能核对落点', scope: 'all' });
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
    addRule(dir, { text: '只有实现者看得到', scope: 'implementer' });
    addRule(dir, { text: '全员规则', scope: 'all' });
    const studio = makeStudioTool(createTools, dir);
    const res = await runRule(studio, { action: 'rule', ruleOp: 'list', role: 'reviewer' });
    assert.match(res.report, /按角色过滤后 1 条 \/ 文件共 2 条（role=reviewer）/, `过滤差异必须写清：${res.report}`);
    // 首行就是落点，条目在其后
    assert.ok(res.report.split('\n')[0].startsWith(`root=${resolve(dir)}（${rulesPath(dir)}`), `首行应给出落点：${res.report}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('反证：回执里没有 file 字段时，第 1 条的「点名目标文件」断言必红（闸不是空转）', async () => {
  const tmp = mkws();
  const dir = mkws();
  try {
    // 整份 lib 拷到临时目录再打补丁：工具层真实回执由这份副本产生，不在测试里手拼字符串。
    const libSrc = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib');
    cpSync(libSrc, join(tmp, 'lib'), { recursive: true });
    const patchedFile = join(tmp, 'lib', 'studio-rules.js');
    const before = readFileSync(patchedFile, 'utf8');
    const after = before.replace(/^[ \t]*file: rulesPath\(root\),\r?\n/m, '');
    assert.notEqual(after, before, '补丁必须真的删掉 file 字段，否则反证是空转');
    writeFileSync(patchedFile, after);

    const patchedTools = await import(pathToFileURL(join(tmp, 'lib', 'tools.js')).href);
    const studio = makeStudioTool(patchedTools.createTools, dir);
    const res = await runRule(studio, { action: 'rule', ruleOp: 'add', text: '没有 file 字段的回执', scope: 'all' });
    assert.throws(() => assertNamesTargetFile(res.report, dir), /必须点名目标文件/, `缺 file 字段时断言必须红：${res.report}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
