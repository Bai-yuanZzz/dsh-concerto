/**
 * concerto / concerto-knowledge
 *
 * 两件事，别混：
 *   1. 知识层（issue #22）：`<repo>/.Concerto/memory/knowledge.json` 的唯一读写口。
 *      经验条目化、可去重、可计数、可降级；派单时按相关性注入 top-5。
 *   2. 旧的知识物化（materializeKnowledge）：把工作区记忆 + 规则写进副本，任务书只留路径。
 *      S1 记忆层落地后由注入取代，本单先保留（dispatch 仍在用，删它要连注入一起改）。
 *
 * #116：按职责拆成 schema / blame / store / audit 四个模块，本文件只剩 barrel 与自跑 demo。
 */
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  KNOWLEDGE_DIR, KNOWLEDGE_FILE, materializeKnowledge, KNOWLEDGE_SCHEMA, STALE_DAYS,
  TAG_JACCARD, TEXT_JACCARD, knowledgeFilePath,
} from './concerto-knowledge-base.js';
import {
  BLAME_ROLES, BLAME_STAGES, BLAME_SOURCES, BLAME_IMPLIED_BY_ROLE, CODE_KIND, BLAME_TABLE,
  signalFromIssue, blameFromSignal,
} from './concerto-knowledge-blame.js';
import {
  readKnowledge, tokenSet, addKnowledge, bumpUsed, writeStore, isReviewOverdue,
  knowledgeContentHash, SOURCE_DISPLAY_MAX, KNOWLEDGE_STATUSES, PROMOTION_ACTIVE_STATES,
  KNOWLEDGE_KINDS, KNOWLEDGE_LEVELS, KNOWLEDGE_TRUST,
  markAutoBudgetCandidate, clearAutoBudgetCandidate, blockedCandidates,
  retirePromotionForIssue,
  AUTO_BUDGET_REASON, AUTO_BUDGET_TTL_MS, AUTO_BUDGET_MAX,
} from './concerto-knowledge-store.js';
import {
  listKnowledge, archiveStale, auditKnowledge, promotionCandidates, promotionExclusion,
  hardeningCandidates, recurrenceOf, PROMOTE_MIN, PROMOTION_LIMIT,
} from './concerto-knowledge-audit.js';
import {
  runVerify, verifyKnowledge,
} from './concerto-verify-runner.js';
import {
  VERIFY_RUNNER_ID, readVerifyRecords, verifyRecordById, validateVerifyRefs, verifyTargetHash,
} from './concerto-verify-records.js';
import {
  retrieveKnowledge, recordKnowledgeFeedback, addNegativeKnowledge, externalSearch,
  createExternalFetcher, EXTERNAL_FETCH_DEFAULTS,
  NEGATIVE_TTL_MS, SEARCH_LAYER_ORDER, defaultRepoName,
} from './concerto-knowledge-loop.js';
import {
  writePublicEntry, readPublicKB, validatePublicEntry, buildPublicEntry, reconcilePublicKB,
  readKBProjection, previewSensitive, scanSensitive, redactSensitive, hashPublicEntry,
  PUBLIC_TYPES, PUBLIC_STATUSES, PUBLIC_KB_DIR, ADR_DIR,
} from './concerto-public-kb.js';

export {
  KNOWLEDGE_DIR, KNOWLEDGE_FILE, materializeKnowledge, KNOWLEDGE_SCHEMA, STALE_DAYS,
  TAG_JACCARD, TEXT_JACCARD, knowledgeFilePath,
  BLAME_ROLES, BLAME_STAGES, BLAME_SOURCES, BLAME_IMPLIED_BY_ROLE, CODE_KIND, BLAME_TABLE,
  signalFromIssue, blameFromSignal,
  readKnowledge, tokenSet, addKnowledge, bumpUsed, writeStore, isReviewOverdue, recurrenceOf, PROMOTE_MIN,
  knowledgeContentHash, SOURCE_DISPLAY_MAX, KNOWLEDGE_STATUSES, PROMOTION_ACTIVE_STATES,
  KNOWLEDGE_KINDS, KNOWLEDGE_LEVELS, KNOWLEDGE_TRUST,
  listKnowledge, archiveStale, auditKnowledge, promotionCandidates,
  promotionExclusion, hardeningCandidates, PROMOTION_LIMIT,
  markAutoBudgetCandidate, clearAutoBudgetCandidate, blockedCandidates,
  retirePromotionForIssue,
  AUTO_BUDGET_REASON, AUTO_BUDGET_TTL_MS, AUTO_BUDGET_MAX,
  runVerify, verifyKnowledge,
  VERIFY_RUNNER_ID, readVerifyRecords, verifyRecordById, validateVerifyRefs, verifyTargetHash,
  retrieveKnowledge, recordKnowledgeFeedback, addNegativeKnowledge, externalSearch,
  createExternalFetcher, EXTERNAL_FETCH_DEFAULTS,
  NEGATIVE_TTL_MS, SEARCH_LAYER_ORDER, defaultRepoName,
  writePublicEntry, readPublicKB, validatePublicEntry, buildPublicEntry, reconcilePublicKB,
  readKBProjection, previewSensitive, scanSensitive, redactSensitive, hashPublicEntry,
  PUBLIC_TYPES, PUBLIC_STATUSES, PUBLIC_KB_DIR, ADR_DIR,
};

if (process.argv[1]?.endsWith('concerto-knowledge.js')) {
  const { mkdtempSync, mkdirSync: mkd, writeFileSync: wf, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const assert = (await import('node:assert')).default;

  const root = mkdtempSync(join(tmpdir(), 'cs-kn-'));
  const wt = join(root, 'wt');
  mkd(wt, { recursive: true });

  // 什么都没有 → 不建目录、不给指针（别让任务书里挂个空指针）。
  const none = await materializeKnowledge({ worktree: wt, repoRoot: root });
  assert.equal(none.ok, false);
  assert.equal(none.pointer, '');
  assert.equal(none.error, '', '「没东西可写」不是写失败');
  assert.equal(existsSync(none.dir), false);

  // 有记忆 + 有规则 → 两个文件都落盘，指针里给绝对路径。
  mkd(join(root, '.Concerto', 'memory'), { recursive: true });
  wf(join(root, '.Concerto', 'memory', 'workspace.md'), '构建：pnpm build\n', 'utf8');
  wf(join(root, '.Concerto', 'memory', 'rules.json'), JSON.stringify({
    version: 1,
    rules: [{ id: 'r1', text: '禁止 as any', scope: { kind: 'all' }, at: new Date().toISOString() }],
  }), 'utf8');

  const got = await materializeKnowledge({ worktree: wt, repoRoot: root, role: 'worker' });
  assert.equal(got.ok, true);
  assert.equal(got.error, '');
  assert.equal(got.files.length, 2);
  assert.ok(got.pointer.includes('pnpm build') === false, '指针只给路径，不把正文顶进提示词');
  assert.ok(got.pointer.includes(join(wt, '.Concerto', 'knowledge', 'memory.md')));
  assert.ok(got.pointer.includes(join(wt, '.Concerto', 'knowledge', 'rules.md')));
  assert.equal(existsSync(join(wt, '.Concerto', 'knowledge', 'rules.md')), true);

  // 规则文件坏掉不该挡住派单：记忆那份照写。
  wf(join(root, '.Concerto', 'memory', 'rules.json'), '{ 坏 json', 'utf8');
  const partial = await materializeKnowledge({ worktree: wt, repoRoot: root });
  assert.equal(partial.ok, true);
  assert.equal(partial.files.length, 1);

  // 写失败不许装成空包（#207）：把 knowledge 目录占成文件 → mkdir 失败 →
  // ok:false + error 带落点，而不是「看起来像没有知识」。
  const wt2 = join(root, 'wt2');
  mkd(wt2, { recursive: true });
  wf(join(wt2, '.Concerto'), '', 'utf8'); // 父路径是文件 → mkdir('.Concerto/knowledge') 必失败
  const failed = await materializeKnowledge({ worktree: wt2, repoRoot: root });
  assert.equal(failed.ok, false);
  assert.ok(failed.error.includes(join(wt2, '.Concerto', 'knowledge')), `error 要带落点，got ${failed.error}`);
  assert.equal(failed.pointer, '');

  // ---- 知识库自测 ----
  const kroot = mkdtempSync(join(tmpdir(), 'cs-kb-'));
  const arm = { rule: '合并前先看上游有没有同路径改动', tags: ['lib', 'merge'], repos: ['lib'] };
  const one = await addKnowledge(kroot, arm);
  assert.equal(one.merged, false);
  assert.match(one.item.id, /^k-[0-9a-f]{6}$/);

  // 同义（repos 同、tags 同、词集重合 ≥0.8）→ 不新增、hits=1。
  const two = await addKnowledge(kroot, { ...arm, source: { issue: '22', role: 'worker' } });
  assert.equal(two.merged, true);
  assert.equal(two.item.hits, 1);
  assert.equal((await listKnowledge(kroot)).items.length, 1);

  // 同义但不同 repo → 两条。
  await addKnowledge(kroot, { ...arm, repos: ['web'] });
  assert.equal((await listKnowledge(kroot)).items.length, 2);

  // 同 repo 同 tags 但不同规则 → 不合并（防止同文件夹的坑全揉成一条）。
  await addKnowledge(kroot, { rule: '前端构建产物要在主干跑 build:web', tags: ['lib', 'merge'], repos: ['lib'] });
  assert.equal((await listKnowledge(kroot)).items.length, 3);

  // 仓库维度（#33）：同文件夹名不同仓库的条目按 repo 分开；repos 为空的旧条目按「通用」保留。
  const k2 = mkdtempSync(join(tmpdir(), 'cs-kb-repo-'));
  await addKnowledge(k2, { rule: '无仓库经验（旧条目）', tags: ['lib'], repos: [] });
  await addKnowledge(k2, { rule: 'A 仓经验', tags: ['lib'], repos: ['repo-a'] });
  await addKnowledge(k2, { rule: 'B 仓经验', tags: ['lib'], repos: ['repo-b'] });
  const aOnly = (await listKnowledge(k2, { repos: ['repo-a'] })).items.map((i) => i.rule);
  assert.equal(aOnly.length, 2, `A 仓看到 通用+A，got ${JSON.stringify(aOnly)}`);
  assert.ok(!aOnly.includes('B 仓经验'), 'B 仓条目不注入 A 仓');
  assert.equal((await listKnowledge(k2, { repos: ['nope'] })).items.length, 1, '通用条目不会被 repo 过滤清空');
  assert.equal((await listKnowledge(k2, { repos: ['REPO-B'] })).items.length, 2, 'repo 匹配大小写不敏感');

  // 过滤与降级。
  assert.equal((await listKnowledge(kroot, { tags: ['merge'] })).items.length, 3);
  // 角色维度读 source[].role；tags 与 roles 各是一道独立的闸（AND，都是收窄）。
  assert.equal((await listKnowledge(kroot, { roles: ['worker'] })).items.length, 1);
  assert.equal((await listKnowledge(kroot, { tags: ['merge'], roles: ['worker'] })).items.length, 1);
  assert.equal((await listKnowledge(kroot, { tags: ['nope'], roles: ['worker'] })).items.length, 0);
  assert.equal((await listKnowledge(kroot, { tags: ['nope'], roles: ['reviewer'] })).items.length, 0);
  await bumpUsed(kroot, [one.item.id]);
  assert.equal((await listKnowledge(kroot, { status: 'active' })).items[0].hits >= 1, true);
  // 排序按 hits 降序，不是插入序。
  assert.equal((await listKnowledge(kroot, { limit: 1 })).items[0].id, one.item.id);
  assert.equal(await archiveStale(kroot, 0), 3);
  assert.equal((await listKnowledge(kroot, { status: 'active' })).items.length, 0);

  // 坏 JSON：备份 .bad.<ts>，不抛错。
  // 先验 top-5：插入序第 7 条 hits 最高，必须挤进前 5（老经验不能永久占位）。
  const troot = mkdtempSync(join(tmpdir(), 'cs-top-'));
  // 词集互不相交，免得被去重判据并成一条。
  const words = ['alpha bravo', 'charlie delta', 'echo foxtrot', 'golf hotel', 'india juliet', 'kilo lima', 'mike november'];
  for (const w of words) {
    await addKnowledge(troot, { rule: w, tags: ['lib'], repos: ['lib'] });
  }
  const all = (await listKnowledge(troot)).items;
  assert.equal(all.length, 7);
  // 插入序第 7 条被用了 5 次 —— 它必须挤进 top-5（老经验不能永久占位）。
  for (let i = 0; i < 5; i += 1) await bumpUsed(troot, [all[6].id]);
  const top5 = (await listKnowledge(troot, { status: 'active', limit: 5 })).items;
  assert.equal(top5.length, 5);
  assert.equal(top5[0].hits, 5);
  assert.equal(top5[0].id, all[6].id, 'hits 最高的第 7 条必须进前 5');
  const kfile = knowledgeFilePath(kroot);
  wf(kfile, '{"version":1,"items":[', 'utf8');
  const broken = await listKnowledge(kroot);
  assert.equal(broken.corrupt, true);
  assert.equal(broken.items.length, 0);
  const { readdirSync: rdd } = await import('node:fs');
  const bads = rdd(join(kroot, '.Concerto', 'memory')).filter((f) => f.includes('.bad.'));
  assert.ok(bads.length >= 1);
  // 同一份坏内容读三次只该留一份备份（原来每读一次堆一个）。
  await listKnowledge(kroot);
  await listKnowledge(kroot);
  assert.equal(rdd(join(kroot, '.Concerto', 'memory')).filter((f) => f.includes('.bad.')).length, bads.length);

  // 多仓工作区：从子目录传入也必须落在工作区那一份 knowledge.json 上，
  // 否则写侧（memRoot）与读侧（仓目录）各算一份，repos 闸永远读到空库。
  const sub = join(kroot, 'repos', 'app-a');
  mkdirSync(sub, { recursive: true });
  assert.equal(knowledgeFilePath(sub), knowledgeFilePath(kroot), '子目录必须向上解析到工作区 .Concerto');

  console.log('concerto-knowledge: demo OK');
}
