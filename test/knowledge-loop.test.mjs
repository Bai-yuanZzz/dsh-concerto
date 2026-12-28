// #325 知识闭环：schema 白名单、验证执行器（唯一 VerifyRecord）、统一检索层序、负结果缓存、公开知识库与投影、外搜权限。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  addKnowledge, readKnowledge, writeStore, listKnowledge,
  runVerify, verifyKnowledge, VERIFY_RUNNER_ID, readVerifyRecords, validateVerifyRefs, verifyTargetHash,
  retrieveKnowledge, recordKnowledgeFeedback, addNegativeKnowledge, externalSearch, SEARCH_LAYER_ORDER,
  createExternalFetcher, knowledgeFilePath,
  writePublicEntry, readPublicKB, validatePublicEntry, buildPublicEntry, reconcilePublicKB, readKBProjection,
  scanSensitive, redactSensitive, previewSensitive, hashPublicEntry,
  archiveStale,
} from '../lib/concerto-knowledge.js';
import { hashText, projectionFile, publicEntryViewForPublish } from '../lib/concerto-public-kb.js';
import { adrHash } from '../lib/concerto-public-kb.js';
import { readKnowledgeEvents } from '../lib/concerto-knowledge-events.js';
import { fitKnowledge, renderInjection, buildInjection } from '../lib/concerto-dispatch-decide.js';
import { buildMemoryTool } from '../lib/tools-memory.js';
import { withFileLock } from '../lib/fs-lock.js';

const tmpMains = [];
function tmpWs(prefix = 'kb-loop-') {
  const main = mkdtempSync(join(tmpdir(), prefix));
  tmpMains.push(main);
  mkdirSync(join(main, '.Concerto', 'memory'), { recursive: true });
  const wt = join(main, '.Concerto', 'worktrees', 'issue-test');
  mkdirSync(wt, { recursive: true });
  return wt;
}
after(() => { for (const p of tmpMains) { try { rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ } } });

// 公开 KB 对账只在主工作区（已合并后的 canonical）执行；测试模拟 merge 把副本文档带过去。
function mainOf(root) { return resolve(root, '..', '..', '..'); }
async function reconcileMerged(root) {
  const main = mainOf(root);
  cpSync(join(root, 'docs'), join(main, 'docs'), { recursive: true, force: true });
  return reconcilePublicKB(main);
}

const NODE = JSON.stringify(process.execPath);
const OK_CMD = `${NODE} -e "console.log('ok')"`;
const FAIL_CMD = `${NODE} -e "process.exit(3)"`;

test('schema 白名单：新字段落盘/回读，伪造 verify 被拒，无记录不能自称 verified', async () => {
  const root = tmpWs();
  try {
    let forged = null;
    await addKnowledge(root, {
      rule: '构建前先跑 lint', kind: 'invariant', level: 'repo', repos: ['repo-a'], tags: ['build'],
      problem: { symptom: 's1', errorSignature: 'E1', rootCause: 'cause', solution: 'sol', env: { os: process.platform } },
      env: { os: process.platform, runtime: 'node' },
      owner: 'team', reviewAfter: '2027-01-01', trust: 'observed', shareable: true,
      adrRefs: [{ id: 'ADR-0001', hash: 'abc' }], supersedes: ['k-old'],
      evil: 'should-drop', verify: { exitCode: 0 },
    }).catch((e) => { forged = e; return null; });
    // 上面带了 verify：必须整体拒绝
    assert.equal(forged?.code, 'UNTRUSTED_VERIFY');

    await assert.rejects(
      () => addKnowledge(root, { rule: '伪造验证', repos: ['repo-a'], verify: { exitCode: 0 } }),
      (e) => e.code === 'UNTRUSTED_VERIFY',
    );
    await assert.rejects(
      () => addKnowledge(root, { rule: '自称已验证', repos: ['repo-a'], status: 'verified', verifyRefs: ['v-none'] }),
      (e) => e.code === 'VERIFY_REQUIRED',
    );

    const { item: good } = await addKnowledge(root, {
      rule: '构建前先跑 lint', kind: 'invariant', level: 'repo', repos: ['repo-a'], tags: ['build'],
      problem: { symptom: 's1', errorSignature: 'E1', rootCause: 'cause', solution: 'sol', env: { os: process.platform } },
      env: { os: process.platform, runtime: 'node' },
      scope: { repos: ['repo-a'], folders: ['lib'], roles: ['worker'], env: { os: process.platform } },
      owner: 'team', reviewAfter: '2027-01-01', trust: 'observed', shareable: true,
      adrRefs: [{ id: 'ADR-0001', hash: 'abc' }], supersedes: ['k-old'], evil: 'should-drop',
    });
    const store = await readKnowledge(root);
    const back = store.items.find((x) => x.id === good.id);
    assert.equal(back.kind, 'invariant');
    assert.equal(back.level, 'repo');
    assert.equal(back.problem.symptom, 's1');
    assert.equal(back.problem.errorSignature, 'E1');
    assert.equal(back.owner, 'team');
    assert.equal(back.reviewAfter, '2027-01-01');
    assert.equal(back.trust, 'observed');
    assert.equal(back.shareable, true);
    assert.equal(back.adrRefs[0].id, 'ADR-0001');
    assert.deepEqual(back.supersedes, ['k-old']);
    assert.deepEqual(back.scope, {
      repos: ['repo-a'], folders: ['lib'], roles: ['worker'], env: { os: process.platform },
    });
    assert.deepEqual(back.verifyRefs ?? [], []);
    assert.equal(back.evil, undefined);
    assert.equal(back.verify, undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('验证执行器：唯一 VerifyRecord、真实进程退出码、不可篡改、失败置 stale', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, { rule: '验证命令可执行', kind: 'fact', repos: ['repo-a'], tags: ['verify'] });
    const ok = await verifyKnowledge(root, { id: item.id, command: OK_CMD, exitCode: 1, runner: 'evil', cwd: root });
    assert.equal(ok.ok, true);
    assert.equal(ok.record.exitCode, 0);
    assert.equal(ok.record.runner, VERIFY_RUNNER_ID);
    assert.match(ok.record.outputHash, /^[a-f0-9]{64}$/);
    assert.ok(ok.record.at);
    assert.equal(ok.record.env.os, process.platform);
    assert.ok('commit' in ok.record);
    assert.equal(ok.item.status, 'verified');
    assert.ok(ok.item.verifyRefs.includes(ok.record.id));
    assert.equal(validateVerifyRefs(root, ok.item.verifyRefs, { id: ok.item.id, hash: verifyTargetHash(ok.item) }).ok, true);
    assert.equal(readVerifyRecords(root).length, 1);
    assert.equal(readVerifyRecords(root)[0].runner, VERIFY_RUNNER_ID);

    // 失败命令：exitCode 非 0 → 记录如实写入，条目标 stale，feedback.failures++
    const before = (await readKnowledge(root)).items.find((x) => x.id === item.id);
    const beforeFailures = before.feedback?.failures ?? 0;
    const bad = await verifyKnowledge(root, { id: item.id, command: FAIL_CMD, cwd: root });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'VERIFY_FAILED');
    assert.equal(bad.record.exitCode, 3);
    assert.equal(bad.item.status, 'stale');
    assert.equal(bad.item.feedback.failures, beforeFailures + 1);
    assert.equal(validateVerifyRefs(root, [bad.record.id]).ok, false);

    // 无目标 / 越界 testId
    const noTarget = await verifyKnowledge(root, { id: item.id, cwd: root });
    assert.equal(noTarget.code, 'NO_VERIFY_TARGET');
    const out = await verifyKnowledge(root, { id: item.id, testId: '../outside.test.mjs', cwd: root });
    assert.equal(out.code, 'TEST_ID_OUT_OF_ROOT');

    // testId 真实执行
    writeFileSync(join(root, 'sample.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n");
    const testRun = runVerify(root, { testId: 'sample.test.mjs', cwd: root });
    assert.equal(testRun.exitCode, 0);
    assert.equal(testRun.testId, 'sample.test.mjs');

    // 事件日志：verify/fail 都在
    const actions = readKnowledgeEvents(root).map((e) => e.action);
    assert.ok(actions.includes('verify'));
    assert.ok(actions.includes('fail'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('统一检索：层序、仅 verified 可召回、draft 显式、missing-verify-record 警告、env 不匹配告警', async () => {
  const root = tmpWs();
  try {
    const { item: a } = await addKnowledge(root, {
      rule: '构建缓存损坏时清空 node_modules 再装', kind: 'problem', repos: ['repo-a'], tags: ['build'],
      problem: { symptom: '构建缓存损坏', rootCause: '旧缓存', solution: '清空 node_modules 重装' },
    });
    // 未验证前：active 不召回
    let r = await retrieveKnowledge(root, { query: '缓存损坏', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.excluded, false);
    assert.equal(r.hits.some((h) => h.id === a.id), false);
    assert.ok(r.layers.includes('private'));

    const v = await verifyKnowledge(root, { id: a.id, command: OK_CMD });
    assert.equal(v.ok, true);
    r = await retrieveKnowledge(root, { query: '缓存损坏', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits[0].layer, 'private');
    assert.equal(r.hits[0].id, a.id);
    assert.equal(r.degraded, '');
    // 层序固定
    assert.deepEqual(r.layers, SEARCH_LAYER_ORDER);

    // draft：默认不召回，includeDraft 才展示
    const { item: d } = await addKnowledge(root, { rule: '草稿：部署前检查环境变量', repos: ['repo-a'], status: 'draft' });
    r = await retrieveKnowledge(root, { query: '部署前检查环境变量', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.id === d.id), false);
    r = await retrieveKnowledge(root, { query: '部署前检查环境变量', repos: ['repo-a'], includeMemory: false, includeDraft: true });
    assert.equal(r.hits.some((h) => h.id === d.id && h.draft === true), true);

    // 手工塞一个 verified 但无 VerifyRecord 的条目 → 不召回 + 警告
    const store = await readKnowledge(root);
    store.items.push({
      id: 'k-forged', rule: '伪造记录的已验证条目', detail: '', tags: [], repos: ['repo-a'], source: [], sourceKeys: [],
      hits: 0, status: 'verified', verifyRefs: ['v-forged'], createdAt: new Date().toISOString(),
    });
    await writeStore(root, store);
    r = await retrieveKnowledge(root, { query: '伪造记录的已验证条目', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.id === 'k-forged'), false);
    assert.ok(r.warnings.some((w) => w.code === 'missing-verify-record' && w.id === 'k-forged'));

    // env 不匹配：给 warning，不硬召回；不传 env 时召回
    const { item: e } = await addKnowledge(root, {
      rule: '平台环境不匹配示例条目', kind: 'fact', repos: ['repo-a'], env: { os: 'plan9', runtime: 'node' },
    });
    await verifyKnowledge(root, { id: e.id, command: OK_CMD });
    r = await retrieveKnowledge(root, { query: '平台环境不匹配', repos: ['repo-a'], includeMemory: false, env: { os: process.platform } });
    assert.equal(r.hits.some((h) => h.id === e.id), false);
    assert.ok(r.warnings.some((w) => w.code === 'env-mismatch' && w.id === e.id));
    r = await retrieveKnowledge(root, { query: '平台环境不匹配', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.id === e.id), true);

    // 过期条目（archiveStale 只看验证时间）→ stale，不召回（也不给 missing 警告）
    const { item: old } = await addKnowledge(root, { rule: '很久以前验证过的陈旧条目', kind: 'fact', repos: ['repo-a'] });
    await verifyKnowledge(root, { id: old.id, command: OK_CMD });
    const archived = await archiveStale(root, 0);
    assert.ok(archived >= 1);
    r = await retrieveKnowledge(root, { query: '很久以前验证过的陈旧条目', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.id === old.id), false);
    const draftOrStale = (await readKnowledge(root)).items.find((x) => x.id === old.id);
    assert.equal(draftOrStale.status, 'stale');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('反馈回写：hit 累加 hits，fail 累加 failures；degraded 给同义词建议', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, { rule: '合并冲突先解再重试', kind: 'problem', repos: ['repo-a'], tags: ['merge'] });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD });

    const miss = await recordKnowledgeFeedback(root, 'k-missing', { outcome: 'hit' });
    assert.equal(miss.ok, false);
    assert.equal(miss.code, 'KNOWLEDGE_NOT_FOUND');

    const fail = await recordKnowledgeFeedback(root, item.id, { outcome: 'fail' });
    assert.equal(fail.ok, true);
    assert.equal(fail.item.feedback.failures, 1);
    assert.ok(fail.item.feedback.lastFailedAt);
    const hit = await recordKnowledgeFeedback(root, item.id, { outcome: 'hit' });
    assert.equal(hit.ok, true);
    assert.equal(hit.item.hits, 1);
    assert.equal(hit.item.feedback.hits, 1);
    assert.ok(hit.item.feedback.lastHitAt);

    const r = await retrieveKnowledge(root, { query: '量子计算完全不相关xyz', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.degraded, 'no-index-coverage');
    assert.ok(Array.isArray(r.suggestions) && r.suggestions.length >= 1);
    const actions = readKnowledgeEvents(root).map((e) => e.action);
    assert.ok(actions.includes('feedback-hit'));
    assert.ok(actions.includes('feedback-fail'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('负结果缓存：命中排除；过期失效；新验证记录自动作废', async () => {
  const root = tmpWs();
  try {
    const neg = await addNegativeKnowledge(root, {
      query: '缓存损坏 查不到', scope: { repos: ['repo-a'] }, evidence: '上次复现失败', ttlMs: 60000,
    });
    assert.equal(neg.ok, true);
    let r = await retrieveKnowledge(root, { query: '缓存损坏 查不到', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.excluded, true);
    assert.equal(r.hits.length, 0);
    assert.equal(r.layers[0], 'negative-cache');
    assert.ok(r.negatives[0].evidence.includes('复现失败'));

    // 已过期 → 不再排除，给 negative-expired 警告
    await addNegativeKnowledge(root, { query: '过期查询', scope: { repos: ['repo-a'] }, evidence: 'x', ttlMs: -1000 });
    r = await retrieveKnowledge(root, { query: '过期查询', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.excluded, false);
    assert.ok(r.warnings.some((w) => w.code === 'negative-expired'));
    // 无关查询不被过期负缓存告警污染
    r = await retrieveKnowledge(root, { query: '毫不相关主题xyz', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.warnings.some((w) => w.code === 'negative-expired'), false);

    // 同仓库新验证证据 → 自动作废旧负结果
    const { item } = await addKnowledge(root, { rule: '缓存失效处理办法', kind: 'problem', repos: ['repo-a'] });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD });
    r = await retrieveKnowledge(root, { query: '缓存损坏 查不到', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.excluded, false);
    assert.ok(r.warnings.some((w) => w.code === 'negative-expired'));
    const expired = (await readKnowledge(root)).items.find((x) => x.id === neg.item.id);
    assert.ok(Date.parse(expired.negative.expiresAt) <= Date.now());
    assert.ok(readKnowledgeEvents(root).map((e) => e.action).includes('negative_expire'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('公开知识库：schema 闭集、脱敏拦截、verified 需执行器记录、跨项目需 shareable+确认', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, {
      rule: '网关 502 先查上游健康检查', kind: 'problem', repos: ['repo-a'], tags: ['gateway'],
      problem: { symptom: '网关 502', errorSignature: '502', rootCause: '上游不健康', solution: '检查上游健康检查' },
    });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD });
    const itemNow = (await readKnowledge(root)).items.find((x) => x.id === item.id);

    const built = buildPublicEntry(itemNow, { repo: 'repo-a' });
    assert.equal(built.ok, true);
    assert.equal(built.entry.type, 'problem');
    assert.equal(built.entry.status, 'verified');
    assert.equal(built.entry.scope.roles.length, 0);

    // 跨项目未 shareable + 未确认 → 拒
    const crossBad = buildPublicEntry(itemNow, { repo: 'repo-b' });
    assert.equal(crossBad.ok, false);
    assert.ok(crossBad.errors.some((e) => e.code === 'SHAREABLE_REQUIRED'));
    assert.ok(crossBad.errors.some((e) => e.code === 'CONFIRM_REQUIRED'));
    const crossOk = buildPublicEntry({ ...itemNow, shareable: true }, { repo: 'repo-b', confirm: true });
    assert.equal(crossOk.ok, true);
    assert.equal(crossOk.crossProject, true);

    // workspace/session 私有记忆、factory 出厂知识 / invariant 不发布
    for (const level of ['factory', 'workspace', 'session']) {
      assert.ok(buildPublicEntry({ ...itemNow, level }, { repo: 'repo-a' }).errors.some((e) => e.code === 'LEVEL_NOT_PUBLIC'));
    }
    const lvlForged = await writePublicEntry(root, { ...built.entry, id: 'gateway-502-ws', level: 'workspace' }, { repo: 'repo-a' });
    assert.equal(lvlForged.ok, false);
    assert.ok(lvlForged.errors.some((e) => e.code === 'LEVEL_NOT_PUBLIC'));
    assert.ok(buildPublicEntry({ ...itemNow, kind: 'invariant' }, { repo: 'repo-a' }).errors.some((e) => e.code === 'INVALID_TYPE'));

    // verified 必须有有效 VerifyRecord；拿不到目标内容指纹时拒 TARGET_UNVERIFIABLE
    const fake = { ...built.entry, id: 'gateway-502-fake', verifyRefs: ['v-missing'] };
    const vNoTarget = validatePublicEntry(fake, { root, repo: 'repo-a' });
    assert.equal(vNoTarget.ok, false);
    assert.ok(vNoTarget.errors.some((e) => e.code === 'TARGET_UNVERIFIABLE'));
    const v = validatePublicEntry(fake, { root, repo: 'repo-a', verifyTarget: { hash: verifyTargetHash(itemNow) } });
    assert.equal(v.ok, false);
    assert.ok(v.errors.some((e) => e.code === 'VERIFY_RECORD_MISSING'));
    const wf = await writePublicEntry(root, fake, { repo: 'repo-a' });
    assert.equal(wf.ok, false);
    assert.ok(wf.errors.some((e) => e.code === 'TARGET_UNVERIFIABLE'));

    // 敏感样本：拦截 + 脱敏预览
    const token = `ghp_${'A'.repeat(36)}`;
    assert.ok(scanSensitive(`token ${token}`).some((h) => h.kind === 'github-token'));
    assert.ok(redactSensitive(`token ${token}`).includes('[REDACTED:github-token]'));
    assert.ok(!previewSensitive(`token ${token}`).includes('AAAA'));
    const sens = await writePublicEntry(root, { ...built.entry, id: 'gateway-502-sens' }, { repo: 'repo-a', body: `遗漏密钥 ${token}` });
    assert.equal(sens.ok, false);
    assert.ok(sens.errors.some((e) => e.code === 'SENSITIVE_CONTENT'));

    // 正常写入 + 读回
    const written = await writePublicEntry(root, built.entry, { repo: 'repo-a' });
    assert.equal(written.ok, true);
    assert.ok(existsSync(written.path));
    assert.ok(written.path.replace(/\\/g, '/').endsWith(`docs/knowledge/${item.id}.md`));
    const kb = readPublicKB(root);
    assert.equal(kb.entries.length, 1);
    assert.equal(kb.entries[0].entry.id, item.id);
    // v2 公开文件：hash 带版本前缀，读回按 v2 口径计算（不再回落到 v1 hashPublicEntry）。
    assert.equal(written.hash, kb.entries[0].hash);
    assert.match(kb.entries[0].hash, /^v2:[0-9a-f]{16}$/);
    assert.equal(kb.entries[0].hashVersion, 'v2');
    assert.notEqual(kb.entries[0].hash, hashPublicEntry(built.entry));
    assert.equal(kb.entries[0].valid, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('公开 KB 对齐：repo 优先、投影只存 id+hash、同 id 本地标 stale/conflict、ADR 引用 hash 过期告警', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, {
      rule: '合并策略约定', kind: 'decision', repos: ['repo-a'], tags: ['merge'],
      problem: { symptom: 'worktree 合并冲突', rootCause: '基线漂移', solution: 'rebase 后重试' },
    });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD });
    const adrDir = join(root, 'docs', 'ADR');
    mkdirSync(adrDir, { recursive: true });
    const adrText = 'ADR-0001：合并策略使用 worktree 合并\n';
    writeFileSync(join(adrDir, 'ADR-0001.md'), adrText);
    const pre = await readKnowledge(root);
    pre.items.find((x) => x.id === item.id).adrRefs = [{ id: 'ADR-0001', hash: hashText(adrText) }];
    await writeStore(root, pre);
    const itemNow = (await readKnowledge(root)).items.find((x) => x.id === item.id);
    const built = buildPublicEntry(itemNow, { repo: 'repo-a' });
    const written = await writePublicEntry(root, built.entry, { repo: 'repo-a' });
    assert.equal(written.ok, true);

    // 初始对账：无冲突；投影只存 id+hash；本地完整副本转为只读投影（不再保留第二份 verified）
    let rec = await reconcileMerged(root);
    assert.equal(rec.conflicts.length, 0);
    assert.deepEqual(rec.projection, [{ id: item.id, hash: written.hash }]);
    const proj = await readKBProjection(root);
    assert.deepEqual(proj, [{ id: item.id, hash: written.hash }]);
    const projText = readFileSync(projectionFile(root), 'utf8');
    assert.ok(!projText.includes('合并策略约定'));
    const afterMerge = (await readKnowledge(root)).items.find((x) => x.id === item.id);
    assert.equal(afterMerge, undefined, '合入 repo 后本地不再保留完整条目');

    // 检索：repo-kb 优先，同一 id 的本地不重复召回
    let r = await retrieveKnowledge(root, { query: '合并策略', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits[0].layer, 'repo-kb');
    assert.equal(r.hits[0].id, item.id);
    assert.equal(r.hits.some((h) => h.layer === 'private' && h.id === item.id), false);
    assert.equal(r.hits.some((h) => h.layer === 'repo-canonical' && h.kind === 'adr' && String(h.id).includes('ADR-0001')), true);

    // 本地先发现新证据（同 id 内容不同）→ 对账标 stale/conflict，检索仍 repo 优先
    const store = await readKnowledge(root);
    store.items.push({ ...JSON.parse(JSON.stringify(itemNow)), rule: '合并策略约定（本地被改）' });
    await writeStore(root, store);
    rec = await reconcileMerged(root);
    assert.equal(rec.conflicts.length, 1);
    assert.equal(rec.conflicts[0].id, item.id);
    const local = (await readKnowledge(root)).items.find((x) => x.id === item.id);
    assert.equal(local.status, 'stale');
    assert.equal(local.conflict, 'repo-canonical');

    // ADR 内容变了 → 引用 hash 失配 → 公开条目不再召回 + stale 警告
    writeFileSync(join(adrDir, 'ADR-0001.md'), 'ADR-0001：合并策略已变更\n');
    r = await retrieveKnowledge(root, { query: '合并策略', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.layer === 'repo-kb' && h.id === item.id), false);
    assert.ok(r.warnings.some((w) => w.code === 'stale' && w.id === item.id));
    rec = await reconcileMerged(root);
    assert.ok(rec.warnings.some((w) => w.code === 'ADR_HASH_MISMATCH'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('外搜权限适配器：未授权绝不调 fetcher；离线降级；结果 unverified', async () => {
  let called = 0;
  const fetcher = () => { called += 1; return [{ title: 't', url: 'https://example.test', snippet: 's' }]; };
  const noAuth = await externalSearch({ query: 'x', targets: ['https://example.test'], maxQueries: 2, approved: false, fetcher });
  assert.equal(noAuth.executed, false);
  assert.equal(noAuth.reason, 'NOT_AUTHORIZED');
  assert.equal(noAuth.degraded, 'external-not-authorized');
  assert.equal(called, 0);
  assert.equal(noAuth.trust, 'unverified');

  const offline = await externalSearch({ query: 'x', targets: ['https://example.test'], approved: true, online: false, fetcher });
  assert.equal(offline.executed, false);
  assert.equal(offline.reason, 'OFFLINE');
  assert.equal(called, 0);

  const ok = await externalSearch({ query: 'x', targets: ['https://example.test'], maxQueries: 2, approved: true, fetcher });
  assert.equal(ok.executed, true);
  assert.equal(called, 1);
  assert.equal(ok.trust, 'unverified');
  assert.equal(ok.results.length, 1);
  assert.equal(ok.results[0].trust, 'unverified');
  assert.equal(ok.results[0].source, 'external');

  // 异步 fetcher：await 真实结果与真实失败，不再丢弃 Promise 谎称 executed
  const asyncOk = await externalSearch({
    query: 'x', approved: true, maxQueries: 1,
    fetcher: async () => [{ title: 'async-t', url: 'https://example.test/a', snippet: 's' }, { title: 'drop', url: 'https://example.test/b', snippet: 's' }],
  });
  assert.equal(asyncOk.executed, true);
  assert.equal(asyncOk.pending, undefined);
  assert.equal(asyncOk.results.length, 1);
  assert.equal(asyncOk.results[0].title, 'async-t');
  assert.equal(asyncOk.results[0].trust, 'unverified');
  const asyncFail = await externalSearch({
    query: 'x', approved: true,
    fetcher: async () => { throw new Error('boom'); },
  });
  assert.equal(asyncFail.executed, false);
  assert.equal(asyncFail.reason, 'FETCH_FAILED');
  assert.match(asyncFail.detail, /boom/);
});

test('X2 副本纪律：worktree 里写私有知识落主工作区，不落副本', async () => {
  const main = mkdtempSync(join(tmpdir(), 'kb-main-'));
  const wt = mkdtempSync(join(tmpdir(), 'kb-wt-'));
  rmSync(wt, { recursive: true, force: true });
  try {
    mkdirSync(join(main, '.Concerto', 'memory'), { recursive: true });
    writeFileSync(join(main, 'README.md'), 'x\n');
    execFileSync('git', ['init', '-q'], { cwd: main });
    execFileSync('git', ['add', 'README.md'], { cwd: main });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'], { cwd: main });
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'issue-x', wt], { cwd: main });

    const { item } = await addKnowledge(wt, { rule: 'worktree 写主工作区', kind: 'fact', repos: ['repo-a'], tags: ['x'] });
    await verifyKnowledge(wt, { id: item.id, command: OK_CMD, cwd: wt });
    const mainStore = await readKnowledge(main);
    assert.ok(mainStore.items.some((x) => x.id === item.id && x.status === 'verified'));
    assert.equal(existsSync(join(wt, '.Concerto', 'memory', 'knowledge.json')), false);
    assert.equal(existsSync(join(main, '.Concerto', 'memory', 'knowledge.json')), true);
    assert.ok(readVerifyRecords(main).length >= 1);
  } finally {
    try { rmSync(wt, { recursive: true, force: true }); } catch { /* ignore */ }
    rmSync(main, { recursive: true, force: true });
  }
});

test('知识注入预算：条数/字节上限生效，超预算整条不进', () => {
  const many = Array.from({ length: 8 }, (_, i) => ({ id: `k-${i}`, rule: `${'长'.repeat(300)}-${i}`, tags: ['t'], source: [{ issue: '1' }] }));
  const fitted = fitKnowledge(many);
  assert.ok(fitted.length >= 1 && fitted.length < 8);
  const text = renderInjection({ knowledge: many });
  // 只渲染 fitted 条，且每行 ≤ 2048 字节总量
  assert.ok(Buffer.byteLength(text, 'utf8') <= 2048 + 100);
  const lines = text.split('\n').filter((l) => l.startsWith('- ['));
  assert.equal(lines.length, fitted.length);
  const tight = fitKnowledge(many, { maxItems: 8, maxBytes: 120 });
  assert.equal(tight.length, 0);
});

test('失败→修复→重验成功：旧失败记录不堵死召回（verifyRefs 只留成功记录）', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, { rule: '重验恢复例子', kind: 'fact', repos: ['repo-a'], tags: ['recover'] });
    const bad = await verifyKnowledge(root, { id: item.id, command: FAIL_CMD, cwd: root });
    assert.equal(bad.ok, false);
    let r = await retrieveKnowledge(root, { query: '重验恢复例子', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.id === item.id), false);

    const good = await verifyKnowledge(root, { id: item.id, command: OK_CMD, cwd: root });
    assert.equal(good.ok, true);
    assert.equal(good.item.status, 'verified');
    assert.equal(good.item.verifyRefs.includes(bad.record.id), false);
    assert.equal(validateVerifyRefs(root, good.item.verifyRefs, { id: good.item.id, hash: verifyTargetHash(good.item) }).ok, true);
    r = await retrieveKnowledge(root, { query: '重验恢复例子', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.id === item.id), true);
    // 失败记录仍在审计日志
    assert.ok(readVerifyRecords(root).some((x) => x.id === bad.record.id && x.exitCode === 3));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('公开库写闸：跨项目须 shareable+confirm（validate/write 边界都拦），fingerprint 跨层保留', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, {
      rule: '跨项目写闸与指纹', kind: 'problem', repos: ['repo-a'], tags: ['gate'],
      fingerprint: { errorCode: 'E42' },
      problem: { symptom: 'E42', rootCause: 'c', solution: 's' },
    });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD });
    const itemNow = (await readKnowledge(root)).items.find((x) => x.id === item.id);

    const built = buildPublicEntry(itemNow, { repo: 'repo-a', confirm: true });
    assert.equal(built.ok, true);
    assert.deepEqual(built.entry.fingerprint, { errorCode: 'E42' });

    // 直接构造跨项目条目绕过 buildPublicEntry：write/validate 必须拒
    const forged = {
      ...built.entry, shareable: false,
      scope: { ...built.entry.scope, repos: ['repo-a', 'repo-other'] },
    };
    const direct = await writePublicEntry(root, forged, { repo: 'repo-a' });
    assert.equal(direct.ok, false);
    assert.ok(direct.errors.some((e) => e.code === 'SHAREABLE_REQUIRED'));
    const noConfirm = await writePublicEntry(root, { ...forged, shareable: true }, { repo: 'repo-a' });
    assert.equal(noConfirm.ok, false);
    assert.ok(noConfirm.errors.some((e) => e.code === 'CONFIRM_REQUIRED'));
    assert.equal(existsSync(join(root, 'docs', 'knowledge', `${item.id}.md`)), false);
    // 即使带 confirm，手改 scope 与本地条目视图不一致也必须拒（不能绕过 buildPublicEntry）
    const confirmed = await writePublicEntry(root, { ...forged, shareable: true }, { repo: 'repo-a', confirm: true });
    assert.equal(confirmed.ok, false);
    assert.ok(confirmed.errors.some((e) => e.code === 'TARGET_CHANGED'));
    // 换 id 复用别人的 VerifyRecord → 绑定校验拒绝
    const renamed = await writePublicEntry(root, { ...built.entry, id: 'cross-forged' }, { repo: 'repo-a' });
    assert.equal(renamed.ok, false);
    assert.ok(renamed.errors.some((e) => e.code === 'TARGET_UNVERIFIABLE'));

    // fingerprint 写入文件、读回仍在，确定性检索命中
    const written = await writePublicEntry(root, built.entry, { repo: 'repo-a' });
    assert.equal(written.ok, true);
    const kb = readPublicKB(root);
    const back = kb.entries.find((x) => x.entry.id === item.id);
    assert.deepEqual(back.entry.fingerprint, { errorCode: 'E42' });
    assert.equal(back.valid, true);
    const r = await retrieveKnowledge(root, { fingerprint: 'E42', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.layer === 'repo-kb' && h.id === item.id), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('跨 clone 可读：没有本机 VerifyRecord 时仓库公开 verified 条目仍 valid', async () => {
  const author = tmpWs('kb-author-');
  const reader = tmpWs('kb-reader-');
  try {
    const { item } = await addKnowledge(author, {
      rule: '跨 clone 公开条目', kind: 'fact', repos: ['repo-a'], tags: ['share'],
    });
    await verifyKnowledge(author, { id: item.id, command: OK_CMD });
    const itemNow = (await readKnowledge(author)).items.find((x) => x.id === item.id);
    const built = buildPublicEntry(itemNow, { repo: 'repo-a', confirm: true });
    const written = await writePublicEntry(author, built.entry, { repo: 'repo-a' });
    assert.equal(written.ok, true);

    // 只把仓库文件带过去（不含 .Concerto 审计）
    mkdirSync(join(reader, 'docs', 'knowledge'), { recursive: true });
    writeFileSync(join(reader, 'docs', 'knowledge', `${item.id}.md`), readFileSync(written.path, 'utf8'));
    assert.equal(readVerifyRecords(reader).length, 0);
    const kb = readPublicKB(reader);
    assert.equal(kb.entries.length, 1);
    assert.equal(kb.entries[0].valid, true);
    const r = await retrieveKnowledge(reader, { query: '跨 clone 公开条目', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.layer === 'repo-kb' && h.id === item.id), true);

    // 但写路径仍要求本机执行器记录
    const wf = await writePublicEntry(reader, { ...built.entry, id: 'reader-fake' }, { repo: 'repo-a' });
    assert.equal(wf.ok, false);
    assert.ok(wf.errors.some((e) => e.code === 'TARGET_UNVERIFIABLE'));
  } finally {
    rmSync(author, { recursive: true, force: true });
    rmSync(reader, { recursive: true, force: true });
  }
});

test('负结果作废按权威 scope.repos 匹配（不依赖顶层 repos）', async () => {
  const root = tmpWs();
  try {
    await addKnowledge(root, { rule: '负结果作废目标', kind: 'fact', repos: ['repo-a'] });
    const { item: neg } = await addNegativeKnowledge(root, {
      query: '负结果作废查询', scope: { repos: ['repo-a'] }, evidence: 'e', ttlMs: 60000,
    });
    // 清掉顶层 repos，只留 authoritative negative.scope.repos
    const store = await readKnowledge(root);
    const negItem = store.items.find((x) => x.id === neg.id);
    delete negItem.repos;
    await writeStore(root, store);
    const { item } = await addKnowledge(root, { rule: '负结果作废查询新证据', kind: 'fact', repos: ['repo-a'] });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD });
    const after = (await readKnowledge(root)).items.find((x) => x.id === neg.id);
    assert.ok(Date.parse(after.negative.expiresAt) <= Date.now());
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('端到端闭环：本地草稿→未授权外搜不联网→最小验证→写回公开→命中/失败反馈→负结果作废→stale', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, {
      rule: '端到端：构建产物缺失时先清缓存', kind: 'problem', repos: ['repo-a'], tags: ['build'],
      status: 'draft',
      problem: { symptom: '构建产物缺失', errorSignature: 'E-BUILD', rootCause: '旧缓存', solution: '清缓存重装' },
    });
    let r = await retrieveKnowledge(root, { query: '构建产物缺失', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.id === item.id), false);

    let fetched = 0;
    const ext = await externalSearch({
      query: '构建产物缺失', targets: ['https://example.test'], approved: false,
      fetcher: () => { fetched += 1; return []; },
    });
    assert.equal(ext.executed, false);
    assert.equal(ext.reason, 'NOT_AUTHORIZED');
    assert.equal(fetched, 0);

    const v = await verifyKnowledge(root, { id: item.id, command: OK_CMD, cwd: root });
    assert.equal(v.ok, true);
    r = await retrieveKnowledge(root, { query: '构建产物缺失', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.id === item.id && h.layer === 'private'), true);

    const fbOk = await recordKnowledgeFeedback(root, item.id, { outcome: 'hit' });
    const fbFail = await recordKnowledgeFeedback(root, item.id, { outcome: 'fail' });
    assert.equal(fbOk.ok, true);
    assert.equal(fbFail.item.feedback.failures >= 1, true);

    const itemNow = (await readKnowledge(root)).items.find((x) => x.id === item.id);
    const built = buildPublicEntry(itemNow, { repo: 'repo-a', confirm: true });
    assert.equal(built.ok, true);
    const written = await writePublicEntry(root, built.entry, { repo: 'repo-a' });
    assert.equal(written.ok, true);
    const rec = await reconcileMerged(root);
    assert.ok(rec.projection.some((p) => p.id === item.id));
    r = await retrieveKnowledge(root, { query: '构建产物缺失', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.id === item.id && h.layer === 'repo-kb'), true);

    const neg = await addNegativeKnowledge(root, {
      query: '构建产物缺失 负例', scope: { repos: ['repo-a'] }, evidence: '复现失败', ttlMs: 60000,
    });
    r = await retrieveKnowledge(root, { query: '构建产物缺失 负例', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.excluded, true);
    const { item: fresh } = await addKnowledge(root, { rule: '同仓新证据作废负例', kind: 'fact', repos: ['repo-a'] });
    await verifyKnowledge(root, { id: fresh.id, command: OK_CMD, cwd: root });
    r = await retrieveKnowledge(root, { query: '构建产物缺失 负例', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.excluded, false);
    const negAfter = (await readKnowledge(root)).items.find((x) => x.id === neg.item.id);
    assert.ok(Date.parse(negAfter.negative.expiresAt) <= Date.now());

    await archiveStale(root, 0);
    // 已合入 repo 的条目不保留本地副本；archiveStale 作用在本地条目（fresh）上
    assert.equal((await readKnowledge(root)).items.some((x) => x.id === item.id), false);
    const staleFresh = (await readKnowledge(root)).items.find((x) => x.id === fresh.id);
    assert.equal(staleFresh.status, 'stale');
    r = await retrieveKnowledge(root, { query: '构建产物缺失', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.layer === 'private' && h.id === item.id), false);
    assert.equal(r.hits.some((h) => h.id === item.id && h.layer === 'repo-kb'), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('worktree 默认召回：不传 repos 时按主工作树仓库身份命中私有 verified 条目', async () => {
  const main = mkdtempSync(join(tmpdir(), 'kb-default-main-'));
  const wt = mkdtempSync(join(tmpdir(), 'kb-default-wt-'));
  rmSync(wt, { recursive: true, force: true });
  try {
    const repo = basename(main);
    mkdirSync(join(main, '.Concerto', 'memory'), { recursive: true });
    writeFileSync(join(main, 'README.md'), 'x\n');
    execFileSync('git', ['init', '-q'], { cwd: main });
    execFileSync('git', ['add', 'README.md'], { cwd: main });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'], { cwd: main });
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'issue-default', wt], { cwd: main });

    const { item } = await addKnowledge(wt, { rule: 'worktree 默认仓库召回', kind: 'fact', repos: [repo], tags: ['x'] });
    await verifyKnowledge(wt, { id: item.id, command: OK_CMD, cwd: wt });
    const r = await retrieveKnowledge(wt, { query: 'worktree 默认仓库召回', includeMemory: false });
    assert.equal(r.repo, repo.toLowerCase());
    assert.equal(r.hits.some((h) => h.layer === 'private' && h.id === item.id), true);
    assert.equal(r.degraded, '');
  } finally {
    try { rmSync(wt, { recursive: true, force: true }); } catch { /* ignore */ }
    rmSync(main, { recursive: true, force: true });
  }
});

test('issue 确定性匹配按 #<issue> 尾部锚定：issue=1 不命中 #12', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, {
      rule: 'issue 锚定匹配验证', kind: 'fact', repos: ['repo-a'],
      source: { issue: '12', repo: 'repo-a', role: 'worker' },
    });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD, cwd: root });
    let r = await retrieveKnowledge(root, { issue: '1', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.id === item.id), false);
    r = await retrieveKnowledge(root, { issue: '12', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.id === item.id), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('派单注入双口径：存量 active 仍注入，verified 需执行器记录，draft/伪造不注入', async () => {
  const ws = tmpWs();
  try {
    const { item: legacy } = await addKnowledge(ws, {
      rule: '存量 active 经验必须继续注入', kind: 'fact', repos: ['repo-a'], tags: ['lib'],
      source: { issue: '1', role: 'worker', repo: 'repo-a' },
    });
    assert.equal(legacy.status, 'active');
    const { item: draft } = await addKnowledge(ws, {
      rule: '草稿不应注入', kind: 'fact', repos: ['repo-a'], tags: ['lib'], status: 'draft',
      source: { issue: '2', role: 'worker', repo: 'repo-a' },
    });
    const { item: verified } = await addKnowledge(ws, {
      rule: '已验证经验注入', kind: 'fact', repos: ['repo-a'], tags: ['lib'],
      source: { issue: '3', role: 'worker', repo: 'repo-a' },
    });
    await verifyKnowledge(ws, { id: verified.id, command: OK_CMD, cwd: ws });
    const store = await readKnowledge(ws);
    store.items.push({
      id: 'k-forged-inject', rule: '伪造验证不应注入', detail: '', tags: ['lib'], repos: ['repo-a'],
      source: [{ issue: '4', role: 'worker' }], sourceKeys: [], hits: 0, status: 'verified',
      verifyRefs: ['v-none'], createdAt: new Date().toISOString(),
    });
    await writeStore(ws, store);

    const inj = await buildInjection(ws, { role: 'worker', folders: ['lib'], repos: ['repo-a'] });
    assert.ok(inj.text.includes('存量 active 经验必须继续注入'));
    assert.ok(inj.text.includes('已验证经验注入'));
    assert.ok(!inj.text.includes('草稿不应注入'));
    assert.ok(!inj.text.includes('伪造验证不应注入'));
    assert.ok(inj.ids.includes(legacy.id));
    assert.ok(inj.ids.includes(verified.id));
    assert.ok(!inj.ids.includes(draft.id));
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('同 id 公开条目未命中（draft/非法）时不抹掉本地 verified 条目', async () => {
  const root = tmpWs();
  try {
    const { item: draftIdItem } = await addKnowledge(root, {
      rule: '本地同 id 草稿公开文件不抹掉', kind: 'problem', repos: ['repo-a'],
    });
    await verifyKnowledge(root, { id: draftIdItem.id, command: OK_CMD, cwd: root });
    const { item: invalidIdItem } = await addKnowledge(root, {
      rule: '本地同 id 非法公开文件不抹掉', kind: 'problem', repos: ['repo-a'],
    });
    await verifyKnowledge(root, { id: invalidIdItem.id, command: OK_CMD, cwd: root });

    const dir = join(root, 'docs', 'knowledge');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${draftIdItem.id}.md`), `---\n${JSON.stringify({
      id: draftIdItem.id, type: 'problem', status: 'draft', title: '草稿公开', scope: { repos: ['repo-a'] },
    })}\n---\n\nbody\n`);
    writeFileSync(join(dir, `${invalidIdItem.id}.md`), `---\n${JSON.stringify({
      id: invalidIdItem.id, type: 'invariant', status: 'verified', title: '非法公开',
      scope: { repos: ['repo-a'] }, verifyRefs: ['v-x'],
    })}\n---\n\nbody\n`);

    const r = await retrieveKnowledge(root, {
      query: '本地同 id 草稿公开文件不抹掉 本地同 id 非法公开文件不抹掉',
      repos: ['repo-a'], includeMemory: false,
    });
    assert.equal(r.hits.some((h) => h.layer === 'private' && h.id === draftIdItem.id), true);
    assert.equal(r.hits.some((h) => h.layer === 'private' && h.id === invalidIdItem.id), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('负结果作废只清相关条目：同仓无关查询/异仓条目不误伤', async () => {
  const root = tmpWs();
  try {
    const { item: negA } = await addNegativeKnowledge(root, {
      query: '构建缓存损坏', scope: { repos: ['repo-a'] }, evidence: 'e', ttlMs: 60000,
    });
    const { item: negB } = await addNegativeKnowledge(root, {
      query: '构建缓存损坏', scope: { repos: ['repo-b'] }, evidence: 'e', ttlMs: 60000,
    });
    const { item: unrelated } = await addKnowledge(root, {
      rule: '数据库连接池泄漏排查', kind: 'fact', repos: ['repo-a'],
    });
    await verifyKnowledge(root, { id: unrelated.id, command: OK_CMD, cwd: root });
    let store = await readKnowledge(root);
    assert.ok(Date.parse(store.items.find((x) => x.id === negA.id).negative.expiresAt) > Date.now(),
      '同仓无关条目验证成功不应清空负结果');

    const { item: related } = await addKnowledge(root, {
      rule: '构建缓存损坏的处理办法', kind: 'problem', repos: ['repo-a'],
    });
    await verifyKnowledge(root, { id: related.id, command: OK_CMD, cwd: root });
    store = await readKnowledge(root);
    assert.ok(Date.parse(store.items.find((x) => x.id === negA.id).negative.expiresAt) <= Date.now(),
      '相关条目验证成功应作废负结果');
    assert.ok(Date.parse(store.items.find((x) => x.id === negB.id).negative.expiresAt) > Date.now(),
      '不同仓库作用域的负结果不应被误伤');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ADR id 精确匹配：ADR-1 不匹配 ADR-10', async () => {
  const root = tmpWs();
  try {
    mkdirSync(join(root, 'docs', 'ADR'), { recursive: true });
    writeFileSync(join(root, 'docs', 'ADR', 'ADR-10.md'), 'ADR-10 content\n');
    writeFileSync(join(root, 'docs', 'ADR', 'ADR-1.md'), 'ADR-1 content\n');
    assert.equal(adrHash(root, 'ADR-1'), hashText('ADR-1 content\n'));
    assert.equal(adrHash(root, 'ADR-10'), hashText('ADR-10 content\n'));
    assert.equal(adrHash(root, 'ADR-100'), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('fingerprint 精确比较：字符串 abc 不命中 abcd，对象按字段全等', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, {
      rule: '指纹精确匹配条目', kind: 'problem', repos: ['repo-a'], fingerprint: 'abcd',
    });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD, cwd: root });
    let r = await retrieveKnowledge(root, { fingerprint: 'abc', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.id === item.id), false);
    r = await retrieveKnowledge(root, { fingerprint: 'abcd', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.id === item.id), true);

    const { item: objItem } = await addKnowledge(root, {
      rule: '对象指纹条目', kind: 'problem', repos: ['repo-a'], fingerprint: { errorCode: 'E42' },
    });
    await verifyKnowledge(root, { id: objItem.id, command: OK_CMD, cwd: root });
    r = await retrieveKnowledge(root, { fingerprint: { errorCode: 'E42' }, repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.id === objItem.id), true);
    r = await retrieveKnowledge(root, { fingerprint: { errorCode: 'E4' }, repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.id === objItem.id), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('负结果按声明 scope.folders/tags 匹配：不在作用域内不排除', async () => {
  const root = tmpWs();
  try {
    await addNegativeKnowledge(root, {
      query: '作用域测试查询', scope: { repos: ['repo-a'], tags: ['lib'], folders: ['lib'] }, evidence: 'e', ttlMs: 60000,
    });
    let r = await retrieveKnowledge(root, {
      query: '作用域测试查询', repos: ['repo-a'], tags: ['web'], path: 'lib/a.js', includeMemory: false,
    });
    assert.equal(r.excluded, false, 'tags 不在作用域内不排除');
    r = await retrieveKnowledge(root, {
      query: '作用域测试查询', repos: ['repo-a'], tags: ['lib'], path: 'web/a.js', includeMemory: false,
    });
    assert.equal(r.excluded, false, 'path 不在 folders 作用域内不排除');
    r = await retrieveKnowledge(root, {
      query: '作用域测试查询', repos: ['repo-a'], tags: ['lib'], path: 'lib/a.js', includeMemory: false,
    });
    assert.equal(r.excluded, true, 'scope 全部匹配才排除');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('reconcile 每条按自身仓库算哈希：两条不同仓库公开条目不误报冲突', async () => {
  const root = tmpWs();
  try {
    const { item: a } = await addKnowledge(root, { rule: '仓库A公开条目', kind: 'fact', repos: ['repo-a'] });
    const { item: b } = await addKnowledge(root, { rule: '仓库B公开条目', kind: 'fact', repos: [] });
    const store = await readKnowledge(root);
    store.items.find((x) => x.id === a.id).id = 'k-aaa';
    store.items.find((x) => x.id === b.id).id = 'k-bbb';
    await writeStore(root, store);
    await verifyKnowledge(root, { id: 'k-aaa', command: OK_CMD, cwd: root });
    await verifyKnowledge(root, { id: 'k-bbb', command: OK_CMD, cwd: root });
    const itemA = (await readKnowledge(root)).items.find((x) => x.id === 'k-aaa');
    const itemB = (await readKnowledge(root)).items.find((x) => x.id === 'k-bbb');
    const builtA = buildPublicEntry(itemA, { repo: 'repo-a' });
    const builtB = buildPublicEntry(itemB, { repo: 'repo-b' });
    assert.equal(builtA.ok, true);
    assert.equal(builtB.ok, true);
    assert.equal((await writePublicEntry(root, builtA.entry, { repo: 'repo-a' })).ok, true);
    assert.equal((await writePublicEntry(root, builtB.entry, { repo: 'repo-b' })).ok, true);
    const rec = await reconcileMerged(root);
    assert.equal(rec.conflicts.length, 0, `不应误报冲突: ${JSON.stringify(rec.conflicts)}`);
    assert.equal(rec.projection.length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('code_memory 工具层：写侧闭环 ops 与检索透传入参', async () => {
  const root = tmpWs();
  const tool = buildMemoryTool({ workDir: () => root, isWsAuthorized: () => true });
  try {
    const { item } = await addKnowledge(root, {
      rule: '工具层验证条目', kind: 'problem', repos: ['repo-a'], tags: ['build'],
      source: { issue: '325', role: 'worker', repo: 'repo-a' }, fingerprint: 'T-325', env: { os: process.platform },
    });
    const ver = await tool.execute({
      action: 'knowledge', knowledgeOp: 'verify', id: item.id, command: OK_CMD, cwd: root,
    }, {});
    assert.match(String(ver.report), /结果：verified/);
    assert.equal((await readKnowledge(root)).items.find((x) => x.id === item.id).status, 'verified');

    const fb = await tool.execute({ action: 'knowledge', knowledgeOp: 'feedback', id: item.id, outcome: 'fail' }, {});
    assert.match(String(fb.report), /已记录 fail/);
    assert.equal((await readKnowledge(root)).items.find((x) => x.id === item.id).feedback.failures, 1);

    // 检索透传 issue/fingerprint/path/env/crossProject
    let rt = await tool.execute({
      action: 'knowledge', q: '工具层验证条目', issue: '325', fingerprint: 'T-325',
      path: 'repo-a/x.js', env: { os: process.platform }, repos: ['repo-a'],
    }, {});
    assert.ok(String(rt.report).includes(item.id), 'issue/fingerprint/path/env 透传后应命中');
    rt = await tool.execute({
      action: 'knowledge', knowledgeOp: 'retrieve', q: '工具层验证条目',
      fingerprint: 'T-325', env: { os: 'plan9' }, repos: ['repo-a'],
    }, {});
    assert.ok(String(rt.report).includes('env-mismatch'), 'env 透传后应告警');

    const neg = await tool.execute({
      action: 'knowledge', knowledgeOp: 'negative', q: '工具层负结果查询',
      repos: ['repo-a'], evidence: '试过没找到', ttlMs: 60000,
    }, {});
    assert.ok(String(neg.report).includes('已写入'));
    rt = await tool.execute({ action: 'knowledge', q: '工具层负结果查询', repos: ['repo-a'] }, {});
    assert.ok(String(rt.report).includes('已排除'));

    const pub = await tool.execute({
      action: 'knowledge', knowledgeOp: 'publish', id: item.id, repo: 'repo-a',
    }, {});
    assert.match(String(pub.report), /已写入/);
    assert.ok(existsSync(join(root, 'docs', 'knowledge', `${item.id}.md`)));
    const rec = await tool.execute({ action: 'knowledge', knowledgeOp: 'reconcile' }, {});
    assert.match(String(rec.report), /投影/);

    const ext = await tool.execute({
      action: 'knowledge', knowledgeOp: 'external', q: 'x',
      targets: ['http://127.0.0.1:1/never'], approved: false,
    }, {});
    assert.ok(String(ext.report).includes('NOT_AUTHORIZED'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('作用域过滤：私有层 level/scope.folders/roles 与 repo-kb scope.folders 生效', async () => {
  const root = tmpWs();
  try {
    const mk = async (fields) => {
      const { item } = await addKnowledge(root, { kind: 'fact', repos: ['repo-a'], ...fields });
      await verifyKnowledge(root, { id: item.id, command: OK_CMD });
      return item;
    };
    const wsItem = await mk({ rule: '工作区限定经验甲乙', level: 'workspace', tags: ['scope'] });
    const sessItem = await mk({ rule: '会话限定经验甲乙', level: 'session', tags: ['scope'] });
    const folderItem = await mk({ rule: '目录限定经验甲乙', tags: ['scope'], scope: { folders: ['lib'] } });
    const roleItem = await mk({ rule: '角色限定经验甲乙', tags: ['scope'], scope: { roles: ['worker'] } });

    // 默认 repo 查询：workspace/session/folders/roles 限定条目都不召回
    let r = await retrieveKnowledge(root, { query: '经验甲乙', repos: ['repo-a'], includeMemory: false });
    for (const it of [wsItem, sessItem, folderItem, roleItem]) {
      assert.equal(r.hits.some((h) => h.id === it.id), false, `${it.rule} 默认查询不应召回`);
    }

    // 显式同层查询才召回 workspace/session
    r = await retrieveKnowledge(root, { query: '经验甲乙', repos: ['repo-a'], includeMemory: false, level: 'workspace' });
    assert.equal(r.hits.some((h) => h.id === wsItem.id), true);
    assert.equal(r.hits.some((h) => h.id === sessItem.id), false);
    r = await retrieveKnowledge(root, { query: '经验甲乙', repos: ['repo-a'], includeMemory: false, level: 'session' });
    assert.equal(r.hits.some((h) => h.id === sessItem.id), true);

    // scope.folders / scope.roles 命中条件
    r = await retrieveKnowledge(root, { query: '经验甲乙', repos: ['repo-a'], includeMemory: false, path: 'lib/x.js' });
    assert.equal(r.hits.some((h) => h.id === folderItem.id), true);
    r = await retrieveKnowledge(root, { query: '经验甲乙', repos: ['repo-a'], includeMemory: false, path: 'web/x.js' });
    assert.equal(r.hits.some((h) => h.id === folderItem.id), false);
    r = await retrieveKnowledge(root, { query: '经验甲乙', repos: ['repo-a'], includeMemory: false, role: 'worker' });
    assert.equal(r.hits.some((h) => h.id === roleItem.id), true);
    r = await retrieveKnowledge(root, { query: '经验甲乙', repos: ['repo-a'], includeMemory: false, role: 'reviewer' });
    assert.equal(r.hits.some((h) => h.id === roleItem.id), false);

    // 公开条目 scope.folders：只有查询路径落在目录内才召回
    const pubItem = await mk({
      rule: '公开目录限定经验丙丁', kind: 'problem', tags: ['pubscope'],
      scope: { folders: ['lib'] }, problem: { symptom: '症状丙丁' },
    });
    const built = buildPublicEntry((await readKnowledge(root)).items.find((x) => x.id === pubItem.id), { repo: 'repo-a' });
    assert.equal(built.ok, true);
    assert.equal((await writePublicEntry(root, built.entry, { repo: 'repo-a' })).ok, true);
    r = await retrieveKnowledge(root, { query: '经验丙丁', repos: ['repo-a'], includeMemory: false, path: 'lib/a.js' });
    assert.equal(r.hits.some((h) => h.layer === 'repo-kb' && h.id === pubItem.id), true);
    r = await retrieveKnowledge(root, { query: '经验丙丁', repos: ['repo-a'], includeMemory: false, path: 'web/a.js' });
    assert.equal(r.hits.some((h) => h.layer === 'repo-kb' && h.id === pubItem.id), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('degraded 只在没有 verified/canonical 命中时输出：非 verified 命中不充数', async () => {
  const root = tmpWs();
  try {
    await addKnowledge(root, { rule: '草稿命中经验戊己', kind: 'fact', repos: ['repo-a'], status: 'draft', tags: ['d'] });
    const r = await retrieveKnowledge(root, { query: '经验戊己', repos: ['repo-a'], includeMemory: false, includeDraft: true });
    assert.ok(r.hits.some((h) => h.layer === 'private' && h.status === 'draft'));
    assert.equal(r.degraded, 'no-index-coverage');
    assert.ok(r.suggestions.length > 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('外搜来源 trust=unverified 经执行器验证后升级 observed', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, {
      rule: '外搜来源经验庚辛', kind: 'fact', repos: ['repo-a'], trust: 'unverified', tags: ['ext'],
    });
    const v = await verifyKnowledge(root, { id: item.id, command: OK_CMD });
    assert.equal(v.ok, true);
    assert.equal(v.item.trust, 'observed');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('公开知识发布边界：只能在 issue worktree 发布，主工作区/普通目录拒绝并指路 code_op dispatch', async () => {
  const root = tmpWs();
  const plain = mkdtempSync(join(tmpdir(), 'kb-plain-'));
  const main = resolve(root, '..', '..', '..');
  try {
    mkdirSync(join(plain, '.Concerto', 'memory'), { recursive: true });
    const { item } = await addKnowledge(root, {
      rule: '发布边界示例', kind: 'fact', repos: ['repo-a'], tags: ['boundary'],
    });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD });
    const built = buildPublicEntry((await readKnowledge(root)).items.find((x) => x.id === item.id), { repo: 'repo-a' });
    assert.equal(built.ok, true);

    for (const dir of [plain, main]) {
      const res = await writePublicEntry(dir, built.entry, { repo: 'repo-a' });
      assert.equal(res.ok, false);
      assert.ok(res.errors.some((e) => e.code === 'PUBLISH_REQUIRES_WORKTREE' && /code_op dispatch/.test(e.msg)));
    }
    const ok = await writePublicEntry(root, built.entry, { repo: 'repo-a' });
    assert.equal(ok.ok, true);

    const tool = buildMemoryTool({ workDir: () => main, isWsAuthorized: () => true });
    const pub = await tool.execute({ action: 'knowledge', knowledgeOp: 'publish', id: item.id, repo: 'repo-a' }, {});
    assert.match(String(pub.report), /PUBLISH_REQUIRES_WORKTREE/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(plain, { recursive: true, force: true });
  }
});

test('repo-kb 确定性 path 匹配口径统一：按仓库命中时不因 scope.folders 为空被丢', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, {
      rule: '路径确定性口径示例', kind: 'fact', repos: ['repo-a'], tags: ['pathmatch'],
      problem: { symptom: '无检索词命中的症状' },
    });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD });
    const built = buildPublicEntry((await readKnowledge(root)).items.find((x) => x.id === item.id), { repo: 'repo-a' });
    assert.equal((await writePublicEntry(root, built.entry, { repo: 'repo-a' })).ok, true);
    const r = await retrieveKnowledge(root, {
      query: '完全无关词xyz', repos: ['repo-a'], includeMemory: false, path: 'repo-a/lib/x.js',
    });
    assert.equal(r.hits.some((h) => h.layer === 'repo-kb' && h.id === item.id), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('reconcile 视图与发布共用：跨项目 scope、PR/commits、draft 状态 round-trip 不误报冲突', async () => {
  const root = tmpWs();
  try {
    // 1) 跨项目发布：scope.repos 并上目标仓库后对账不报冲突
    const { item: cross } = await addKnowledge(root, {
      rule: '跨项目发布对账示例', kind: 'problem', repos: ['repo-a'], tags: ['cross'],
      shareable: true, problem: { symptom: 's', rootCause: 'c', solution: 'sol' },
    });
    await verifyKnowledge(root, { id: cross.id, command: OK_CMD, cwd: root });
    const crossNow = (await readKnowledge(root)).items.find((x) => x.id === cross.id);
    const crossBuilt = buildPublicEntry(crossNow, { repo: 'repo-b', confirm: true });
    assert.equal(crossBuilt.ok, true);
    assert.deepEqual(crossBuilt.entry.scope.repos, ['repo-a', 'repo-b']);
    assert.equal((await writePublicEntry(root, crossBuilt.entry, { repo: 'repo-b', confirm: true })).ok, true);
    let rec = await reconcileMerged(root);
    assert.equal(rec.conflicts.length, 0, `跨项目条目不应误报冲突: ${JSON.stringify(rec.conflicts)}`);
    assert.equal((await readKnowledge(root)).items.some((x) => x.id === cross.id), false);

    // 2) 带 PR/commits 的公开条目：本地条目没有这些发布层字段也不报冲突
    const { item: prItem } = await addKnowledge(root, {
      rule: '带 PR 提交的公开条目对账', kind: 'problem', repos: ['repo-a'], tags: ['prmeta'],
      problem: { symptom: 's2', rootCause: 'c2', solution: 'sol2' },
    });
    await verifyKnowledge(root, { id: prItem.id, command: OK_CMD, cwd: root });
    const prNow = (await readKnowledge(root)).items.find((x) => x.id === prItem.id);
    const prBuilt = buildPublicEntry(prNow, { repo: 'repo-a' });
    const prEntry = { ...prBuilt.entry, PR: ['#42'], commits: ['abc123'] };
    assert.equal((await writePublicEntry(root, prEntry, { repo: 'repo-a' })).ok, true);
    rec = await reconcileMerged(root);
    assert.equal(rec.conflicts.length, 0, `PR/commits 条目不应误报冲突: ${JSON.stringify(rec.conflicts)}`);
    assert.equal(rec.projection.some((p) => p.id === prItem.id), true);

    // 3) 本地条目自身带 PR/commits：build 与 reconcile 视图同样保留
    const { item: ownPr } = await addKnowledge(root, {
      rule: '本地自带 PR 字段的条目', kind: 'fact', repos: ['repo-a'],
    });
    await verifyKnowledge(root, { id: ownPr.id, command: OK_CMD, cwd: root });
    const ownNow = { ...(await readKnowledge(root)).items.find((x) => x.id === ownPr.id), PR: ['#7'], commits: ['def456'] };
    const ownBuilt = buildPublicEntry(ownNow, { repo: 'repo-a' });
    assert.deepEqual(ownBuilt.entry.PR, ['#7']);
    assert.deepEqual(ownBuilt.entry.commits, ['def456']);

    // 4) 本地 draft 与公开 draft 同内容：不再强置 verified，hash 一致
    const { item: draftItem } = await addKnowledge(root, {
      rule: '草稿对账示例', kind: 'fact', repos: ['repo-a'], status: 'draft', tags: ['draftrec'],
    });
    const draftNow = (await readKnowledge(root)).items.find((x) => x.id === draftItem.id);
    const draftEntry = publicEntryViewForPublish(draftNow, 'repo-a');
    assert.equal(draftEntry.status, 'draft');
    assert.equal((await writePublicEntry(root, draftEntry, { repo: 'repo-a' })).ok, true);
    rec = await reconcileMerged(root);
    assert.equal(rec.conflicts.length, 0, `draft 同内容不应误报冲突: ${JSON.stringify(rec.conflicts)}`);
    assert.equal(rec.projection.some((p) => p.id === draftItem.id), true);
    assert.equal((await readKnowledge(root)).items.some((x) => x.id === draftItem.id), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('code_memory schema 声明 folders/level，检索过滤条件经工具层可达', async () => {
  const root = tmpWs();
  const tool = buildMemoryTool({ workDir: () => root, isWsAuthorized: () => true });
  try {
    const props = tool.parameters?.properties ?? {};
    assert.equal(tool.parameters?.additionalProperties, false);
    assert.equal(props.folders?.type, 'array');
    assert.ok(props.level, 'level 必须声明在 schema properties 里');

    const { item } = await addKnowledge(root, {
      rule: '目录层级过滤工具示例', kind: 'fact', repos: ['repo-a'], tags: ['schema'],
      scope: { folders: ['lib'] },
    });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD, cwd: root });
    let rt = await tool.execute({
      action: 'knowledge', knowledgeOp: 'retrieve', q: '目录层级过滤工具示例',
      repos: ['repo-a'], folders: ['lib'], level: 'repo',
    }, {});
    assert.ok(String(rt.report).includes(item.id), 'folders/level 透传后应命中');
    rt = await tool.execute({
      action: 'knowledge', knowledgeOp: 'retrieve', q: '目录层级过滤工具示例',
      repos: ['repo-a'], folders: ['web'],
    }, {});
    assert.equal(String(rt.report).includes(item.id), false, 'folders 不在作用域内不应命中');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('统一检索私有记忆层含历史单台账报告（.Concerto/issues 的 report）', async () => {
  const root = tmpWs();
  try {
    const main = resolve(root, '..', '..', '..');
    const issuesDir = join(main, '.Concerto', 'issues');
    mkdirSync(issuesDir, { recursive: true });
    writeFileSync(join(issuesDir, '42.json'), JSON.stringify({
      id: '42', title: '历史问题单标题', status: 'DONE',
      report: '根因：历史单报告里的独特线索 zeta-qx。',
    }));
    writeFileSync(join(issuesDir, '_meta.json'), JSON.stringify({ version: 1, seq: 42 }));

    let r = await retrieveKnowledge(root, { query: 'zeta-qx', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.layer === 'private-memory' && h.kind === 'issue'), false, 'includeMemory:false 不查历史单');

    r = await retrieveKnowledge(root, { query: 'zeta-qx', repos: ['repo-a'] });
    const hit = r.hits.find((h) => h.kind === 'issue');
    assert.ok(hit, `历史单报告应被检索到: ${JSON.stringify(r.hits)}`);
    assert.equal(hit.id, 'issue:42');
    assert.equal(hit.layer, 'private-memory');
    assert.ok(hit.title.includes('#42'));
    assert.ok(hit.preview.includes('zeta-qx'));

    // issue 确定性匹配：按单号直接命中历史单报告
    r = await retrieveKnowledge(root, { issue: '42', repos: ['repo-a'] });
    assert.equal(r.hits.some((h) => h.kind === 'issue' && h.id === 'issue:42'), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('脱敏：私网地址各段（10/192.168/172.16-31）都拦截并 redact', () => {
  for (const ip of ['10.0.0.5', '192.168.1.5', '172.16.5.9', '172.31.255.1']) {
    assert.ok(scanSensitive(`host ${ip} offline`).some((h) => h.kind === 'private-ip'), `${ip} 应命中 private-ip`);
    const red = previewSensitive(`host ${ip} offline`);
    assert.ok(red.includes('[REDACTED:private-ip]'), `${ip} 应被脱敏`);
    assert.equal(red.includes(ip), false, `${ip} 脱敏后不应残留任何片段: ${red}`);
    assert.equal(red, 'host [REDACTED:private-ip] offline');
  }
  assert.equal(scanSensitive('version 1.0.0.1 / host 8.8.8.8').some((h) => h.kind === 'private-ip'), false);
  assert.equal(scanSensitive('version 10.1.2 / build 172.15.0.1').some((h) => h.kind === 'private-ip'), false);
  assert.equal(redactSensitive('version 10.1.2'), 'version 10.1.2');
  assert.equal(scanSensitive('version 110.0.0.5 / build 10.0.0.5123').some((h) => h.kind === 'private-ip'), false);
});

test('发布路径复核 VerifyRecord：条目内容改动后 buildPublicEntry/writePublicEntry 均拒 TARGET_CHANGED', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, {
      rule: '发布绑定检查', kind: 'fact', repos: ['repo-a'], tags: ['pub-bind'],
    });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD, cwd: root });
    const verified = (await readKnowledge(root)).items.find((x) => x.id === item.id);
    assert.equal(buildPublicEntry(verified, { repo: 'repo-a', root }).ok, true);

    const store = await readKnowledge(root);
    store.items.find((x) => x.id === item.id).rule = '发布绑定检查（改过）';
    await writeStore(root, store);
    const changed = (await readKnowledge(root)).items.find((x) => x.id === item.id);
    const built = buildPublicEntry(changed, { repo: 'repo-a', root });
    assert.equal(built.ok, false);
    assert.ok(built.errors.some((e) => e.code === 'TARGET_CHANGED'), JSON.stringify(built.errors));

    // 用改前内容构造公开条目直接落盘：本地条目内容已变，同样拒
    const oldEntry = publicEntryViewForPublish(verified, 'repo-a');
    oldEntry.updatedAt = new Date().toISOString();
    const written = await writePublicEntry(root, oldEntry, { repo: 'repo-a' });
    assert.equal(written.ok, false);
    assert.ok(written.errors.some((e) => e.code === 'TARGET_CHANGED'), JSON.stringify(written.errors));
    assert.equal(existsSync(join(root, 'docs', 'knowledge', `${item.id}.md`)), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('空/空白 fingerprint 不算确定性选项：不绕过 query 过滤', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, {
      rule: '缓存预热策略甲', kind: 'fact', repos: ['repo-a'], tags: ['fpempty'],
    });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD, cwd: root });
    const built = buildPublicEntry((await readKnowledge(root)).items.find((x) => x.id === item.id), { repo: 'repo-a' });
    assert.equal((await writePublicEntry(root, built.entry, { repo: 'repo-a' })).ok, true);
    for (const fp of ['', '   ']) {
      const r = await retrieveKnowledge(root, { query: '完全无关词zzz', fingerprint: fp, repos: ['repo-a'], includeMemory: false });
      assert.equal(r.hits.some((h) => h.id === item.id), false, `空 fingerprint (${JSON.stringify(fp)}) 不应绕过 query 过滤`);
    }
    const miss = await retrieveKnowledge(root, { fingerprint: 'none-such', repos: ['repo-a'], includeMemory: false });
    assert.equal(miss.hits.some((h) => h.id === item.id), false, '非空 fingerprint 不匹配时也不应命中');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('VerifyRecord 绑定目标条目：无关记录被拒、内容改动失效；command cwd 必须落在工作区内', async () => {
  const root = tmpWs();
  const outside = mkdtempSync(join(tmpdir(), 'kb-outside-'));
  try {
    const { item: a } = await addKnowledge(root, { rule: '验证绑定条目甲', kind: 'fact', repos: ['repo-a'], tags: ['bind'] });
    const { item: b } = await addKnowledge(root, { rule: '验证绑定条目乙', kind: 'fact', repos: ['repo-a'], tags: ['bind'] });
    const ok = await verifyKnowledge(root, { id: a.id, command: OK_CMD, cwd: root });
    assert.equal(ok.ok, true);
    assert.equal(ok.record.targetId, a.id);
    assert.match(ok.record.targetHash, /^[a-f0-9]{16}$/);
    const aNow = (await readKnowledge(root)).items.find((x) => x.id === a.id);
    const bNow = (await readKnowledge(root)).items.find((x) => x.id === b.id);
    assert.equal(validateVerifyRefs(root, ok.item.verifyRefs, { id: a.id, hash: verifyTargetHash(aNow) }).ok, true);
    // 无关条目附上甲的记录 → 拒
    const cross = validateVerifyRefs(root, ok.item.verifyRefs, { id: b.id, hash: verifyTargetHash(bNow) });
    assert.equal(cross.ok, false);
    assert.match(cross.reason, /TARGET_MISMATCH/);
    // 直接篡改条目：乙挂甲的成功记录并自称 verified → 检索不召回
    const store = await readKnowledge(root);
    const bRec = store.items.find((x) => x.id === b.id);
    bRec.status = 'verified';
    bRec.verifyRefs = [ok.record.id];
    await writeStore(root, store);
    const r = await retrieveKnowledge(root, { query: '验证绑定条目乙', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.id === b.id), false);
    assert.ok((r.warnings ?? []).some((w) => w.code === 'missing-verify-record' && w.id === b.id));
    // 内容改动后旧记录失效
    const changed = { ...aNow, rule: '验证绑定条目甲（改过）' };
    const stale = validateVerifyRefs(root, aNow.verifyRefs, { id: a.id, hash: verifyTargetHash(changed) });
    assert.equal(stale.ok, false);
    assert.match(stale.reason, /TARGET_CHANGED/);
    // 环境改动（env / problem.env / scope.env）同样使旧记录失效
    const envAdded = await addKnowledge(root, {
      rule: '环境绑定验证条目', kind: 'fact', repos: ['repo-a'], tags: ['envbind'],
      env: { os: 'linux' }, problem: { symptom: 's', env: { os: 'linux' } },
      scope: { repos: ['repo-a'], env: { os: 'linux' } },
    });
    const envOk = await verifyKnowledge(root, { id: envAdded.item.id, command: OK_CMD, cwd: root });
    assert.equal(envOk.ok, true);
    const envNow = (await readKnowledge(root)).items.find((x) => x.id === envAdded.item.id);
    assert.equal(validateVerifyRefs(root, envOk.item.verifyRefs, { id: envNow.id, hash: verifyTargetHash(envNow) }).ok, true);
    const envVariants = [
      { ...envNow, env: { ...envNow.env, os: 'windows' } },
      { ...envNow, problem: { ...envNow.problem, env: { os: 'windows' } } },
      { ...envNow, scope: { ...envNow.scope, env: { os: 'windows' } } },
    ];
    for (const changedEnv of envVariants) {
      const res = validateVerifyRefs(root, envOk.item.verifyRefs, { id: envNow.id, hash: verifyTargetHash(changedEnv) });
      assert.equal(res.ok, false);
      assert.match(res.reason, /TARGET_CHANGED/);
    }
    // cwd 越界 → 拒且不写记录
    const beforeCount = readVerifyRecords(root).length;
    const out = await verifyKnowledge(root, { id: a.id, command: OK_CMD, cwd: outside });
    assert.equal(out.code, 'CWD_OUT_OF_ROOT');
    assert.equal(out.record, null);
    assert.equal(readVerifyRecords(root).length, beforeCount);
    // 工作区内的子目录可用
    const sub = join(root, 'sub');
    mkdirSync(sub, { recursive: true });
    const subOk = await verifyKnowledge(root, { id: a.id, command: OK_CMD, cwd: sub });
    assert.equal(subOk.ok, true);
    // 相对 cwd 按工作区 root 解析（不按 process.cwd()），越界同样拒
    const relOk = await verifyKnowledge(root, { id: a.id, command: OK_CMD, cwd: 'sub' });
    assert.equal(relOk.ok, true);
    const relOut = await verifyKnowledge(root, { id: a.id, command: OK_CMD, cwd: '../..' });
    assert.equal(relOut.code, 'CWD_OUT_OF_ROOT');
    assert.equal(relOut.record, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('addKnowledge 的 verified 校验绑定最终落盘 id：显式 id 不被偷换、合并条目按已有 id 校验', async () => {
  const root = tmpWs();
  try {
    const rec = runVerify(root, {
      command: OK_CMD, cwd: root,
      target: { id: 'k-pre', rule: '预验证显式 id 条目', kind: 'fact', repos: ['repo-a'], tags: ['idbind'] },
    });
    await assert.rejects(
      () => addKnowledge(root, {
        id: 'k-pre', rule: '预验证显式 id 条目', kind: 'fact', repos: ['repo-a'], tags: ['idbind'],
        status: 'verified', verifyRefs: [rec.id],
      }),
      (e) => e.code === 'VERIFY_REQUIRED' && /TARGET_MISMATCH/.test(e.message),
    );
    assert.equal((await readKnowledge(root)).items.some((x) => x.rule === '预验证显式 id 条目'), false);

    // 合并到已有条目：按已有条目 id 校验，有效记录保留
    const { item: first } = await addKnowledge(root, { rule: '合并校验已有 id 条目', kind: 'fact', repos: ['repo-a'], tags: ['mergeid'] });
    const v = await verifyKnowledge(root, { id: first.id, command: OK_CMD, cwd: root });
    assert.equal(v.ok, true);
    const again = await addKnowledge(root, {
      rule: '合并校验已有 id 条目', kind: 'fact', repos: ['repo-a'], tags: ['mergeid'],
      status: 'verified', verifyRefs: [v.record.id],
    });
    assert.equal(again.merged, true);
    assert.equal(again.item.id, first.id);
    assert.equal(validateVerifyRefs(root, again.item.verifyRefs, { id: again.item.id, hash: verifyTargetHash(again.item) }).ok, true);
    assert.equal((await readKnowledge(root)).items.filter((x) => x.rule === '合并校验已有 id 条目').length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('对账只认校验通过的公开条目：无效公开文件不删除/降级本地 verified 条目', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, {
      rule: '对账保护本地有效条目', kind: 'problem', repos: ['repo-a'], tags: ['reconcile'],
      problem: { symptom: 'x', rootCause: 'y', solution: 'z' },
    });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD, cwd: root });
    const itemNow = (await readKnowledge(root)).items.find((x) => x.id === item.id);
    const built = buildPublicEntry(itemNow, { repo: 'repo-a' });
    assert.equal(built.ok, true);
    const written = await writePublicEntry(root, built.entry, { repo: 'repo-a' });
    assert.equal(written.ok, true);
    // 篡改公开文件正文注入敏感样本 → 结构可读但校验失败
    const token = `ghp_${'B'.repeat(36)}`;
    writeFileSync(written.path, `${readFileSync(written.path, 'utf8')}\n泄漏 ${token}\n`);
    const kb = readPublicKB(root);
    assert.equal(kb.entries.length, 1);
    assert.equal(kb.entries[0].valid, false);
    assert.ok(kb.entries[0].errors.some((e) => e.code === 'SENSITIVE_CONTENT'));
    const rec = await reconcileMerged(root);
    assert.equal(rec.conflicts.length, 0);
    assert.deepEqual(rec.projection, []);
    assert.ok(rec.warnings.some((w) => w.code === 'SENSITIVE_CONTENT'));
    const local = (await readKnowledge(root)).items.find((x) => x.id === item.id);
    assert.ok(local, '无效公开条目不得移除本地 verified 条目');
    assert.equal(local.status, 'verified');
    assert.equal(local.conflict, undefined);
    const r = await retrieveKnowledge(root, { query: '对账保护本地有效条目', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.id === item.id && h.layer === 'private'), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('审校回归：reconcile 清掉本地条目后，改写公开条目复用旧 verifyRefs 被拒', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, {
      rule: '公开条目哈希绑定回归', kind: 'problem', repos: ['repo-a'], tags: ['kb'],
      problem: { symptom: 's', rootCause: 'c', solution: 'sol' },
    });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD, cwd: root });
    const itemNow = (await readKnowledge(root)).items.find((x) => x.id === item.id);
    const built = buildPublicEntry(itemNow, { repo: 'repo-a' });
    assert.equal(built.ok, true);
    const written = await writePublicEntry(root, built.entry, { repo: 'repo-a' });
    assert.equal(written.ok, true);

    await reconcileMerged(root);
    assert.equal((await readKnowledge(root)).items.some((x) => x.id === item.id), false);

    const forged = { ...built.entry, title: '改写后的内容', solution: '伪造解法', updatedAt: new Date().toISOString() };
    const res = await writePublicEntry(root, forged, { repo: 'repo-a' });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === 'TARGET_UNVERIFIABLE'));
    const kb = readPublicKB(root);
    assert.equal(kb.entries.find((x) => x.entry.id === item.id).entry.title, itemNow.rule, '原公开文件不得被改写');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('审校回归：合并改内容后旧 verifyRefs 清空且 verified 降级 stale', async () => {
  const root = tmpWs();
  try {
    const base = {
      rule: '合并改内容后旧验证失效', kind: 'problem', repos: ['repo-a'], tags: ['merge'],
      problem: { symptom: 's1', errorSignature: 'E1', rootCause: '旧根因', solution: '旧解法' },
    };
    const { item } = await addKnowledge(root, base);
    await verifyKnowledge(root, { id: item.id, command: OK_CMD, cwd: root });
    const verified = (await readKnowledge(root)).items.find((x) => x.id === item.id);
    assert.equal(verified.status, 'verified');
    assert.ok(Array.isArray(verified.verifyRefs) && verified.verifyRefs.length > 0);

    const merged = await addKnowledge(root, {
      ...base,
      problem: { symptom: 's1', errorSignature: 'E1', rootCause: '新根因', solution: '新解法' },
    });
    assert.equal(merged.merged, true);
    assert.equal(merged.item.status, 'stale');
    assert.equal(merged.item.verifyRefs, undefined);
    const after = (await readKnowledge(root)).items.find((x) => x.id === item.id);
    assert.equal(after.status, 'stale');
    assert.equal(after.verifyRefs, undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('审校回归：负结果作废按目标条目 repos 与 scope.repos 并集匹配', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, {
      rule: '缓存失效处理办法', kind: 'problem', repos: ['repo-b'], scope: { repos: ['repo-a'] }, tags: ['cache'],
    });
    const { item: neg } = await addNegativeKnowledge(root, {
      query: '缓存损坏 查不到', scope: { repos: ['repo-a'] }, evidence: '上次失败', ttlMs: 60000,
    });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD, cwd: root, query: '缓存损坏' });
    const after = (await readKnowledge(root)).items.find((x) => x.id === neg.id);
    assert.ok(Date.parse(after.negative.expiresAt) <= Date.now(), 'scope.repos 命中应作废旧负结果');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('审校回归：reviewAfter 过期在检索与注入都提醒并降级，不冒充覆盖', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, {
      rule: '复核过期条目不再注入', kind: 'fact', repos: ['repo-a'], tags: ['lib'],
      source: { issue: '1', role: 'worker', repo: 'repo-a' }, reviewAfter: '2020-01-01',
    });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD, cwd: root });
    const r = await retrieveKnowledge(root, { query: '复核过期条目不再注入', repos: ['repo-a'], includeMemory: false });
    assert.equal(r.hits.some((h) => h.id === item.id), false);
    assert.ok(r.warnings.some((w) => w.code === 'review-overdue' && w.id === item.id));
    const inj = await buildInjection(root, { role: 'worker', folders: ['lib'], repos: ['repo-a'] });
    assert.equal(inj.ids.includes(item.id), false);
    assert.ok(!inj.text.includes('复核过期条目不再注入'));

    const { item: fresh } = await addKnowledge(root, {
      rule: '复核未到期条目仍可注入', kind: 'fact', repos: ['repo-a'], tags: ['lib'],
      source: { issue: '2', role: 'worker', repo: 'repo-a' }, reviewAfter: '2099-01-01',
    });
    await verifyKnowledge(root, { id: fresh.id, command: OK_CMD, cwd: root });
    const r2 = await retrieveKnowledge(root, { query: '复核未到期条目仍可注入', repos: ['repo-a'], includeMemory: false });
    assert.equal(r2.hits.some((h) => h.id === fresh.id), true);
    const inj2 = await buildInjection(root, { role: 'worker', folders: ['lib'], repos: ['repo-a'] });
    assert.equal(inj2.ids.includes(fresh.id), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('审校回归4：副本 reconcile 被拒且不降级本地条目/不写主投影', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, { rule: '副本对账不得降级本地', kind: 'fact', repos: ['repo-a'] });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD, cwd: root });
    const main = mainOf(root);
    const rec = await reconcilePublicKB(root);
    assert.deepEqual(rec.projection, []);
    assert.deepEqual(rec.conflicts, []);
    assert.ok(rec.warnings.some((w) => w.code === 'RECONCILE_REQUIRES_MAIN_WORKTREE'));
    const local = (await readKnowledge(root)).items.find((x) => x.id === item.id);
    assert.equal(local?.status, 'verified');
    assert.equal(existsSync(projectionFile(main)), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('审校回归4：伪造公开条目内容被拒，合法发布层元数据可更新', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, {
      rule: '公开内容一致性', kind: 'problem', repos: ['repo-a'],
      problem: { symptom: 's', rootCause: 'c', solution: 'sol' },
    });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD, cwd: root });
    const now = (await readKnowledge(root)).items.find((x) => x.id === item.id);
    const built = buildPublicEntry(now, { repo: 'repo-a' });
    assert.equal(built.ok, true);
    assert.equal((await writePublicEntry(root, built.entry, { repo: 'repo-a' })).ok, true);

    const forged = { ...built.entry, title: '伪造标题', solution: '伪造解法' };
    const bad = await writePublicEntry(root, forged, { repo: 'repo-a' });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => e.code === 'TARGET_CHANGED'));
    const bodyForged = await writePublicEntry(root, built.entry, { repo: 'repo-a', body: '# 伪造正文\n' });
    assert.equal(bodyForged.ok, false);
    assert.ok(bodyForged.errors.some((e) => e.code === 'TARGET_CHANGED'));

    const meta = { ...built.entry, updatedAt: '2027-01-01T00:00:00.000Z', PR: ['#9'], commits: ['abc123'] };
    const good = await writePublicEntry(root, meta, { repo: 'repo-a' });
    assert.equal(good.ok, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('审校回归4：verify-runner ..cache 路径、并发删除、失败路径漂移', async () => {
  const root = tmpWs();
  try {
    const { item: cacheItem } = await addKnowledge(root, { rule: '..cache 目录可用', kind: 'fact', repos: ['repo-a'] });
    mkdirSync(join(root, '..cache'), { recursive: true });
    const cacheOk = await verifyKnowledge(root, { id: cacheItem.id, command: OK_CMD, cwd: '..cache' });
    assert.equal(cacheOk.ok, true);

    const storePath = join(mainOf(root), '.Concerto', 'memory', 'knowledge.json');
    const { item: delItem } = await addKnowledge(root, { rule: '并发删除目标', kind: 'fact', repos: ['repo-a'] });
    writeFileSync(join(root, 'del-item.cjs'),
      `const fs=require('fs');const p=${JSON.stringify(storePath)};const s=JSON.parse(fs.readFileSync(p,'utf8'));s.items=s.items.filter(x=>x.id!==${JSON.stringify(delItem.id)});fs.writeFileSync(p,JSON.stringify(s));`);
    const deleted = await verifyKnowledge(root, { id: delItem.id, command: `${NODE} del-item.cjs`, cwd: root });
    assert.equal(deleted.ok, false);
    assert.equal(deleted.code, 'KNOWLEDGE_NOT_FOUND');

    const { item: driftItem } = await addKnowledge(root, { rule: '失败并发漂移目标', kind: 'fact', repos: ['repo-a'] });
    writeFileSync(join(root, 'drift-fail.cjs'),
      `const fs=require('fs');const p=${JSON.stringify(storePath)};const s=JSON.parse(fs.readFileSync(p,'utf8'));const it=s.items.find(x=>x.id===${JSON.stringify(driftItem.id)});it.rule+=' 并发改';fs.writeFileSync(p,JSON.stringify(s));process.exit(3);`);
    const drift = await verifyKnowledge(root, { id: driftItem.id, command: `${NODE} drift-fail.cjs`, cwd: root });
    assert.equal(drift.ok, false);
    assert.equal(drift.code, 'TARGET_CHANGED');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('审校回归4：负结果 folders 作用域作废、注入候选上限、合并后重新校验', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, {
      rule: '作用域文件夹关联条目', kind: 'fact', repos: ['repo-a'], scope: { folders: ['lib'] }, tags: ['other'],
    });
    const { item: neg } = await addNegativeKnowledge(root, {
      query: '缓存失效', scope: { repos: ['repo-a'], folders: ['lib'] }, evidence: 'e', ttlMs: 60000,
    });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD, cwd: root, query: '缓存失效' });
    const negAfter = (await readKnowledge(root)).items.find((x) => x.id === neg.id);
    assert.ok(Date.parse(negAfter.negative.expiresAt) <= Date.now(), 'folders 命中应作废旧负结果');
  } finally { rmSync(root, { recursive: true, force: true }); }

  const capRoot = tmpWs();
  try {
    const store = await readKnowledge(capRoot);
    for (let i = 0; i < 50; i += 1) {
      store.items.push({
        id: `k-inv-${i}`, rule: `无记录候选 ${i}`, detail: '', tags: ['lib'], repos: ['repo-a'],
        source: [{ issue: String(i), role: 'worker', repo: 'repo-a' }], hits: 1000 - i,
        status: 'verified', verifyRefs: ['v-missing'], createdAt: new Date().toISOString(),
      });
    }
    await writeStore(capRoot, store);
    const { item: active } = await addKnowledge(capRoot, {
      rule: '候补有效条目', kind: 'fact', repos: ['repo-a'], tags: ['lib'],
      source: { issue: '99', role: 'worker', repo: 'repo-a' },
    });
    const inj = await buildInjection(capRoot, { role: 'worker', folders: ['lib'], repos: ['repo-a'] });
    assert.equal(inj.ids.includes(active.id), false, '候选上限后的条目不应被加载');
    assert.equal(inj.ids.length, 0);
  } finally { rmSync(capRoot, { recursive: true, force: true }); }

  const mergeRoot = tmpWs();
  try {
    const base = {
      rule: '合并后需按最终内容复验', kind: 'problem', repos: ['repo-a'],
      problem: { symptom: 's1', rootCause: '旧根因', solution: '旧解法' },
    };
    const { item } = await addKnowledge(mergeRoot, base);
    const v = await verifyKnowledge(mergeRoot, { id: item.id, command: OK_CMD, cwd: mergeRoot });
    await assert.rejects(
      () => addKnowledge(mergeRoot, {
        ...base, status: 'verified', verifyRefs: [v.record.id],
        problem: { symptom: 's1', rootCause: '新根因', solution: '新解法' },
      }),
      /VERIFY_REQUIRED|TARGET_CHANGED/,
    );
  } finally { rmSync(mergeRoot, { recursive: true, force: true }); }
});

test('#331 外部 fetcher：默认收紧 scheme/host、超时中断、响应大小上限、不跟随重定向', async () => {
  // 默认收紧：http 与未列入白名单的 host 都不调用 fetchImpl
  let calls = 0;
  const strict = createExternalFetcher({
    fetchImpl: async () => { calls += 1; return { ok: true, headers: new Headers(), text: async () => '[]' }; },
  });
  const blocked = await strict({ query: 'x', targets: ['http://example.test/a', 'https://example.test/a'] });
  assert.deepEqual(blocked, []);
  assert.equal(calls, 0);

  // 白名单 + https：正常 GET，query 落 q 参数，重定向直接报错（不跟随）
  let seenUrl = '';
  let seenInit = null;
  const allowed = createExternalFetcher({
    allowedHosts: ['example.test'],
    fetchImpl: async (url, init) => {
      seenUrl = String(url);
      seenInit = init;
      return { ok: true, headers: new Headers(), text: async () => JSON.stringify([{ title: 't', url: 'u', snippet: 's' }]) };
    },
  });
  const ok = await allowed({ query: 'abc', targets: ['https://example.test/search'] });
  assert.equal(ok.length, 1);
  assert.ok(seenUrl.startsWith('https://example.test/search'));
  assert.ok(seenUrl.includes('q=abc'));
  assert.equal(seenInit.method, 'GET');
  assert.equal(seenInit.redirect, 'error');
  assert.ok(seenInit.signal);

  // 超时：慢端点被 abort，不长期挂起
  const slow = createExternalFetcher({
    timeoutMs: 30, allowedHosts: ['example.test'],
    fetchImpl: (url, init) => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')));
    }),
  });
  const t0 = Date.now();
  assert.deepEqual(await slow({ query: 'x', targets: ['https://example.test/slow'] }), []);
  assert.ok(Date.now() - t0 < 2000);

  // 响应大小上限：整体响应（text）超限被丢弃
  const huge = createExternalFetcher({
    maxBytes: 16, allowedHosts: ['example.test'],
    fetchImpl: async () => ({ ok: true, headers: new Headers(), text: async () => 'x'.repeat(1000) }),
  });
  assert.deepEqual(await huge({ query: 'x', targets: ['https://example.test/big'] }), []);

  // 流式响应：累计超限后中止读取，不把大响应整体读进内存
  let canceled = 0;
  const streamed = createExternalFetcher({
    maxBytes: 32, allowedHosts: ['example.test'],
    fetchImpl: async () => ({
      ok: true,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: async () => ({ done: false, value: new Uint8Array(64) }),
          cancel: async () => { canceled += 1; },
          releaseLock: () => {},
        }),
      },
    }),
  });
  assert.deepEqual(await streamed({ query: 'x', targets: ['https://example.test/stream'] }), []);
  assert.equal(canceled, 1);

  // 未 approved 仍不联网（权限闸先于 fetcher）
  const ext = await externalSearch({ query: 'x', targets: ['https://example.test/search'], approved: false, fetcher: allowed });
  assert.equal(ext.executed, false);
  assert.equal(ext.reason, 'NOT_AUTHORIZED');
});

test('#331 负结果匹配：单字/无关子串不误命中，词集重合才排除', async () => {
  const root = tmpWs();
  try {
    await addNegativeKnowledge(root, { query: '数据库迁移失败', scope: { repos: ['repo-a'] }, evidence: 'x', ttlMs: 60000 });
    const short = await retrieveKnowledge(root, { query: '数', repos: ['repo-a'], includeMemory: false });
    assert.equal(short.excluded, false, '单字 query 不应命中无关旧负缓存');
    const partial = await retrieveKnowledge(root, { query: '据迁', repos: ['repo-a'], includeMemory: false });
    assert.equal(partial.excluded, false, '跨词边界子串不应命中');
    const hit = await retrieveKnowledge(root, { query: '数据库迁移失败 怎么办', repos: ['repo-a'], includeMemory: false });
    assert.equal(hit.excluded, true, '词集重合应命中');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('#331 公开库读入：frontmatter id 与文件名不一致/重复 id 判无效，不参与对账', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, {
      rule: '公开条目文件名校验', kind: 'problem', repos: ['repo-a'], tags: ['kbfile'],
      problem: { symptom: 's', rootCause: 'c', solution: 'sol' },
    });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD });
    const itemNow = (await readKnowledge(root)).items.find((x) => x.id === item.id);
    const built = buildPublicEntry(itemNow, { repo: 'repo-a' });
    const written = await writePublicEntry(root, built.entry, { repo: 'repo-a' });
    assert.equal(written.ok, true);

    // 文件名与 id 不一致（错名文件声明了另一个 id）
    const dir = join(root, 'docs', 'knowledge');
    const other = { ...built.entry, id: 'other-entry-id' };
    writeFileSync(join(dir, 'wrong-name.md'), `---\n${JSON.stringify(other, null, 2)}\n---\n\nbody\n`);
    let kb = readPublicKB(root);
    const mismatch = kb.entries.find((x) => x.path.endsWith('wrong-name.md'));
    assert.equal(mismatch.valid, false);
    assert.ok(mismatch.errors.some((e) => e.code === 'ID_FILENAME_MISMATCH'));
    assert.ok(kb.errors.some((e) => e.code === 'ID_FILENAME_MISMATCH'));
    assert.equal(kb.entries.find((x) => x.entry.id === item.id).valid, true);
    let rec = await reconcileMerged(root);
    assert.deepEqual(rec.projection, [{ id: item.id, hash: written.hash }]);

    // 重复 id（两个文件声明同一个 id）：两份都判无效，不静默遮蔽
    rmSync(join(dir, 'wrong-name.md'));
    const dupEntry = { ...built.entry, id: 'dup-id-x' };
    writeFileSync(join(dir, 'dup-id-x.md'), `---\n${JSON.stringify(dupEntry, null, 2)}\n---\n\nbody\n`);
    writeFileSync(join(dir, 'dup-id-x-copy.md'), `---\n${JSON.stringify(dupEntry, null, 2)}\n---\n\nbody\n`);
    kb = readPublicKB(root);
    const dups = kb.entries.filter((x) => x.entry.id === 'dup-id-x');
    assert.equal(dups.length, 2);
    assert.ok(dups.every((x) => x.valid === false));
    assert.ok(dups.some((x) => x.errors.some((e) => e.code === 'DUPLICATE_ID')));
    rec = await reconcileMerged(root);
    assert.deepEqual(rec.projection, [{ id: item.id, hash: written.hash }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('#331 对账投影写入在写锁内：锁外并发合入的公开条目不被旧快照覆盖', async () => {
  const root = tmpWs();
  try {
    const { item } = await addKnowledge(root, {
      rule: '对账锁内读公开库', kind: 'problem', repos: ['repo-a'], tags: ['kblock'],
      problem: { symptom: 's', rootCause: 'c', solution: 'sol' },
    });
    await verifyKnowledge(root, { id: item.id, command: OK_CMD });
    const itemNow = (await readKnowledge(root)).items.find((x) => x.id === item.id);
    const built = buildPublicEntry(itemNow, { repo: 'repo-a' });
    const written = await writePublicEntry(root, built.entry, { repo: 'repo-a' });
    assert.equal(written.ok, true);

    const main = mainOf(root);
    const lockPath = `${knowledgeFilePath(main)}.lock`;
    let release;
    const held = withFileLock(lockPath, () => new Promise((r) => { release = r; }), { budgetMs: 5000 });
    while (!release) await new Promise((r) => setTimeout(r, 5));
    // 持锁期间启动对账（公开库此时为空）；随后在锁内合入公开条目
    const pending = reconcilePublicKB(main);
    await new Promise((r) => setTimeout(r, 30));
    mkdirSync(join(main, 'docs', 'knowledge'), { recursive: true });
    copyFileSync(written.path, join(main, 'docs', 'knowledge', `${item.id}.md`));
    release();
    await held;
    const rec = await pending;
    assert.deepEqual(rec.projection, [{ id: item.id, hash: written.hash }],
      '对账必须在锁内读取公开库，不能拿锁外旧快照写投影');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('#331 addKnowledge verified 合并：未改内容省略旧 verifyRefs 仍保持 verified；改内容须重验', async () => {
  const root = tmpWs();
  try {
    const base = {
      rule: '合并 verified 契约条目', kind: 'problem', repos: ['repo-a'], tags: ['mergecontract'],
      problem: { symptom: 's', rootCause: 'c', solution: 'sol' },
    };
    const { item } = await addKnowledge(root, base);
    const v = await verifyKnowledge(root, { id: item.id, command: OK_CMD, cwd: root });
    assert.equal(v.ok, true);

    // 重提交同内容 + status verified，不回传旧 refs → 复用条目既有有效记录
    const resubmit = await addKnowledge(root, { ...base, status: 'verified' });
    assert.equal(resubmit.merged, true);
    assert.equal(resubmit.item.status, 'verified');
    assert.ok(resubmit.item.verifyRefs.includes(v.record.id));
    const back = (await readKnowledge(root)).items.find((x) => x.id === item.id);
    assert.equal(back.status, 'verified');

    // 改内容仍须重验（旧 refs 不绑定最终内容）
    await assert.rejects(
      () => addKnowledge(root, {
        ...base, status: 'verified',
        problem: { symptom: 's2', rootCause: 'c2', solution: 'sol2' },
      }),
      (e) => e.code === 'VERIFY_REQUIRED',
    );
    // 伪造 refs 不落库：既有有效记录仍支撑未改内容，伪造项被过滤掉
    const forgedTry = await addKnowledge(root, { ...base, status: 'verified', verifyRefs: ['v-forged'] });
    assert.equal(forgedTry.merged, true);
    assert.equal(forgedTry.item.verifyRefs.includes('v-forged'), false);
    assert.ok(forgedTry.item.verifyRefs.every((id) => id === v.record.id));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
