// #335：EntryCodec v2（§4 统一格式 / §4.2 示例 / §4.3 hash / §4.4 机器字段分离）的直接用例。
// 测试不直接导入 yaml：全部输入用原始文本夹具，避免把解析库变成第二契约。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ENTRY_FORMAT_VERSION,
  HUMAN_FRONTMATTER_KEYS,
  MACHINE_FIELDS,
  MAX_ENTRY_BYTES,
  MAX_ENTRY_LINES,
  parseEntry,
  stringifyEntry,
  validateEntry,
  canonicalizeEntry,
  canonicalBody,
  entryHashV2,
  entryVerifyTargetHash,
  fileDigest,
  deriveEntryStatus,
} from '../lib/concerto-entry-codec.js';

const EXAMPLE_LINES = [
  '---',
  'formatVersion: 2',
  'id: example-entry-id',
  'type: problem',
  'level: repo',
  'status: draft',
  'title: 一句话结论',
  'symptoms:',
  '  - "报错码或关键词"',
  'gate: ""',
  'nongate: ""',
  'trust: observed',
  'scopeRepos:',
  '  - "owner/repo"',
  'scopeFolders: []',
  'scopeRoles: []',
  'scopeEnv: \'{"os":"windows","runtime":"node-22"}\'',
  'fingerprintGateId: ""',
  'fingerprintErrorCode: "E42"',
  'fingerprintPathClass: ""',
  'fingerprintCommandClass: ""',
  'fingerprintErrorSignature: ""',
  'fingerprintText: ""',
  'cause: "根因"',
  'solution: "解法与适用条件"',
  'verifyRefs:',
  '  - "vr-20261222-0001"',
  'adrRefs:',
  '  - "ADR-001@0123456789abcdef"',
  'sourceIssues:',
  '  - "123"',
  'supersedes: []',
  'supersededBy: []',
  'PR: []',
  'commits: []',
  'tags:',
  '  - "example"',
  'owner: ""',
  'shareable: false',
  'createdAt: "2026-12-22T00:00:00.000Z"',
  'updatedAt: "2026-12-22T00:00:00.000Z"',
  'reviewAfter: ""',
  '---',
  '',
  '# 一句话结论',
  '',
  '正文说明。公开层与私有层共用这份格式；`level` 为 `workspace`/`session`/`factory` 时只落私有可见层。',
  '',
];
const EXAMPLE = EXAMPLE_LINES.join('\n');

function codes(result) {
  return result.errors.map((error) => error.code);
}

function assertErrorShape(result) {
  assert.equal(result.ok, false);
  assert.ok(result.errors.length > 0);
  for (const error of result.errors) {
    assert.equal(typeof error.code, 'string');
    assert.equal(typeof error.field, 'string');
    assert.equal(typeof error.message, 'string');
  }
}

function parseExample(mutate = (s) => s, options = {}) {
  return parseEntry(mutate(EXAMPLE), options);
}

test('#335 常量：35 键白名单、机器字段清单、formatVersion=2', () => {
  assert.equal(ENTRY_FORMAT_VERSION, 2);
  assert.equal(HUMAN_FRONTMATTER_KEYS.length, 35);
  assert.equal(new Set(HUMAN_FRONTMATTER_KEYS).size, 35);
  assert.ok(MACHINE_FIELDS.includes('hits'));
  assert.ok(MACHINE_FIELDS.includes('feedback'));
  assert.ok(MACHINE_FIELDS.includes('lastVerifiedAt'));
  assert.ok(MACHINE_FIELDS.every((key) => !HUMAN_FRONTMATTER_KEYS.includes(key)));
});

test('#335 §4.2 示例双向往返字节稳定', () => {
  const parsed = parseEntry(EXAMPLE, { filename: 'example-entry-id.md' });
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.entry.id, 'example-entry-id');
  assert.equal(parsed.entry.scopeEnv, '{"os":"windows","runtime":"node-22"}');
  assert.equal(validateEntry(parsed.entry).ok, true);
  assert.equal(stringifyEntry(parsed.entry, parsed.body), EXAMPLE);
  assert.equal(fileDigest(EXAMPLE).length, 16);
  assert.match(entryHashV2(parsed.entry, parsed.body), /^v2:[0-9a-f]{16}$/);
});

test('#335 语义 hash：YAML 键重排/引号/缩进/尾部空白不敏感，fileDigest 随字节改变', () => {
  const base = parseEntry(EXAMPLE);
  assert.equal(base.ok, true, JSON.stringify(base.errors));
  const baseHash = entryHashV2(base.entry, base.body);
  const baseDigest = fileDigest(EXAMPLE);

  let variantText = EXAMPLE
    .replace('type: problem', 'type: "problem"   ')
    .replace('title: 一句话结论', 'title: "一句话结论"')
    .replace('trust: observed', 'trust: "observed"')
    .replace('gate: ""\nnongate: ""', 'nongate: ""\ngate: ""')
    .replace('  - "报错码或关键词"', '    - 报错码或关键词')
    .replace('只落私有可见层。', '只落私有可见层。   ');
  variantText = `${variantText.replace(/\n/g, '\r\n')}\r\n`;
  const variant = parseEntry(variantText);
  assert.equal(variant.ok, true, JSON.stringify(variant.errors));
  assert.equal(entryHashV2(variant.entry, variant.body), baseHash, '排版变化不得改变语义 hash');
  assert.notEqual(fileDigest(variantText), baseDigest, '原始字节变化必须反映到 fileDigest');

  const changedField = parseEntry(EXAMPLE.replace('title: 一句话结论', 'title: 换了结论'));
  assert.equal(changedField.ok, true, JSON.stringify(changedField.errors));
  assert.notEqual(entryHashV2(changedField.entry, changedField.body), baseHash, '语义字段变化必须改变 hash');

  const changedBody = parseEntry(EXAMPLE.replace('正文说明。', '正文被改了。'));
  assert.equal(changedBody.ok, true, JSON.stringify(changedBody.errors));
  assert.notEqual(entryHashV2(changedBody.entry, changedBody.body), baseHash, '正文变化必须改变 hash');

  const hashEntry = entryHashV2({ ...base.entry, updatedAt: '2030-01-01T00:00:00.000Z', PR: ['#9'], commits: ['abc'] }, base.body);
  assert.equal(hashEntry, baseHash, 'updatedAt/PR/commits/formatVersion 不参与 v2 hash');
  const hashCreated = entryHashV2({ ...base.entry, createdAt: '2030-01-01T00:00:00.000Z' }, base.body);
  assert.notEqual(hashCreated, baseHash, 'createdAt 参与 v2 hash');
  const hashOwner = entryHashV2({ ...base.entry, owner: 'someone' }, base.body);
  assert.notEqual(hashOwner, baseHash, 'owner 参与 v2 hash');
});

test('#335 canonicalizeEntry / canonicalBody 固定边界', () => {
  const entry = { id: 'example-entry-id', title: 't', status: 'draft' };
  const canon = canonicalizeEntry(entry, '\r\n  \r\nhello  \r\n\r\n');
  assert.equal(canon.body, 'hello');
  assert.equal(canon.body, canonicalBody('hello\n\n'));
  assert.equal(canon.formatVersion, undefined);
  assert.equal(canon.updatedAt, undefined);
  assert.equal(canon.PR, undefined);
  assert.equal(canon.commits, undefined);
  assert.ok(Array.isArray(canon.tags));
});

test('#335 拒绝：未知键与机器字段混入人类 frontmatter', () => {
  const unknown = parseExample((s) => s.replace('owner: ""', 'owner: ""\nfoo: bar'));
  assertErrorShape(unknown);
  assert.ok(codes(unknown).includes('UNKNOWN_KEY'));
  assert.ok(unknown.errors.some((e) => e.field === 'foo'));

  const machine = parseExample((s) => s.replace('owner: ""', 'owner: ""\nhits: 3'));
  assertErrorShape(machine);
  assert.ok(codes(machine).includes('MACHINE_FIELD_IN_HUMAN_DOC'));
  assert.ok(machine.errors.some((e) => e.field === 'hits'));

  for (const key of ['feedback', 'promotion', 'hardening', 'blame', 'invalidBlame', 'signal', 'lastUsedAt', 'lastVerifiedAt', 'source', 'negative', 'conflict', 'stale']) {
    const result = parseExample((s) => s.replace('owner: ""', `owner: ""\n${key}: x`));
    assert.ok(codes(result).includes('MACHINE_FIELD_IN_HUMAN_DOC'), `${key} 必须被判机器字段`);
  }
});

test('#335 拒绝：anchors/aliases、自定义 tag、多文档', () => {
  const anchor = parseExample((s) => s
    .replace('title: 一句话结论', 'title: &a 一句话结论')
    .replace('cause: "根因"', 'cause: *a'));
  assertErrorShape(anchor);
  assert.ok(codes(anchor).includes('ANCHOR_ALIAS_FORBIDDEN'));

  const tag = parseExample((s) => s.replace('title: 一句话结论', 'title: !!js/function "一句话结论"'));
  assertErrorShape(tag);
  assert.ok(codes(tag).includes('CUSTOM_TAG_FORBIDDEN'));

  const multi = parseExample((s) => s.replace(
    'reviewAfter: ""\n---',
    'reviewAfter: ""\n--- # second document\nid: other-entry-id\n---',
  ));
  assertErrorShape(multi);
  assert.ok(codes(multi).includes('MULTI_DOCUMENT_FORBIDDEN'));
});

test('#335 拒绝：超大/超行/深嵌套/键数超限', () => {
  const tooLarge = parseEntry(`---\nformatVersion: 2\n---\n${'x'.repeat(MAX_ENTRY_BYTES + 1)}`);
  assertErrorShape(tooLarge);
  assert.ok(codes(tooLarge).includes('FILE_TOO_LARGE'));

  const tooManyLines = parseEntry(`---\nformatVersion: 2\n---\n${'x\n'.repeat(MAX_ENTRY_LINES + 1)}`);
  assertErrorShape(tooManyLines);
  assert.ok(codes(tooManyLines).includes('TOO_MANY_LINES'));

  const deep = parseExample((s) => s.replace('reviewAfter: ""', [
    'reviewAfter: ""',
    'deep:',
    '  a:',
    '    b:',
    '      c:',
    '        d:',
    '          e: 1',
  ].join('\n')));
  assertErrorShape(deep);
  assert.ok(codes(deep).includes('NESTING_TOO_DEEP'));

  const manyKeys = [
    '---',
    ...Array.from({ length: 70 }, (_, i) => `key${i}: x`),
    '---',
    'body',
  ].join('\n');
  const many = parseEntry(manyKeys);
  assertErrorShape(many);
  assert.ok(codes(many).includes('TOO_MANY_KEYS'));
});

test('#335 拒绝：非法 id / id 与文件名不一致 / 未闭合 frontmatter', () => {
  const badId = parseExample((s) => s.replace('id: example-entry-id', 'id: "Bad ID!"'));
  assertErrorShape(badId);
  assert.ok(codes(badId).includes('INVALID_ID'));

  const mismatch = parseEntry(EXAMPLE, { filename: 'other-entry-id.md' });
  assertErrorShape(mismatch);
  assert.ok(codes(mismatch).includes('ID_FILENAME_MISMATCH'));

  const unclosed = parseEntry('---\nformatVersion: 2\nid: example-entry-id\n');
  assertErrorShape(unclosed);
  assert.ok(codes(unclosed).includes('FRONTMATTER_UNCLOSED'));

  const noFrontmatter = parseEntry('# 没有 frontmatter\n正文\n');
  assertErrorShape(noFrontmatter);
  assert.ok(codes(noFrontmatter).includes('FRONTMATTER_MISSING'));

  const missingVersion = parseExample((s) => s.replace('formatVersion: 2\n', ''));
  assertErrorShape(missingVersion);
  assert.ok(codes(missingVersion).includes('FORMAT_VERSION_MISSING'));

  const wrongVersion = parseExample((s) => s.replace('formatVersion: 2', 'formatVersion: 1'));
  assertErrorShape(wrongVersion);
  assert.ok(codes(wrongVersion).includes('FORMAT_VERSION_INVALID'));
});

test('#335 校验：枚举闭集 / trust / gate+nongate 互斥 / scopeEnv 规范 JSON', () => {
  const badType = parseExample((s) => s.replace('type: problem', 'type: bogus'));
  assert.ok(codes(badType).includes('ENUM_INVALID'));
  const badLevel = parseExample((s) => s.replace('level: repo', 'level: global'));
  assert.ok(codes(badLevel).includes('ENUM_INVALID'));
  const badStatus = parseExample((s) => s.replace('status: draft', 'status: done'));
  assert.ok(codes(badStatus).includes('ENUM_INVALID'));
  const badTrust = parseExample((s) => s.replace('trust: observed', 'trust: maybe'));
  assert.ok(codes(badTrust).includes('ENUM_INVALID'));
  const emptyTrust = parseExample((s) => s.replace('trust: observed', 'trust: ""'));
  assert.equal(emptyTrust.ok, true, JSON.stringify(emptyTrust.errors));

  const conflict = parseExample((s) => s
    .replace('gate: ""', 'gate: "g-1"')
    .replace('nongate: ""', 'nongate: "机器判不了"'));
  assertErrorShape(conflict);
  assert.ok(codes(conflict).includes('GATE_NONGATE_CONFLICT'));

  const badJson = parseExample((s) => s.replace("scopeEnv: '{\"os\":\"windows\",\"runtime\":\"node-22\"}'", "scopeEnv: '{bad'"));
  assert.ok(codes(badJson).includes('ENV_INVALID'));
  const unknownEnvKey = parseExample((s) => s.replace("scopeEnv: '{\"os\":\"windows\",\"runtime\":\"node-22\"}'", "scopeEnv: '{\"cpu\":\"x\"}'"));
  assert.ok(codes(unknownEnvKey).includes('ENV_INVALID'));
  const nonCanonical = parseExample((s) => s.replace("scopeEnv: '{\"os\":\"windows\",\"runtime\":\"node-22\"}'", "scopeEnv: '{\"os\": \"windows\"}'"));
  assert.ok(codes(nonCanonical).includes('ENV_INVALID'));
  const emptyEnv = parseExample((s) => s.replace("scopeEnv: '{\"os\":\"windows\",\"runtime\":\"node-22\"}'", "scopeEnv: ''"));
  assert.equal(emptyEnv.ok, true, JSON.stringify(emptyEnv.errors));
  const envWithVersions = parseExample((s) => s.replace(
    "scopeEnv: '{\"os\":\"windows\",\"runtime\":\"node-22\"}'",
    "scopeEnv: '{\"versions\":{\"node\":\"22\"}}'",
  ));
  assert.equal(envWithVersions.ok, true, JSON.stringify(envWithVersions.errors));
});

test('#335 校验：fingerprint 互斥 / adrRefs 形状与重复 id / shareable 与列表形状', () => {
  const fpConflict = parseExample((s) => s.replace('fingerprintText: ""', 'fingerprintText: "legacy"'));
  assertErrorShape(fpConflict);
  assert.ok(codes(fpConflict).includes('FINGERPRINT_CONFLICT'));

  const badAdr = parseExample((s) => s.replace('ADR-001@0123456789abcdef', 'ADR-001@xyz'));
  assert.ok(codes(badAdr).includes('ADR_REF_INVALID'));
  const badAdrId = parseExample((s) => s.replace('ADR-001@0123456789abcdef', 'adr-1@0123456789abcdef'));
  assert.ok(codes(badAdrId).includes('ADR_REF_INVALID'));
  const dupAdr = parseExample((s) => s.replace(
    '  - "ADR-001@0123456789abcdef"',
    '  - "ADR-001@0123456789abcdef"\n  - "ADR-001@fedcba9876543210"',
  ));
  assert.ok(codes(dupAdr).includes('ADR_REF_DUPLICATE'));
  const dotAdr = parseExample((s) => s.replace('ADR-001@0123456789abcdef', 'ADR-1..2@0123456789abcdef'));
  assert.ok(codes(dotAdr).includes('ADR_REF_INVALID'), 'ADR id 禁止 ..');

  const badShareable = parseExample((s) => s.replace('shareable: false', 'shareable: "false"'));
  assertErrorShape(badShareable);
  assert.ok(badShareable.errors.some((e) => e.code === 'SHAPE_INVALID' && e.field === 'shareable'));
  const badList = parseExample((s) => s.replace('scopeFolders: []', 'scopeFolders: "lib"'));
  assert.ok(badList.errors.some((e) => e.code === 'SHAPE_INVALID' && e.field === 'scopeFolders'));
  const badListItems = parseExample((s) => s.replace('scopeFolders: []', 'scopeFolders:\n  - 1'));
  assert.ok(badListItems.errors.some((e) => e.code === 'SHAPE_INVALID' && e.field === 'scopeFolders'));
});

test('#335 status 由 VerifyRecord 派生：无成功记录 verified 降级，有成功记录保留', () => {
  const base = parseEntry(EXAMPLE);
  assert.equal(base.ok, true, JSON.stringify(base.errors));
  const verifiedNoRefs = { ...base.entry, status: 'verified', verifyRefs: [] };
  assert.equal(deriveEntryStatus(verifiedNoRefs, []), 'draft', 'verified 无 verifyRefs 降级 draft');

  const verifiedWithRef = { ...base.entry, status: 'verified', verifyRefs: ['vr-1'] };
  const targetHash = entryVerifyTargetHash(verifiedWithRef);
  const okRecord = (id, extra = {}) => ({
    id, runner: 'concerto-verify-runner', exitCode: 0, targetId: 'example-entry-id', targetHash, ...extra,
  });
  assert.equal(deriveEntryStatus(verifiedWithRef, []), 'stale', 'verified 有 refs 但无记录降级 stale');
  assert.equal(deriveEntryStatus(verifiedWithRef, [
    okRecord('vr-1', { exitCode: 1 }),
  ]), 'stale', '失败记录不保留 verified');
  assert.equal(deriveEntryStatus(verifiedWithRef, [
    okRecord('vr-1', { runner: 'not-trusted' }),
  ]), 'stale', '非唯一执行器记录不保留 verified');
  assert.equal(deriveEntryStatus(verifiedWithRef, [
    okRecord('vr-1', { targetId: 'other-entry-id' }),
  ]), 'stale', 'targetId 不匹配的记录不保留 verified');
  assert.equal(deriveEntryStatus(verifiedWithRef, [
    { id: 'vr-1', runner: 'concerto-verify-runner', exitCode: 0, targetHash },
  ]), 'stale', '缺少 targetId 的未绑定记录不保留 verified');
  assert.equal(deriveEntryStatus(verifiedWithRef, [
    okRecord('vr-1', { targetId: '' }),
  ]), 'stale', 'targetId 为空串的记录不保留 verified');
  assert.equal(deriveEntryStatus({ ...verifiedWithRef, id: '' }, [
    okRecord('vr-1', { targetId: 'other-entry-id' }),
  ]), 'stale', '条目 id 为空时不保留 verified');
  assert.equal(deriveEntryStatus(verifiedWithRef, [
    okRecord('vr-1'),
  ]), 'verified', '有对应成功记录时保留 verified');

  assert.equal(deriveEntryStatus(verifiedWithRef, [
    okRecord('vr-1', { targetHash: '0000000000000000' }),
  ]), 'stale', 'targetHash 与当前内容不匹配不保留 verified');
  const mixed = { ...verifiedWithRef, verifyRefs: ['vr-1', 'vr-missing'] };
  assert.equal(deriveEntryStatus(mixed, [okRecord('vr-1')]), 'stale', '任一 ref 缺记录即降级（非 some 命中）');
  assert.equal(deriveEntryStatus(mixed, [okRecord('vr-1'), okRecord('vr-missing')]), 'verified');
  assert.equal(deriveEntryStatus(mixed, [
    okRecord('vr-1'), okRecord('vr-missing', { targetHash: '0000000000000000' }),
  ]), 'stale', '任一 ref 的 targetHash 不匹配即降级');
  assert.equal(deriveEntryStatus(
    { ...verifiedWithRef, title: '改了标题' },
    [okRecord('vr-1')],
  ), 'stale', '内容改动后旧记录的 targetHash 失效');
  assert.equal(deriveEntryStatus(
    verifiedWithRef,
    [okRecord('vr-1')],
    '正文也改了。\n',
  ), 'stale', '正文改动后旧记录的 targetHash 失效');
  // status/verifyRefs 属于验证元数据，不参与 targetHash：同一内容换 refs/status 后指纹不变。
  assert.equal(entryVerifyTargetHash({ ...verifiedWithRef, status: 'draft', verifyRefs: [] }), targetHash);

  assert.equal(deriveEntryStatus({ ...base.entry, status: 'draft' }, []), 'draft');
  assert.equal(deriveEntryStatus({ ...base.entry, status: 'active' }, []), 'active');
});

test('#335 title 首尾空白强制引号，stringify→parse→stringify 字节与 hash 稳定', () => {
  const parsed = parseEntry(EXAMPLE);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  for (const title of ['trailing ', ' leading', 'both ']) {
    const entry = { ...parsed.entry, title };
    const text = stringifyEntry(entry, parsed.body);
    const back = parseEntry(text);
    assert.equal(back.ok, true, JSON.stringify(back.errors));
    assert.equal(back.entry.title, title, `标题空白必须原样保留：${JSON.stringify(title)}`);
    assert.equal(stringifyEntry(back.entry, back.body), text, '二次序列化字节稳定');
    assert.equal(entryHashV2(back.entry, back.body), entryHashV2(entry, parsed.body), '往返 hash 不变');
  }
});
