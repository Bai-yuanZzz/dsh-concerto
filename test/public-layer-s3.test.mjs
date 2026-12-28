// #337：S3 公开层接线验收用例（设计稿 §7 H3/H5/H7 + §4.3 hash 版本分派 + §8 S3 出口）。
// 真 git 仓 + 真 worktree：canonical 读合并提交快照，主工作树脏改不污染。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import {
  buildPublicEntry,
  canonicalPublicEntry,
  hashText,
  hashPublicEntry,
  hashVersionOf,
  publicEntryViewForPublish,
  reconcilePublicKB,
  readKBProjection,
  readPublicKB,
  validatePublicEntry,
  writePublicEntry,
} from '../lib/concerto-public-kb.js';
import { entryHashV2, parseEntry, stringifyEntry } from '../lib/concerto-entry-codec.js';
import { addKnowledge, readKnowledge, writeStore } from '../lib/concerto-knowledge-store.js';
import { retrieveKnowledge } from '../lib/concerto-knowledge-loop.js';

const GIT_STDIO = ['ignore', 'pipe', 'pipe'];

function gitIn(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: GIT_STDIO });
}

function commitAll(dir, message) {
  gitIn(dir, 'add', '-A');
  gitIn(dir, 'commit', '-q', '-m', message);
}

/** 真 git 仓：main 基线 + `.Concerto/worktrees/issue-337` 副本。 */
function makeRepo(t) {
  const main = mkdtempSync(join(tmpdir(), 's3-public-'));
  t.after(() => { try { rmSync(main, { recursive: true, force: true }); } catch { /* Windows 句柄延迟 */ } });
  gitIn(main, 'init', '-q', '-b', 'main');
  gitIn(main, 'config', 'user.name', 't');
  gitIn(main, 'config', 'user.email', 't@local');
  gitIn(main, 'config', 'commit.gpgsign', 'false');
  mkdirSync(join(main, '.Concerto', 'memory'), { recursive: true });
  mkdirSync(join(main, 'docs', 'knowledge'), { recursive: true });
  writeFileSync(join(main, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(main, 'docs', 'knowledge', 'README.md'), '# docs/knowledge\n');
  commitAll(main, 'base');
  const wt = join(main, '.Concerto', 'worktrees', 'issue-337');
  gitIn(main, 'worktree', 'add', '-q', '-b', 'issue-337', wt);
  return { main, wt };
}

/** 合并 wt 分支回 main（保留提交历史，canonical 读 main HEAD 快照）。 */
function mergeWt(main, message = 'merge issue-337') {
  gitIn(main, 'merge', '--no-ff', '-q', '-m', message, 'issue-337');
}

function v2Entry(id, over = {}) {
  return {
    formatVersion: 2,
    id,
    type: 'problem',
    level: 'repo',
    status: 'draft',
    title: `标题 ${id}`,
    symptoms: ['关键词'],
    gate: '',
    nongate: '',
    trust: 'observed',
    scopeRepos: ['repo-a'],
    scopeFolders: [],
    scopeRoles: [],
    scopeEnv: '',
    fingerprintGateId: '',
    fingerprintErrorCode: '',
    fingerprintPathClass: '',
    fingerprintCommandClass: '',
    fingerprintErrorSignature: '',
    fingerprintText: '',
    cause: '根因',
    solution: '解法',
    verifyRefs: [],
    adrRefs: [],
    sourceIssues: [],
    supersedes: [],
    supersededBy: [],
    PR: [],
    commits: [],
    tags: [],
    owner: '',
    shareable: false,
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    reviewAfter: '',
    ...over,
  };
}

function legacyEntry(id, over = {}) {
  return canonicalPublicEntry({
    id,
    type: 'problem',
    status: 'draft',
    title: `旧条目 ${id}`,
    scope: { repos: ['repo-a'] },
    cause: '旧根因',
    solution: '旧解法',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...over,
  });
}

function legacyFile(entry, body = '旧正文\n') {
  return `---\n${JSON.stringify(entry, null, 2)}\n---\n\n${body}`;
}

function errCodes(result) {
  return result.errors.map((e) => e.code);
}

test('#337 H3：主仓直改拒绝、worktree 写 v2、canonical 读合并快照（主树脏改不污染）', async (t) => {
  const { main, wt } = makeRepo(t);

  // 1) 主工作区写公开层：直接拒绝，不留文件。
  const rejected = await writePublicEntry(main, v2Entry('kb-h3-one'), { repo: 'repo-a' });
  assert.equal(rejected.ok, false);
  assert.ok(errCodes(rejected).includes('PUBLISH_REQUIRES_WORKTREE'));
  assert.equal(existsSync(join(main, 'docs', 'knowledge', 'kb-h3-one.md')), false);

  // 2) 副本里写：v2 确定性序列化落盘。
  const first = await writePublicEntry(wt, v2Entry('kb-h3-one'), { repo: 'repo-a', body: '# 标题 kb-h3-one\n\n正文说明。\n' });
  assert.equal(first.ok, true, JSON.stringify(first.errors));
  assert.match(first.hash, /^v2:[0-9a-f]{16}$/);
  const wtFile = join(wt, 'docs', 'knowledge', 'kb-h3-one.md');
  assert.ok(existsSync(wtFile));
  const parsed = parseEntry(readFileSync(wtFile, 'utf8'), { filename: 'kb-h3-one.md' });
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  assert.equal(parsed.entry.formatVersion, 2);
  assert.equal(parsed.entry.level, 'repo');
  assert.equal(entryHashV2(parsed.entry, parsed.body), first.hash);

  // 3) git 合并前：canonical 仍读 main HEAD 快照，不读 worktree 未合并文件。
  assert.equal(readPublicKB(wt).entries.some((x) => x.entry.id === 'kb-h3-one'), false);
  const refused = await reconcilePublicKB(wt);
  assert.ok(refused.warnings.some((w) => w.code === 'RECONCILE_REQUIRES_MAIN_WORKTREE'));

  // 4) baseHash 漂移冲突：旧 hash 拒绝覆盖，当前 hash 放行。
  const stale = await writePublicEntry(wt, v2Entry('kb-h3-one', { title: '被拒绝的更新' }), {
    repo: 'repo-a', baseHash: 'v2:0000000000000000',
  });
  assert.equal(stale.ok, false);
  assert.ok(errCodes(stale).includes('BASE_HASH_MISMATCH'));
  assert.equal(parseEntry(readFileSync(wtFile, 'utf8')).entry.title, '标题 kb-h3-one');
  const updated = await writePublicEntry(wt, v2Entry('kb-h3-one', { title: '标题已更新' }), {
    repo: 'repo-a', baseHash: first.hash,
  });
  assert.equal(updated.ok, true, JSON.stringify(updated.errors));
  assert.notEqual(updated.hash, first.hash);

  // 5) 同时在副本发布一条与本地条目内容一致的 v2，合并后对账应删本地、留投影。
  const { item } = await addKnowledge(main, {
    id: 'kb-h3-round', rule: '公开层往返条目', kind: 'problem', level: 'repo', status: 'draft',
    repos: ['repo-a'], tags: ['s3'],
    problem: { symptom: '症状A', rootCause: '根因A', solution: '解法A' },
  });
  const roundId = item.id; // addKnowledge 会生成新 id，不能假设传入 id 生效
  const view = publicEntryViewForPublish(item, 'repo-a');
  view.updatedAt = new Date().toISOString();
  const round = await writePublicEntry(wt, view, { repo: 'repo-a' });
  assert.equal(round.ok, true, JSON.stringify(round.errors));

  commitAll(wt, 'publish public entries');
  mergeWt(main);

  const kbMerged = readPublicKB(main);
  const merged = kbMerged.entries.find((x) => x.entry.id === 'kb-h3-one');
  assert.ok(merged && merged.valid);
  assert.equal(merged.entry.title, '标题已更新');
  assert.equal(merged.hash, updated.hash);

  // 6) 主树直改 docs/knowledge：canonical/projection 仍是 HEAD 快照，dirty 内容不生效。
  writeFileSync(join(main, 'docs', 'knowledge', 'kb-h3-one.md'),
    readFileSync(join(main, 'docs', 'knowledge', 'kb-h3-one.md'), 'utf8').replace('标题已更新', '主树脏改'));
  const kbDirty = readPublicKB(main);
  const afterDirty = kbDirty.entries.find((x) => x.entry.id === 'kb-h3-one');
  assert.equal(afterDirty.entry.title, '标题已更新');
  assert.equal(afterDirty.hash, updated.hash);

  const rec = await reconcilePublicKB(main);
  assert.ok(rec.warnings.every((w) => w.code !== 'RECONCILE_REQUIRES_MAIN_WORKTREE'));
  assert.deepEqual(rec.projection.find((e) => e.id === 'kb-h3-one'), { id: 'kb-h3-one', hash: updated.hash });
  assert.deepEqual(rec.projection.find((e) => e.id === roundId), { id: roundId, hash: round.hash });
  const storeAfter = await readKnowledge(main);
  assert.equal(storeAfter.items.some((it) => it.id === roundId), false);
  const proj = await readKBProjection(main);
  assert.deepEqual(proj.find((e) => e.id === roundId), { id: roundId, hash: round.hash });
  assert.ok(Object.keys(proj[0]).sort().every((k) => k === 'id' || k === 'hash'));
});

test('#337 H5：gate 拦非 repo 级 / 敏感样本 / 跨项目 shareable+confirm / 机器与未知字段', async (t) => {
  const { wt } = makeRepo(t);

  for (const level of ['workspace', 'session', 'factory']) {
    const res = await writePublicEntry(wt, v2Entry(`kb-h5-${level}`, { level }), { repo: 'repo-a' });
    assert.equal(res.ok, false);
    assert.ok(errCodes(res).includes('LEVEL_NOT_PUBLIC'), `${level}: ${JSON.stringify(res.errors)}`);
    assert.equal(existsSync(join(wt, 'docs', 'knowledge', `kb-h5-${level}.md`)), false);
  }

  // buildPublicEntry 同样拦非 repo 级。
  const built = buildPublicEntry({
    id: 'kb-h5-build', kind: 'problem', level: 'workspace', status: 'verified', repos: ['repo-a'],
    rule: '规则', problem: { symptom: 's', rootCause: 'c', solution: 'x' },
  }, { repo: 'repo-a' });
  assert.equal(built.ok, false);
  assert.ok(built.errors.some((e) => e.code === 'LEVEL_NOT_PUBLIC'));

  // 敏感样本：拦截且不落盘。
  const token = `ghp_${'A'.repeat(36)}`;
  const sens = await writePublicEntry(wt, v2Entry('kb-h5-sens'), { repo: 'repo-a', body: `token ${token}` });
  assert.equal(sens.ok, false);
  assert.ok(errCodes(sens).includes('SENSITIVE_CONTENT'));
  assert.equal(existsSync(join(wt, 'docs', 'knowledge', 'kb-h5-sens.md')), false);

  // 跨项目：必须 shareable:true + confirm:true。
  const noShare = await writePublicEntry(wt, v2Entry('kb-h5-cross', { scopeRepos: ['repo-a', 'repo-b'] }), { repo: 'repo-a', confirm: true });
  assert.equal(noShare.ok, false);
  assert.ok(errCodes(noShare).includes('SHAREABLE_REQUIRED'));
  const noConfirm = await writePublicEntry(wt, v2Entry('kb-h5-cross', { scopeRepos: ['repo-a', 'repo-b'], shareable: true }), { repo: 'repo-a' });
  assert.equal(noConfirm.ok, false);
  assert.ok(errCodes(noConfirm).includes('CONFIRM_REQUIRED'));
  const crossOk = await writePublicEntry(wt, v2Entry('kb-h5-cross', { scopeRepos: ['repo-a', 'repo-b'], shareable: true }), { repo: 'repo-a', confirm: true });
  assert.equal(crossOk.ok, true, JSON.stringify(crossOk.errors));

  // 机器字段 / 未知字段：拒绝且不落盘。
  const withMachine = await writePublicEntry(wt, { ...v2Entry('kb-h5-machine'), hits: 3 }, { repo: 'repo-a' });
  assert.equal(withMachine.ok, false);
  assert.ok(errCodes(withMachine).includes('MACHINE_FIELD_IN_HUMAN_DOC'));
  assert.equal(existsSync(join(wt, 'docs', 'knowledge', 'kb-h5-machine.md')), false);
  const withUnknown = await writePublicEntry(wt, { ...v2Entry('kb-h5-unknown'), customField: 'x' }, { repo: 'repo-a' });
  assert.equal(withUnknown.ok, false);
  assert.ok(errCodes(withUnknown).includes('UNKNOWN_KEY'));
  assert.equal(existsSync(join(wt, 'docs', 'knowledge', 'kb-h5-unknown.md')), false);

  // v1 嵌套形状同样必须在原始对象上拦住 verify / 机器字段 / 未知键，不能先裁剪再放行。
  const v1View = canonicalPublicEntry({
    id: 'kb-h5-v1-shape', type: 'problem', status: 'draft', title: '旧视图',
    scope: { repos: ['repo-a'] }, cause: '根因', solution: '解法',
  });
  const v1Verify = await writePublicEntry(wt, { ...v1View, verify: { exitCode: 0 } }, { repo: 'repo-a' });
  assert.equal(v1Verify.ok, false);
  assert.ok(errCodes(v1Verify).includes('UNTRUSTED_VERIFY'));
  assert.equal(existsSync(join(wt, 'docs', 'knowledge', 'kb-h5-v1-shape.md')), false);
  const v1Hits = await writePublicEntry(wt, { ...v1View, hits: 3 }, { repo: 'repo-a' });
  assert.equal(v1Hits.ok, false);
  assert.ok(errCodes(v1Hits).includes('MACHINE_FIELD_IN_HUMAN_DOC'));
  const v1Unknown = await writePublicEntry(wt, { ...v1View, customField: 'x' }, { repo: 'repo-a' });
  assert.equal(v1Unknown.ok, false);
  assert.ok(errCodes(v1Unknown).includes('UNKNOWN_KEY'));
  assert.equal(validatePublicEntry({ ...v1View, verify: { exitCode: 0 } }, { repo: 'repo-a' }).ok, false);
  const badFmt = validatePublicEntry({ ...v2Entry('kb-h5-vfmt'), formatVersion: 1, verify: { exitCode: 0 } }, { repo: 'repo-a' });
  assert.ok(errCodes(badFmt).includes('UNTRUSTED_VERIFY'));
});

test('#337 H7：YAML 字段顺序变化不改变 entryHash（v2 前缀）', () => {
  const body = '# 标题 kb-h7\n\n正文。\n';
  const text = stringifyEntry(v2Entry('kb-h7'), body);
  const lines = text.split('\n');
  const i = lines.findIndex((l) => l.startsWith('type:'));
  const j = lines.findIndex((l) => l.startsWith('level:'));
  assert.ok(i >= 0 && j >= 0 && i !== j);
  const reordered = [...lines];
  [reordered[i], reordered[j]] = [reordered[j], reordered[i]];
  const a = parseEntry(text, { filename: 'kb-h7.md' });
  const b = parseEntry(reordered.join('\n'), { filename: 'kb-h7.md' });
  assert.equal(a.ok, true, JSON.stringify(a.errors));
  assert.equal(b.ok, true, JSON.stringify(b.errors));
  assert.notEqual(text, reordered.join('\n'));
  const ha = entryHashV2(a.entry, a.body);
  const hb = entryHashV2(b.entry, b.body);
  assert.match(ha, /^v2:[0-9a-f]{16}$/);
  assert.equal(ha, hb);

  assert.equal(hashVersionOf(ha), 'v2');
  assert.equal(hashVersionOf('0123456789abcdef'), 'v1');
  assert.equal(hashVersionOf('not-a-hash'), null);
});

test('#337 版本分派与对账：v1 只读基线不补前缀、只投影 valid、跨版本告警', async (t) => {
  const { main } = makeRepo(t);

  // 非 git 临时目录：v1 旧文件与 v2 新文件都按各自版本读，不混口径。
  const plain = mkdtempSync(join(tmpdir(), 's3-plain-'));
  try {
    const dir = join(plain, 'docs', 'knowledge');
    mkdirSync(dir, { recursive: true });
    const legacy = legacyEntry('kb-v1');
    writeFileSync(join(dir, 'kb-v1.md'), legacyFile(legacy));
    writeFileSync(join(dir, 'kb-v2.md'), stringifyEntry(v2Entry('kb-v2'), '# 标题 kb-v2\n\n正文。\n'));
    const kb = readPublicKB(plain);
    const one = kb.entries.find((x) => x.entry.id === 'kb-v1');
    const two = kb.entries.find((x) => x.entry.id === 'kb-v2');
    assert.equal(one.hashVersion, 'v1');
    assert.equal(one.hash, hashPublicEntry(legacy));
    assert.doesNotMatch(one.hash, /^v2:/);
    assert.equal(one.valid, true, JSON.stringify(one.errors));
    assert.equal(two.hashVersion, 'v2');
    assert.match(two.hash, /^v2:[0-9a-f]{16}$/);
    assert.equal(two.valid, true, JSON.stringify(two.errors));
  } finally { rmSync(plain, { recursive: true, force: true }); }

  // 真 git 主仓：先提交 v1 合法文件 + 一份无效 v2 文件（level=workspace）。
  const v1File = join(main, 'docs', 'knowledge', 'kb-v1-legacy.md');
  const legacy = legacyEntry('kb-v1-legacy');
  writeFileSync(v1File, legacyFile(legacy));
  writeFileSync(join(main, 'docs', 'knowledge', 'kb-bad.md'),
    stringifyEntry(v2Entry('kb-bad', { level: 'workspace' }), '# 坏条目\n\n正文。\n'));
  const store0 = await readKnowledge(main);
  store0.items.push({
    id: 'kb-bad', rule: '本地同 id 条目', kind: 'problem', level: 'repo', status: 'draft',
    repos: ['repo-a'], problem: { symptom: 's', rootCause: 'c', solution: 'x' },
  });
  await writeStore(main, store0);
  commitAll(main, 'v1 public + invalid v2');

  const rec1 = await reconcilePublicKB(main);
  assert.deepEqual(rec1.projection, [{ id: 'kb-v1-legacy', hash: hashPublicEntry(legacy) }]);
  assert.ok(!rec1.projection.some((e) => e.id === 'kb-bad'));
  assert.ok(rec1.warnings.some((w) => w.msg && w.msg.includes('kb-bad.md')));
  assert.ok(rec1.conflicts.length === 0);
  const store1 = await readKnowledge(main);
  const bad = store1.items.find((it) => it.id === 'kb-bad');
  assert.ok(bad, '无效公开文件不得删除本地同 id 条目');
  assert.notEqual(bad.status, 'stale');
  assert.notEqual(bad.conflict, 'repo-canonical');

  // 同一 id 升到 v2：旧投影 v1 与新 canonical v2 不跨版本比较，重建投影并告警。
  writeFileSync(v1File, stringifyEntry(v2Entry('kb-v1-legacy'), '# 标题 kb-v1-legacy\n\n正文。\n'));
  commitAll(main, 'upgrade public entry to v2');
  const rec2 = await reconcilePublicKB(main);
  assert.ok(rec2.warnings.some((w) => w.code === 'HASH_VERSION_MISMATCH'));
  const proj = rec2.projection.find((e) => e.id === 'kb-v1-legacy');
  assert.match(proj.hash, /^v2:[0-9a-f]{16}$/);
  assert.ok(!rec2.projection.some((e) => e.id === 'kb-bad'));
});

test('#337 审校收口：git 探测失败不回退读工作树，返回空条目与错误码', (t) => {
  const { wt } = makeRepo(t);
  // 干净 HEAD 之外在工作树放一份公开文件：旧逻辑在 git 失败后会回退读到它。
  writeFileSync(join(wt, 'docs', 'knowledge', 'kb-fail-open.md'),
    stringifyEntry(v2Entry('kb-fail-open'), '# 标题 kb-fail-open\n\n正文。\n'));
  const noGit = mkdtempSync(join(tmpdir(), 's3-no-git-'));
  t.after(() => { try { rmSync(noGit, { recursive: true, force: true }); } catch { /* ignore */ } });
  const modUrl = new URL('../lib/concerto-public-kb.js', import.meta.url).href;
  const script = `import { readPublicKB } from ${JSON.stringify(modUrl)};
const kb = readPublicKB(process.env.TEST_ROOT);
console.log(JSON.stringify({ entries: kb.entries.length, codes: kb.errors.map((e) => e.code) }));`;
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (k.toLowerCase() !== 'path') env[k] = v;
  env.PATH = noGit; // 空 PATH：真实跨进程边界下 git 不可用
  env.TEST_ROOT = wt;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const res = JSON.parse(out.trim());
  assert.equal(res.entries, 0);
  assert.ok(res.codes.includes('MAIN_WORKTREE_UNRESOLVED'), JSON.stringify(res));
});

test('#337 审校收口：v2 解析失败文件在检索中给 invalid-public-entry 告警', async (t) => {
  const plain = mkdtempSync(join(tmpdir(), 's3-parse-'));
  t.after(() => { try { rmSync(plain, { recursive: true, force: true }); } catch { /* ignore */ } });
  const dir = join(plain, 'docs', 'knowledge');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'kb-parse-fail.md'),
    '---\nformatVersion: 2\nid: kb-parse-fail\nunknownKey: x\n---\n\n解析失败正文\n');
  const kb = readPublicKB(plain);
  assert.equal(kb.entries.length, 0);
  assert.ok(kb.errors.some((e) => e.path.endsWith('kb-parse-fail.md')));
  const r = await retrieveKnowledge(plain, { query: '解析失败' });
  assert.ok(r.warnings.some((w) => w.code === 'invalid-public-entry' && w.id === 'kb-parse-fail'),
    JSON.stringify(r.warnings));
});

test('#337 审校收口：adrStale 与 ADR 检索读 git HEAD 快照，不随工作树脏改变化', async (t) => {
  const { main, wt } = makeRepo(t);
  const adrDir = join(wt, 'docs', 'ADR');
  mkdirSync(adrDir, { recursive: true });
  const adrText = 'ADR-0001：合并策略使用 worktree 合并\n';
  const adrFile = join(adrDir, 'ADR-0001.md');
  writeFileSync(adrFile, adrText);
  const written = await writePublicEntry(wt, v2Entry('kb-adr-one', {
    title: '合并策略条目', symptoms: ['合并策略'], adrRefs: [`ADR-0001@${hashText(adrText)}`],
  }), { repo: 'repo-a', body: '# 合并策略条目\n\n正文合并策略。\n' });
  assert.equal(written.ok, true, JSON.stringify(written.errors));
  commitAll(wt, 'adr + entry');
  mergeWt(main);

  let kb = readPublicKB(wt);
  let row = kb.entries.find((x) => x.entry.id === 'kb-adr-one');
  assert.ok(row && row.valid && row.adrStale.length === 0, JSON.stringify(row?.errors ?? row?.adrStale));
  assert.equal(kb.adrDocs.find((d) => d.name === 'ADR-0001.md')?.hash, hashText(adrText));

  // 副本与主树同时脏改 ADR：canonical 结论仍只认 HEAD。
  writeFileSync(adrFile, 'ADR-0001：副本脏改\n');
  const mainAdrFile = join(main, 'docs', 'ADR', 'ADR-0001.md');
  writeFileSync(mainAdrFile, 'ADR-0001：主树脏改\n');
  kb = readPublicKB(wt);
  row = kb.entries.find((x) => x.entry.id === 'kb-adr-one');
  assert.equal(row.adrStale.length, 0);
  assert.equal(kb.adrDocs.find((d) => d.name === 'ADR-0001.md')?.hash, hashText(adrText));
  const r = await retrieveKnowledge(wt, { query: '合并策略', repos: ['repo-a'], includeMemory: false, includeDraft: true });
  assert.ok(r.hits.some((h) => h.layer === 'repo-kb' && h.id === 'kb-adr-one'),
    JSON.stringify({ hits: r.hits, warnings: r.warnings }));
  assert.ok(!r.warnings.some((w) => w.code === 'stale' && w.id === 'kb-adr-one'));
  const adrHit = r.hits.find((h) => h.layer === 'repo-canonical' && h.kind === 'adr');
  assert.ok(adrHit && adrHit.preview.includes('worktree 合并'));
  assert.ok(!adrHit.preview.includes('脏改'));

  // 合并真正改动后的 ADR：HEAD 变化才让引用失配。
  gitIn(main, 'checkout', '--', 'docs/ADR/ADR-0001.md');
  commitAll(wt, 'change adr');
  mergeWt(main, 'merge adr change');
  kb = readPublicKB(main);
  row = kb.entries.find((x) => x.entry.id === 'kb-adr-one');
  assert.ok(row.adrStale.some((x) => x.id === 'ADR-0001' && x.reason === 'ADR_HASH_MISMATCH'));
});

test('#337 审校收口：reconcile 读取失败时 fail-closed，不覆盖既有投影', (t) => {
  const { main } = makeRepo(t);
  const projDir = join(main, '.Concerto', 'memory');
  mkdirSync(projDir, { recursive: true });
  const projFile = join(projDir, 'kb-projection.json');
  const seed = JSON.stringify({ version: 1, entries: [{ id: 'keep', hash: 'v2:0123456789abcdef' }] });
  writeFileSync(projFile, seed);
  const noGit = mkdtempSync(join(tmpdir(), 's3-no-git-'));
  t.after(() => { try { rmSync(noGit, { recursive: true, force: true }); } catch { /* ignore */ } });
  const modUrl = new URL('../lib/concerto-public-kb.js', import.meta.url).href;
  const script = `import { reconcilePublicKB } from ${JSON.stringify(modUrl)};
const res = await reconcilePublicKB(process.env.TEST_ROOT);
console.log(JSON.stringify({ ok: res.ok, failed: res.failed, codes: (res.errors || []).map((e) => e.code), warningCodes: (res.warnings || []).map((e) => e.code), projection: res.projection }));`;
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (k.toLowerCase() !== 'path') env[k] = v;
  env.PATH = noGit;
  env.TEST_ROOT = main;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const res = JSON.parse(out.trim());
  assert.equal(res.ok, false);
  assert.equal(res.failed, true);
  assert.ok(res.codes.includes('MAIN_WORKTREE_UNRESOLVED'), JSON.stringify(res));
  assert.ok(res.warningCodes.includes('MAIN_WORKTREE_UNRESOLVED'), JSON.stringify(res));
  assert.deepEqual(res.projection, []);
  assert.equal(readFileSync(projFile, 'utf8'), seed);
});

test('#337 审校收口：首次对账 canonical 混有 v1/v2 条目即告警 HASH_VERSION_MISMATCH', async (t) => {
  const { main } = makeRepo(t);
  const legacy = legacyEntry('kb-mix-v1');
  writeFileSync(join(main, 'docs', 'knowledge', 'kb-mix-v1.md'), legacyFile(legacy, '旧正文\n'));
  writeFileSync(join(main, 'docs', 'knowledge', 'kb-mix-v2.md'),
    stringifyEntry(v2Entry('kb-mix-v2'), '# 标题 kb-mix-v2\n\n正文。\n'));
  commitAll(main, 'mixed versions');
  const rec = await reconcilePublicKB(main);
  assert.equal(rec.ok, true, JSON.stringify(rec));
  assert.ok(rec.warnings.some((w) => w.code === 'HASH_VERSION_MISMATCH'), JSON.stringify(rec.warnings));
  assert.deepEqual(new Set(rec.projection.map((e) => hashVersionOf(e.hash))), new Set(['v1', 'v2']));
});

test('#337 审校收口：未传 repo 时门禁不再跳过 scopeRepos 含本仓检查', async (t) => {
  const { main, wt } = makeRepo(t);
  const noCtx = validatePublicEntry(v2Entry('kb-scope-none', { scopeRepos: ['other'] }), {});
  assert.equal(noCtx.ok, false, JSON.stringify(noCtx.errors));
  assert.ok(noCtx.errors.some((e) => e.code === 'MISSING_REPO'), JSON.stringify(noCtx.errors));
  const mism = validatePublicEntry(v2Entry('kb-scope-mism', { scopeRepos: ['other'] }), { root: wt });
  assert.equal(mism.ok, false, JSON.stringify(mism.errors));
  assert.ok(mism.errors.some((e) => e.code === 'SCOPE_REPO_MISMATCH'), JSON.stringify(mism.errors));
  const repo = basename(main);
  const written = await writePublicEntry(wt, v2Entry('kb-scope-derived', { scopeRepos: [repo] }), {});
  assert.equal(written.ok, true, JSON.stringify(written.errors));
});

test('#337 审校收口：writePublicEntry 不再从 entry.body 取正文', async (t) => {
  const { wt } = makeRepo(t);
  const res = await writePublicEntry(wt, { ...v2Entry('kb-body-key'), body: '正文' }, { repo: 'repo-a' });
  assert.equal(res.ok, false, JSON.stringify(res.errors));
  assert.ok(res.errors.some((e) => e.code === 'UNKNOWN_KEY'), JSON.stringify(res.errors));
  assert.equal(existsSync(join(wt, 'docs', 'knowledge', 'kb-body-key.md')), false);
});
