// #336：S2 私有层接入（MdStorePort + ExternalEditIngress）验收用例。
// 覆盖设计稿 §7 的 H1/H2/H4/H6/H8/H9/H11/H12，以及 S1 低危收口。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

import { entryHashV2, fileDigest, parseEntry, stringifyEntry } from '../lib/concerto-entry-codec.js';
import { entrySidecarPath, readEntrySidecar, sidecarRoot } from '../lib/concerto-knowledge-sidecar.js';
import { readPrivateIndex } from '../lib/concerto-md-store-port.js';
import { runCommand } from '../lib/runner.js';
import { buildMergeTool } from '../lib/tools-merge.js';
import { upsertIssue } from '../lib/concerto-store.js';
import {
  deletePrivateEntry,
  privateEntryPath,
  privateVisibleRoot,
  readPrivateIndex as readIndex,
  readReconcileState,
  repairPrivateFilename,
  resolveConflict,
  restorePrivateVersion,
  withPrivateStoreLock,
  writePrivateEntry,
} from '../lib/concerto-md-store-port.js';
import {
  ingestExternalFile,
  reconcilePrivateEntries,
  startPrivateWatcher,
} from '../lib/concerto-external-edit-ingress.js';

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 's2-private-'));
  mkdirSync(join(root, '.Concerto', 'memory'), { recursive: true });
  return root;
}

function cleanup(root) {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows 句柄延迟释放 */ }
}

function entryText(id, { level = 'workspace', title = '标题', body = '正文内容。', scopeEnv = '', updatedAt = '2026-12-22T00:00:00.000Z' } = {}) {
  return [
    '---',
    'formatVersion: 2',
    `id: ${id}`,
    'type: problem',
    `level: ${level}`,
    'status: draft',
    `title: ${title}`,
    'symptoms:',
    '  - "关键词"',
    'gate: ""',
    'nongate: ""',
    'trust: observed',
    'scopeRepos: []',
    'scopeFolders: []',
    'scopeRoles: []',
    `scopeEnv: '${scopeEnv}'`,
    'fingerprintGateId: ""',
    'fingerprintErrorCode: ""',
    'fingerprintPathClass: ""',
    'fingerprintCommandClass: ""',
    'fingerprintErrorSignature: ""',
    'fingerprintText: ""',
    'cause: "根因"',
    'solution: "解法"',
    'verifyRefs: []',
    'adrRefs: []',
    'sourceIssues: []',
    'supersedes: []',
    'supersededBy: []',
    'PR: []',
    'commits: []',
    'tags: []',
    'owner: ""',
    'shareable: false',
    'createdAt: "2026-12-22T00:00:00.000Z"',
    `updatedAt: "${updatedAt}"`,
    'reviewAfter: ""',
    '---',
    '',
    body,
    '',
  ].join('\n');
}

function entryOf(id, opts) {
  const parsed = parseEntry(entryText(id, opts), { filename: `${id}.md` });
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  return parsed.entry;
}

test('#336 H12/H4：私有路径非点目录、无 Obsidian 也可用、校验失败零副作用', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-one';
    const entry = entryOf(id);
    const created = await writePrivateEntry(root, entry, { body: '正文内容。' });
    assert.equal(created.ok, true);
    assert.equal(created.version, 1);

    const file = privateEntryPath(root, id);
    assert.equal(file, join(root, 'knowledge-private', `${id}.md`));
    assert.ok(!privateVisibleRoot(root).split(/[\\/]/).some((seg) => seg.startsWith('.')));
    assert.ok(existsSync(file));
    // 可见目录里没有任何点开头的路径段；机器字段只落在侧车。
    const visibleText = readFileSync(file, 'utf8');
    assert.ok(!visibleText.includes('syncedVersion'));
    const sidecar = readEntrySidecar(root, id);
    assert.equal(sidecar.version, 1);
    assert.equal(sidecar.syncedVersion, 1);
    assert.equal(sidecar.syncedDigest, sidecar.fileDigest);
    assert.equal(sidecar.writer, 'agent');
    assert.equal(readIndex(root).count, 1);

    // §4.2.1：level 是共用枚举，私有层可保存 repo 级本地候选（迁移后发布候选需要）。
    const repoEntry = entryOf('kb-private-repo', { level: 'repo' });
    const repoAccepted = await writePrivateEntry(root, repoEntry, { body: 'repo 级本地候选。' });
    assert.equal(repoAccepted.ok, true);
    assert.equal(readIndex(root).count, 2);
    assert.equal(readEntrySidecar(root, 'kb-private-repo').version, 1);

    // 非法枚举：不落文件、不落索引、不落侧车。
    const bad = { ...entryOf('kb-private-bad', { level: 'workspace' }), level: 'global' };
    const rejected = await writePrivateEntry(root, bad, { body: '不应落盘' });
    assert.equal(rejected.ok, false);
    assert.ok(rejected.errors.some((e) => e.code === 'LEVEL_NOT_PRIVATE' || e.code === 'ENUM_INVALID'));
    assert.equal(existsSync(privateEntryPath(root, 'kb-private-bad')), false);
    assert.equal(readIndex(root).count, 2);
    assert.equal(readEntrySidecar(root, 'kb-private-bad'), null);
  } finally {
    cleanup(root);
  }
});

test('#336 H4：外部保存带 hits/feedback 机器字段被拒且侧车/索引/原文零变化', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-h4';
    const created = await writePrivateEntry(root, entryOf(id, { title: '机器字段' }), { body: '正文。' });
    assert.equal(created.ok, true);
    const file = privateEntryPath(root, id);
    const sidecarBefore = readEntrySidecar(root, id);
    const indexBefore = readIndex(root);
    const withMachine = entryText(id, { title: '外部保存', body: '外部正文。' })
      .replace('formatVersion: 2\n', 'formatVersion: 2\nhits: 3\nfeedback:\n  hits: 5\n');
    writeFileSync(file, withMachine);
    const rejected = await ingestExternalFile(root, file);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'MACHINE_FIELD_IN_HUMAN_DOC');
    assert.equal(rejected.retryable, false);
    assert.deepEqual(readEntrySidecar(root, id), sidecarBefore, '侧车不得因机器字段保存而变化');
    assert.deepEqual(readIndex(root), indexBefore, '索引不得因机器字段保存而变化');
    assert.equal(readFileSync(file, 'utf8'), withMachine, '用户原文不被覆盖');
    assert.equal(readEntrySidecar(root, id).hits, undefined);
  } finally {
    cleanup(root);
  }
});

test('#336 H2：无 baseHash 外部编辑基线判定、旧缓冲/核心前进冲突、显式裁决', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-h2';
    const v1 = await writePrivateEntry(root, entryOf(id, { title: '原始' }), { body: '原始正文。' });
    assert.equal(v1.ok, true);
    const v1Text = readFileSync(privateEntryPath(root, id), 'utf8');

    // 外部编辑（无 baseHash）：当前版本 == 同步版本 → 采纳为 version+1 writer:external。
    const v2Text = entryText(id, { title: '外部改', body: '外部正文。' });
    writeFileSync(privateEntryPath(root, id), v2Text);
    const adopted = await ingestExternalFile(root, privateEntryPath(root, id));
    assert.equal(adopted.ok, true);
    assert.equal(adopted.status, 'adopted');
    assert.equal(adopted.version, 2);
    let sidecar = readEntrySidecar(root, id);
    assert.equal(sidecar.writer, 'external');
    assert.equal(sidecar.version, 2);
    assert.equal(sidecar.parentVersion, 1);
    assert.equal(sidecar.syncedVersion, 2);
    assert.equal(sidecar.syncedDigest, fileDigest(v2Text));

    // 核心前进（带 baseHash）→ version 3，但同步指针仍停在 2。
    const core = await writePrivateEntry(root, entryOf(id, { title: '核心改' }), { body: '核心正文。', baseHash: adopted.entryHash });
    assert.equal(core.ok, true);
    assert.equal(core.version, 3);
    sidecar = readEntrySidecar(root, id);
    assert.equal(sidecar.syncedVersion, 2);
    const v3Text = readFileSync(privateEntryPath(root, id), 'utf8');

    // 旧缓冲重放（内容等于版本链旧快照）：判冲突，canonical 不推进、原文不被覆盖。
    writeFileSync(privateEntryPath(root, id), v1Text);
    const oldReplay = await ingestExternalFile(root, privateEntryPath(root, id));
    assert.equal(oldReplay.ok, false);
    assert.equal(oldReplay.code, 'EXTERNAL_SAVE_CONFLICT');
    assert.equal(oldReplay.conflict, 'external-save');
    sidecar = readEntrySidecar(root, id);
    assert.equal(sidecar.conflict, 'external-save');
    assert.equal(sidecar.version, 3);
    assert.equal(sidecar.conflictSnapshots.canonical.version, 3);
    assert.equal(sidecar.conflictSnapshots.canonical.text, v3Text);
    assert.equal(sidecar.conflictSnapshots.external.text, v1Text);
    assert.equal(readIndex(root).entries[id].version, 3);

    // 核心已前进时的全新外部保存同样判冲突（基线不可证明，不自动覆盖）。
    const v5Text = entryText(id, { title: '另一外部改', body: '另一外部正文。' });
    writeFileSync(privateEntryPath(root, id), v5Text);
    const freshConflict = await ingestExternalFile(root, privateEntryPath(root, id));
    assert.equal(freshConflict.ok, false);
    assert.equal(freshConflict.code, 'EXTERNAL_SAVE_CONFLICT');
    assert.equal(readEntrySidecar(root, id).conflictSnapshots.external.text, v5Text);

    // 显式裁决取外部：作为新版本入链、推进同步指针、清冲突。
    const resolved = await resolveConflict(root, id, { choice: 'external' });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.version, 4);
    assert.equal(readFileSync(privateEntryPath(root, id), 'utf8'), v5Text);
    sidecar = readEntrySidecar(root, id);
    assert.equal(sidecar.conflict, undefined);
    assert.equal(sidecar.syncedVersion, 4);
    assert.equal(sidecar.syncedDigest, fileDigest(v5Text));
    assert.equal(readIndex(root).entries[id].version, 4);

    // 版本链恢复：恢复到 v1 作为新版本入链。
    const restored = await restorePrivateVersion(root, id, 1);
    assert.equal(restored.ok, true);
    assert.equal(restored.version, 5);
    assert.equal(readFileSync(privateEntryPath(root, id), 'utf8'), v1Text);
  } finally {
    cleanup(root);
  }
});

test('#336 H1/H8：半文件零副作用、完整后收敛；对账幂等且不改核心原文', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-h1';
    const v1 = entryText(id, { title: '完整一', body: '完整正文一。' });
    const created = await writePrivateEntry(root, entryOf(id, { title: '完整一' }), { body: '完整正文一。' });
    assert.equal(created.ok, true);
    const indexBefore = readIndex(root);
    const sidecarBefore = readEntrySidecar(root, id);

    // 半文件（frontmatter 未闭合）→ INCOMPLETE + 退避，侧车/索引零变化。
    const half = v1.slice(0, Math.floor(v1.length / 2));
    writeFileSync(privateEntryPath(root, id), half);
    const incomplete = await ingestExternalFile(root, privateEntryPath(root, id));
    assert.equal(incomplete.ok, false);
    assert.equal(incomplete.status, 'incomplete');
    assert.equal(incomplete.code, 'INCOMPLETE');
    assert.equal(incomplete.retryable, true);
    assert.ok(incomplete.backoffMs >= 1000);
    assert.deepEqual(readIndex(root), indexBefore);
    assert.deepEqual(readEntrySidecar(root, id), sidecarBefore);

    // 完整文件 + 对账 → 收敛为 version+1。
    const v2 = entryText(id, { title: '完整二', body: '完整正文二。' });
    writeFileSync(privateEntryPath(root, id), v2);
    const reconciled = await reconcilePrivateEntries(root);
    assert.equal(reconciled.ok, true);
    assert.equal(reconciled.index.count, 1);
    assert.equal(readEntrySidecar(root, id).version, 2);
    const state = readReconcileState(root);
    assert.equal(state.entryCount, 1);
    assert.equal(state.digests[`${id}.md`], fileDigest(v2));
    assert.ok(state.fingerprint);

    // 再次对账幂等：版本不变、不产生新版本。
    const again = await reconcilePrivateEntries(root);
    assert.equal(again.ok, true);
    assert.equal(readEntrySidecar(root, id).version, 2);
    const stable = again.results.find((r) => r.filePath === `${id}.md`);
    assert.equal(stable.status, 'unchanged');
    // 同文件重复 ingest 幂等：语义不变不写侧车、不写 index。
    const indexPath = join(sidecarRoot(root), 'index.json');
    const indexTextBefore = readFileSync(indexPath, 'utf8');
    const sidecarTextBefore = readFileSync(entrySidecarPath(root, id), 'utf8');
    const repeat = await ingestExternalFile(root, privateEntryPath(root, id));
    assert.equal(repeat.status, 'unchanged');
    assert.equal(readFileSync(indexPath, 'utf8'), indexTextBefore, 'index 不应被重复写');
    assert.equal(readFileSync(entrySidecarPath(root, id), 'utf8'), sidecarTextBefore, '侧车不应被重复写');

    // 核心写入后对账不覆盖原文、不升版本。
    const coreWrite = await writePrivateEntry(root, entryOf(id, { title: '核心三' }), { body: '核心正文三。', baseHash: again.index.entries[id].entryHash });
    assert.equal(coreWrite.ok, true);
    const afterCore = readFileSync(privateEntryPath(root, id), 'utf8');
    await reconcilePrivateEntries(root);
    assert.equal(readFileSync(privateEntryPath(root, id), 'utf8'), afterCore);
    assert.equal(readEntrySidecar(root, id).version, 3);
  } finally {
    cleanup(root);
  }
});

test('#336 H2 回归：外部已保存未入索引时，磁盘与侧车 canonical 不一致即拒写且不覆盖', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-disk-baseline';
    const v1 = await writePrivateEntry(root, entryOf(id, { title: '原始' }), { body: '原始正文。' });
    assert.equal(v1.ok, true);
    const canonicalText = readFileSync(privateEntryPath(root, id), 'utf8');
    const externalText = entryText(id, { title: '外部保存', body: '外部正文。' });
    writeFileSync(privateEntryPath(root, id), externalText);

    // 旧 baseHash 与磁盘基线任一不一致都必须拒写：canonical 是侧车 v1，磁盘外部内容只进冲突现场。
    const stale = await writePrivateEntry(root, entryOf(id, { title: 'Agent写' }), {
      body: 'Agent正文。',
      baseHash: v1.entryHash,
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, 'BASE_HASH_MISMATCH');
    assert.equal(readFileSync(privateEntryPath(root, id), 'utf8'), externalText, '外部原文不得被覆盖');
    const sidecar = readEntrySidecar(root, id);
    assert.equal(sidecar.conflict, 'base-hash');
    assert.equal(sidecar.conflictSnapshots.canonical.text, canonicalText, 'canonical 仍是侧车当前版本');
    assert.equal(sidecar.conflictSnapshots.external.text, externalText, '外部磁盘内容必须进冲突现场');
    assert.ok(!sidecar.history.some((h) => h.text === externalText), '未采纳的外部内容不得覆盖版本链');

    // 以磁盘当前内容 hash 为基线同样不行：磁盘 != 侧车 canonical。
    const parsed = parseEntry(externalText, { filename: `${id}.md` });
    assert.equal(parsed.ok, true);
    const diskHash = entryHashV2(parsed.entry, parsed.body);
    const diskBaseline = await writePrivateEntry(root, entryOf(id, { title: 'Agent写' }), {
      body: 'Agent正文。',
      baseHash: diskHash,
    });
    assert.equal(diskBaseline.ok, false);
    assert.equal(diskBaseline.code, 'BASE_HASH_MISMATCH');
    assert.equal(readFileSync(privateEntryPath(root, id), 'utf8'), externalText, '外部原文仍不得被覆盖');

    // 先让外部保存入索引（version 2），再以 canonical hash 写入才成立，外部基线留在版本链。
    const ingested = await ingestExternalFile(root, privateEntryPath(root, id));
    assert.equal(ingested.ok, true);
    assert.equal(ingested.version, 2);
    const written = await writePrivateEntry(root, entryOf(id, { title: 'Agent写' }), {
      body: 'Agent正文。',
      baseHash: ingested.entryHash,
    });
    assert.equal(written.ok, true);
    assert.ok(readEntrySidecar(root, id).history.some((h) => h.text === externalText));
  } finally {
    cleanup(root);
  }
});

test('#336 H2 回归：旧缓冲写回磁盘 A 时以 A 的 hash 写 C 失败，canonical B 仍在版本链可恢复', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-old-buffer';
    const v1 = await writePrivateEntry(root, entryOf(id, { title: '原始' }), { body: '原始正文。' });
    assert.equal(v1.ok, true);
    const v1Text = readFileSync(privateEntryPath(root, id), 'utf8');
    const v2 = await writePrivateEntry(root, entryOf(id, { title: '核心B' }), {
      body: '核心B正文。',
      baseHash: v1.entryHash,
    });
    assert.equal(v2.ok, true);
    assert.equal(v2.version, 2);
    const bText = readFileSync(privateEntryPath(root, id), 'utf8');
    const parsedB = parseEntry(bText, { filename: `${id}.md` });
    const bHash = entryHashV2(parsedB.entry, parsedB.body);

    // Obsidian 旧缓冲把 v1（A）写回磁盘，尚未入索引。
    writeFileSync(privateEntryPath(root, id), v1Text);
    const parsedA = parseEntry(v1Text, { filename: `${id}.md` });
    const aHash = entryHashV2(parsedA.entry, parsedA.body);

    // Agent 以磁盘 A 的 hash 写 C：必须失败，B 不得从 canonical/版本链消失。
    const c = await writePrivateEntry(root, entryOf(id, { title: 'AgentC' }), {
      body: 'AgentC正文。',
      baseHash: aHash,
    });
    assert.equal(c.ok, false);
    assert.equal(c.code, 'BASE_HASH_MISMATCH');
    const sidecar = readEntrySidecar(root, id);
    assert.equal(sidecar.version, 2);
    assert.equal(sidecar.entryHash, bHash);
    assert.ok(sidecar.history.some((h) => h.version === 2 && h.text === bText), 'B 快照仍在版本链');
    assert.equal(sidecar.conflictSnapshots.canonical.text, bText, 'canonical 快照必须是 B');
    assert.equal(sidecar.conflictSnapshots.external.text, v1Text, '磁盘 A 只进冲突现场');
    assert.equal(readFileSync(privateEntryPath(root, id), 'utf8'), v1Text, '磁盘内容不得被静默覆盖');

    // 恢复 canonical B：新版本写回磁盘，B 可恢复。
    const restored = await restorePrivateVersion(root, id, 2);
    assert.equal(restored.ok, true);
    assert.equal(readFileSync(privateEntryPath(root, id), 'utf8'), bText);
  } finally {
    cleanup(root);
  }
});

test('#336 私有 level 闭集：外部文件与 merged 裁决中的非法 level 一律拒绝且零副作用', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-level';
    const created = await writePrivateEntry(root, entryOf(id, { title: '原版' }), { body: '原版正文。' });
    assert.equal(created.ok, true);
    const file = privateEntryPath(root, id);
    const indexBefore = readIndex(root);

    // 外部文件非法 level → 拒收，侧车/索引/原文零变化。
    const repoText = entryText(id, { level: 'global', title: '外部非法', body: '外部非法正文。' });
    writeFileSync(file, repoText);
    const sidecarBefore = readEntrySidecar(root, id);
    const ingested = await ingestExternalFile(root, file);
    assert.equal(ingested.ok, false);
    assert.equal(ingested.status, 'invalid');
    assert.ok(ingested.errors?.some((e) => e.code === 'ENUM_INVALID' || e.code === 'LEVEL_NOT_PRIVATE'), JSON.stringify(ingested));
    assert.deepEqual(readEntrySidecar(root, id), sidecarBefore);
    assert.deepEqual(readIndex(root), indexBefore);
    assert.equal(readFileSync(file, 'utf8'), repoText);

    // 恢复合法内容后制造冲突，merged 文本带非法 level → 拒绝且不写盘。
    writeFileSync(file, entryText(id, { title: '外部冲突', body: '外部冲突正文。' }));
    const adopted = await ingestExternalFile(root, file);
    assert.equal(adopted.ok, true);
    const core = await writePrivateEntry(root, entryOf(id, { title: '核心改' }), {
      body: '核心正文。',
      baseHash: adopted.entryHash,
    });
    assert.equal(core.ok, true);
    writeFileSync(file, entryText(id, { title: '外部又改', body: '外部又改正文。' }));
    const conflicted = await ingestExternalFile(root, file);
    assert.equal(conflicted.code, 'EXTERNAL_SAVE_CONFLICT');
    const diskBefore = readFileSync(file, 'utf8');
    const sidecarConflictBefore = readEntrySidecar(root, id);
    const merged = await resolveConflict(root, id, {
      choice: 'merged',
      text: entryText(id, { level: 'global', title: '合并非法', body: '合并非法正文。' }),
    });
    assert.equal(merged.ok, false);
    assert.ok(merged.errors?.some((e) => e.code === 'ENUM_INVALID' || e.code === 'LEVEL_NOT_PRIVATE'), JSON.stringify(merged));
    assert.equal(readFileSync(file, 'utf8'), diskBefore);
    assert.deepEqual(readEntrySidecar(root, id), sidecarConflictBefore);
  } finally {
    cleanup(root);
  }
});

test('#336 H6/H9：baseHash 冲突、改名拒收保留旧索引、修复文件名', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-h6';
    const created = await writePrivateEntry(root, entryOf(id, { title: '原标题' }), { body: '原正文。' });
    assert.equal(created.ok, true);
    const originalText = readFileSync(privateEntryPath(root, id), 'utf8');
    const oldHash = created.entryHash;

    // 另一写者先改 → 当前 entryHash 变了。
    const first = await writePrivateEntry(root, entryOf(id, { title: '先改' }), { body: '先改正文。', baseHash: oldHash });
    assert.equal(first.ok, true);

    // 拿旧 baseHash 的写者：冲突，不覆盖原文，保留双方快照。
    const stale = await writePrivateEntry(root, entryOf(id, { title: '后改' }), { body: '后改正文。', baseHash: oldHash });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, 'BASE_HASH_MISMATCH');
    assert.equal(stale.currentVersion, 2);
    const afterStale = readFileSync(privateEntryPath(root, id), 'utf8');
    assert.ok(afterStale.includes('先改'));
    const sidecar = readEntrySidecar(root, id);
    assert.equal(sidecar.conflict, 'base-hash');
    assert.ok(sidecar.conflictSnapshots.canonical.text.includes('先改'));
    assert.ok(sidecar.conflictSnapshots.external.text.includes('后改'));
    assert.notEqual(originalText, afterStale);

    // 缺 baseHash：拒绝且零副作用。
    const noBase = await writePrivateEntry(root, entryOf(id, { title: '缺base' }), { body: '缺 base。' });
    assert.equal(noBase.ok, false);
    assert.equal(noBase.code, 'BASE_HASH_REQUIRED');

    // 文件名改名但 id 不变 → Ingress 拒 ID_FILENAME_MISMATCH，索引保留旧 id。
    const renamed = join(privateVisibleRoot(root), 'renamed-file.md');
    renameSync(privateEntryPath(root, id), renamed);
    const rejected = await ingestExternalFile(root, renamed);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'ID_FILENAME_MISMATCH');
    assert.ok(readIndex(root).entries[id]);

    // 周期对账不能把改名误判为删除：不落墓碑、旧索引保留（H9）。
    const afterRenameReconcile = await reconcilePrivateEntries(root);
    assert.equal(afterRenameReconcile.ok, true);
    assert.ok(readIndex(root).entries[id], '改名后对账仍保留旧索引');
    assert.equal(readEntrySidecar(root, id).tombstone, undefined, '改名后对账不得落墓碑');

    // 显式修复文件名：只能改回 `<id>.md`，id 不变。
    const repaired = await repairPrivateFilename(root, id);
    assert.equal(repaired.ok, true);
    assert.equal(repaired.status, 'repaired');
    assert.equal(repaired.to, `${id}.md`);
    assert.equal(repaired.idUnchanged, true);
    assert.ok(existsSync(privateEntryPath(root, id)));
    assert.ok(!existsSync(renamed));
    const reingest = await ingestExternalFile(root, privateEntryPath(root, id));
    assert.equal(reingest.status, 'unchanged');

    // 冲突标记（base-hash）在带正确 baseHash 的成功写入后清除，旧快照不残留。
    const currentHash = readIndex(root).entries[id].entryHash;
    const fixed = await writePrivateEntry(root, entryOf(id, { title: '修好' }), { body: '修好正文。', baseHash: currentHash });
    assert.equal(fixed.ok, true);
    const fixedSidecar = readEntrySidecar(root, id);
    assert.equal(fixedSidecar.conflict, undefined);
    assert.equal(fixedSidecar.conflictSnapshots, undefined);
    assert.equal(fixedSidecar.version, fixed.version);
  } finally {
    cleanup(root);
  }
});

test('#336 H11/H12：索引可重建（重建后自愈）、删除墓碑防复活、敏感只记类别', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-h11';
    const text = entryText(id, { title: '索引', body: '正文。' });
    const created = await writePrivateEntry(root, entryOf(id, { title: '索引' }), { body: '正文。' });
    assert.equal(created.ok, true);

    // 索引缓存被清空/删除 → reconcile 从侧车重建，条目实体与摘要指纹一致。
    const indexPath = join(sidecarRoot(root), 'index.json');
    assert.ok(existsSync(indexPath));
    unlinkSync(indexPath);
    const rebuilt = await reconcilePrivateEntries(root);
    assert.equal(rebuilt.ok, true);
    assert.equal(rebuilt.index.count, 1);
    assert.equal(rebuilt.index.entries[id].entryHash, created.entryHash);
    assert.equal(readIndex(root).count, 1);
    const state = readReconcileState(root);
    assert.equal(state.entryCount, 1);
    assert.equal(state.fingerprint, rebuilt.index.fingerprint);

    // 删除条目：侧车墓碑 + 索引移除 + 文件删除；重放旧内容不复活。
    const removed = await deletePrivateEntry(root, id);
    assert.equal(removed.ok, true);
    assert.equal(removed.status, 'deleted');
    assert.equal(existsSync(privateEntryPath(root, id)), false);
    assert.equal(readIndex(root).count, 0);
    const tombstone = readEntrySidecar(root, id).tombstone;
    assert.equal(tombstone.fileDigest, created.fileDigest);

    writeFileSync(privateEntryPath(root, id), text);
    const replay = await ingestExternalFile(root, privateEntryPath(root, id));
    assert.equal(replay.ok, false);
    assert.equal(replay.code, 'TOMBSTONED');
    assert.equal(readIndex(root).count, 0);
    writeFileSync(privateEntryPath(root, id), text);
    const reconcileReplay = await reconcilePrivateEntries(root);
    assert.equal(reconcileReplay.index.count, 0);

    // 敏感命中：只记类别，不记样本；索引不含敏感原文。
    const secretId = 'kb-private-secret';
    // 拆开写，避免源码被 secret-in-code 判据误命中（运行时仍是待检样本）。
    const secret = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const written = await writePrivateEntry(root, entryOf(secretId, { title: '敏感' }), {
      body: `包含 ${secret} 的正文。`,
    });
    assert.equal(written.ok, true);
    assert.ok(written.sensitive.length > 0);
    const sensitiveField = readEntrySidecar(root, secretId).sensitive;
    assert.equal(sensitiveField.flagged, true);
    assert.ok(sensitiveField.kinds.length > 0);
    assert.ok(!JSON.stringify(sensitiveField).includes(secret));
    assert.ok(!readFileSync(indexPath, 'utf8').includes(secret));
    assert.ok(readFileSync(privateEntryPath(root, secretId), 'utf8').includes(secret));
  } finally {
    cleanup(root);
  }
});

test('#336 收口：scopeEnv 值 trim 后 hash 等价；sidecar 拒绝含 .. 的 id', () => {
  const a = parseEntry(entryText('kb-private-env', { scopeEnv: '{"os":"windows","runtime":"node-22"}' }));
  const b = parseEntry(entryText('kb-private-env', { scopeEnv: '{"os":"  windows ","runtime":" node-22 "}' }));
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(entryHashV2(a.entry, a.body), entryHashV2(b.entry, b.body));

  assert.throws(() => entrySidecarPath(makeRoot(), 'a..b'), (error) => error?.code === 'INVALID_ID');
});

test('#336 H11：索引与文件同时消失时不按侧车重建幽灵条目', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-ghost';
    const created = await writePrivateEntry(root, entryOf(id), { body: '正文。' });
    assert.equal(created.ok, true);
    unlinkSync(privateEntryPath(root, id));
    unlinkSync(join(sidecarRoot(root), 'index.json'));
    const reconciled = await reconcilePrivateEntries(root);
    assert.equal(reconciled.ok, true);
    assert.equal(reconciled.index.count, 0);
    assert.equal(readIndex(root).entries[id], undefined);
    assert.ok(readEntrySidecar(root, id).tombstone);
  } finally {
    cleanup(root);
  }
});

test('#336 H1/H11 回归：索引缺失 + 半文件（截断在 id 行前）对账不得删原文/落墓碑，文件真删才清', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-truncated';
    const created = await writePrivateEntry(root, entryOf(id, { title: '半文件' }), { body: '半文件正文。' });
    assert.equal(created.ok, true);
    const file = privateEntryPath(root, id);
    const fullText = readFileSync(file, 'utf8');
    const truncated = fullText.slice(0, fullText.indexOf('id:'));
    writeFileSync(file, truncated);
    unlinkSync(join(sidecarRoot(root), 'index.json'));

    const reconciled = await reconcilePrivateEntries(root);
    assert.equal(reconciled.ok, true);
    assert.equal(existsSync(file), true, '半文件实体不得被删除');
    assert.equal(readFileSync(file, 'utf8'), truncated, '半文件原文不得被改写');
    const sidecar = readEntrySidecar(root, id);
    assert.equal(sidecar.tombstone, undefined, '解析不出 id 不得落墓碑');
    assert.equal(sidecar.entryHash, created.entryHash, '侧车 canonical 保持不变');
    assert.equal(readIndex(root).entries[id]?.entryHash, created.entryHash, '索引应按侧车重建恢复');
    const outcome = reconciled.results.find((r) => r.filePath === `${id}.md`);
    assert.equal(outcome.status, 'incomplete');

    // 文件实体确实不存在了才走删除墓碑。
    unlinkSync(file);
    const removed = await reconcilePrivateEntries(root);
    assert.equal(removed.ok, true);
    assert.equal(readIndex(root).entries[id], undefined);
    assert.ok(readEntrySidecar(root, id).tombstone, '文件真删后落墓碑');
  } finally {
    cleanup(root);
  }
});

test('#336 并发回归：ingest 在锁内稳定读，持锁期间改写磁盘则采纳最终磁盘内容', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-race';
    const created = await writePrivateEntry(root, entryOf(id, { title: '初版' }), { body: '初版正文。' });
    assert.equal(created.ok, true);
    const file = privateEntryPath(root, id);
    const xText = entryText(id, { title: 'external X', body: 'X 正文。' });
    const aText = entryText(id, { title: 'final A', body: 'A 正文。' });
    const parsedA = parseEntry(aText, { filename: `${id}.md` });
    const aHash = entryHashV2(parsedA.entry, parsedA.body);

    let ingestPromise;
    await withPrivateStoreLock(root, async () => {
      writeFileSync(file, xText);
      // ingest 先起跑但在锁外等锁；持锁期间磁盘被改写为 A，释放后必须读到 A 而不是 X。
      ingestPromise = ingestExternalFile(root, file);
      await new Promise((resolve) => setTimeout(resolve, 80));
      writeFileSync(file, aText);
    });
    const result = await ingestPromise;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.status, 'adopted');
    assert.equal(result.entryHash, aHash);
    const diskParsed = parseEntry(readFileSync(file, 'utf8'), { filename: `${id}.md` });
    assert.equal(entryHashV2(diskParsed.entry, diskParsed.body), aHash);
    assert.equal(readIndex(root).entries[id].entryHash, aHash, '索引 entryHash 必须等于磁盘最终 hash');
  } finally {
    cleanup(root);
  }
});

test('#336 低危回归：parseErrorKind 对照 codec 实际错误码（超行数/超深嵌套/超大文件均 invalid 不可重试）', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-parse-kind';
    const created = await writePrivateEntry(root, entryOf(id, { title: '原版' }), { body: '原版正文。' });
    assert.equal(created.ok, true);
    const file = privateEntryPath(root, id);
    const sidecarBefore = readEntrySidecar(root, id);
    const indexBefore = readIndex(root);

    const tooManyLines = entryText(id, { title: '超行', body: Array.from({ length: 2100 }, () => '行').join('\n') });
    writeFileSync(file, tooManyLines);
    const linesResult = await ingestExternalFile(root, file);
    assert.equal(linesResult.ok, false);
    assert.equal(linesResult.status, 'invalid');
    assert.equal(linesResult.code, 'TOO_MANY_LINES');
    assert.equal(linesResult.retryable, false);

    const tooDeep = [
      '---',
      'formatVersion: 2',
      `id: ${id}`,
      'deep:',
      '  a:',
      '    b:',
      '      c:',
      '        d:',
      '          e: 1',
      '---',
      '',
      '正文。',
    ].join('\n');
    writeFileSync(file, tooDeep);
    const deepResult = await ingestExternalFile(root, file);
    assert.equal(deepResult.ok, false);
    assert.equal(deepResult.status, 'invalid');
    assert.equal(deepResult.code, 'NESTING_TOO_DEEP');
    assert.equal(deepResult.retryable, false);

    const tooLarge = entryText(id, { title: '超大', body: 'x'.repeat(256 * 1024 + 1) });
    writeFileSync(file, tooLarge);
    const largeResult = await ingestExternalFile(root, file);
    assert.equal(largeResult.ok, false);
    assert.equal(largeResult.status, 'invalid');
    assert.equal(largeResult.code, 'FILE_TOO_LARGE');
    assert.equal(largeResult.retryable, false);

    // 确定性拒绝全程零副作用（侧车/索引不变）。
    assert.deepEqual(readEntrySidecar(root, id), sidecarBefore);
    assert.deepEqual(readIndex(root), indexBefore);
  } finally {
    cleanup(root);
  }
});

test('#336 H12：打开 vault 保存私有条目后主工作树仍干净', async () => {
  const root = mkdtempSync(join(tmpdir(), 's2-git-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    writeFileSync(join(root, '.gitignore'), readFileSync(new URL('../.gitignore', import.meta.url), 'utf8'));
    execFileSync('git', ['add', '.gitignore'], { cwd: root });
    execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'], { cwd: root });
    mkdirSync(join(root, '.Concerto', 'memory'), { recursive: true });
    mkdirSync(join(root, '.obsidian'), { recursive: true });
    writeFileSync(join(root, '.obsidian', 'app.json'), '{}');

    const id = 'kb-private-git';
    const created = await writePrivateEntry(root, entryOf(id, { title: '初版' }), { body: '初版正文。' });
    assert.equal(created.ok, true);

    // 模拟 Obsidian 打开 vault 并保存私有条目 → 外部编辑入索引。
    const saved = entryText(id, { title: 'vault保存', body: 'vault 保存正文。' });
    writeFileSync(privateEntryPath(root, id), saved);
    const ingested = await ingestExternalFile(root, privateEntryPath(root, id));
    assert.equal(ingested.ok, true);

    const status = execFileSync('git', ['status', '--porcelain', '-uall'], { cwd: root, encoding: 'utf8' });
    assert.equal(status.trim(), '');

    // mergeStatus 真正跑一遍：主目录干净 → 不报 USER_DRIFT。
    await upsertIssue(root, { id: '336', status: 'REVIEW', title: 'H12 私有层' });
    const mergeTool = buildMergeTool({ workDir: () => root, runCommand });
    const checked = await mergeTool.execute({ id: '336', action: 'status' }, { agent: null });
    assert.match(checked.report, /漂移：无/, checked.report);
    assert.ok(!checked.report.includes('USER_DRIFT'), checked.report);
  } finally {
    cleanup(root);
  }
});

test('#336 H1 watcher：可见目录晚建（pollMs=0）仍能接住文件', async () => {
  const root = makeRoot();
  const events = [];
  const watcher = startPrivateWatcher(root, { debounceMs: 10, onChange: (e) => events.push(e) });
  try {
    const id = 'kb-private-late';
    await new Promise((r) => setTimeout(r, 50));
    mkdirSync(privateVisibleRoot(root), { recursive: true });
    writeFileSync(join(privateVisibleRoot(root), `${id}.md`), entryText(id, { title: '晚建', body: '晚建正文。' }));
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !events.some((e) => e.type === 'ingest' && e.result?.ok === true)) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(events.some((e) => e.type === 'ingest' && e.result?.ok === true), JSON.stringify(events));
    assert.equal(readIndex(root).entries[id].version, 1);
  } finally {
    watcher.close();
    cleanup(root);
  }
});

test('#336 H1 watcher 冒烟：完整文件触发入索引，close 后可回收', async () => {
  const root = makeRoot();
  const events = [];
  const watcher = startPrivateWatcher(root, { debounceMs: 10, onChange: (e) => events.push(e) });
  try {
    const id = 'kb-private-watch';
    const v1 = entryText(id, { title: '旁观', body: '旁观正文。' });
    mkdirSync(privateVisibleRoot(root), { recursive: true });
    writeFileSync(join(privateVisibleRoot(root), `${id}.md`), v1);
    watcher.kick(join(privateVisibleRoot(root), `${id}.md`));
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !events.some((e) => e.type === 'ingest')) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(events.some((e) => e.type === 'ingest' && e.result?.ok === true), JSON.stringify(events));
    assert.equal(readIndex(root).entries[id].version, 1);
  } finally {
    watcher.close();
    cleanup(root);
  }
});

test('#336 四审回归：对账走稳定读，仍在写的半文件不采纳，完整稳定后收敛', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-settle';
    const created = await writePrivateEntry(root, entryOf(id, { title: '初版' }), { body: '初版正文。' });
    assert.equal(created.ok, true);
    const file = privateEntryPath(root, id);
    const full = entryText(id, { title: '新版', body: '新版完整正文。' });
    // frontmatter 已闭合、正文只有前缀的半文件，writer 仍在续写（稳定窗口内 size 变化）。
    const half = full.slice(0, full.indexOf('新版完整正文。') + 2);
    writeFileSync(file, half);
    const writer = setInterval(() => {
      try { appendFileSync(file, 'x'); } catch { /* ignore */ }
    }, 10);
    let during;
    try {
      during = await reconcilePrivateEntries(root);
    } finally {
      clearInterval(writer);
    }
    const outcome = during.results.find((r) => r.filePath === `${id}.md`);
    assert.equal(outcome.status, 'incomplete', JSON.stringify(outcome));
    assert.equal(outcome.code, 'UNSTABLE_READ');
    assert.equal(readEntrySidecar(root, id).version, created.version, '半文件不得推进版本');
    assert.equal(readIndex(root).entries[id].version, created.version, '半文件不得进索引');

    writeFileSync(file, full);
    const after = await reconcilePrivateEntries(root);
    const adopted = after.results.find((r) => r.filePath === `${id}.md`);
    assert.equal(adopted.ok, true, JSON.stringify(adopted));
    assert.equal(readEntrySidecar(root, id).version, created.version + 1);
    assert.equal(readEntrySidecar(root, id).fileDigest, fileDigest(full));
  } finally {
    cleanup(root);
  }
});

test('#336 四审回归：删除走统一落墓碑入口，改名不误删，默认 watcher 消费删除事件', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-del';
    const created = await writePrivateEntry(root, entryOf(id, { title: '待删' }), { body: '正文。' });
    assert.equal(created.ok, true);
    const file = privateEntryPath(root, id);

    // 改名（id 不变、文件名变）：旧路径 FILE_MISSING 不得误落墓碑。
    const renamed = join(privateVisibleRoot(root), 'renamed-del.md');
    renameSync(file, renamed);
    const skipped = await ingestExternalFile(root, file);
    assert.equal(skipped.ok, false);
    assert.equal(skipped.status, 'skipped');
    assert.equal(skipped.code, 'FILE_MISSING');
    assert.equal(readEntrySidecar(root, id).tombstone, undefined, '改名不得落墓碑');
    assert.ok(readIndex(root).entries[id], '改名不得移索引');
    renameSync(renamed, file);

    // 默认 watcher（pollMs=0）：unlink 事件即触发删除落墓碑/移索引。
    const events = [];
    const watcher = startPrivateWatcher(root, { debounceMs: 10, onChange: (e) => events.push(e) });
    try {
      await new Promise((r) => setTimeout(r, 50));
      unlinkSync(file);
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && !events.some((e) => e.result?.status === 'deleted')) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(events.some((e) => e.result?.status === 'deleted'), JSON.stringify(events));
      assert.ok(readEntrySidecar(root, id).tombstone, '删除事件应落墓碑');
      assert.equal(readIndex(root).entries[id], undefined, '删除事件应移索引');
    } finally {
      watcher.close();
    }
  } finally {
    cleanup(root);
  }
});

test('#336 四审回归：坏侧车只跳过该条目，不影响其余条目对账', async () => {
  const root = makeRoot();
  try {
    const badId = 'kb-private-bad-sidecar';
    const goodId = 'kb-private-good-sidecar';
    await writePrivateEntry(root, entryOf(badId, { title: '坏' }), { body: '坏正文。' });
    const good = await writePrivateEntry(root, entryOf(goodId, { title: '好' }), { body: '好正文。' });
    writeFileSync(entrySidecarPath(root, badId), '{ broken json');
    const nextText = entryText(goodId, { title: '好二', body: '好二正文。' });
    writeFileSync(privateEntryPath(root, goodId), nextText);

    const reconciled = await reconcilePrivateEntries(root);
    assert.equal(reconciled.ok, true);
    assert.ok(
      reconciled.errors.some((e) => e.filePath === `${badId}.md` && e.code === 'SIDECAR_CORRUPT'),
      JSON.stringify(reconciled.errors),
    );
    const badOutcome = reconciled.results.find((r) => r.filePath === `${badId}.md`);
    assert.equal(badOutcome.status, 'error');
    assert.equal(badOutcome.code, 'SIDECAR_CORRUPT');
    const goodOutcome = reconciled.results.find((r) => r.filePath === `${goodId}.md`);
    assert.equal(goodOutcome.ok, true, JSON.stringify(goodOutcome));
    assert.equal(readEntrySidecar(root, goodId).version, good.version + 1);
    assert.equal(readEntrySidecar(root, goodId).fileDigest, fileDigest(nextText));
  } finally {
    cleanup(root);
  }
});

test('#336 五审回归：external-save 冲突双向保留敏感告警（canonical 命中不被清、external 命中进快照）', async () => {
  const root = makeRoot();
  try {
    const secret = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');

    // 方向一：canonical 含 secret，被拒的外部保存不含 secret → canonical 告警不得被清。
    const idA = 'kb-private-sens-a';
    const a1 = await writePrivateEntry(root, entryOf(idA, { title: '含密' }), { body: `密钥 ${secret}` });
    assert.equal(a1.ok, true);
    assert.ok(readEntrySidecar(root, idA).sensitive?.kinds.length > 0);
    const a2 = await writePrivateEntry(root, entryOf(idA, { title: '含密二' }), {
      body: `密钥仍是 ${secret}`,
      baseHash: a1.entryHash,
    });
    assert.equal(a2.ok, true);
    const aFile = privateEntryPath(root, idA);
    writeFileSync(aFile, entryText(idA, { title: '外部无密', body: '普通外部正文。' }));
    const aRes = await ingestExternalFile(root, aFile);
    assert.equal(aRes.status, 'conflict');
    assert.equal(aRes.code, 'EXTERNAL_SAVE_CONFLICT');
    const aSidecar = readEntrySidecar(root, idA);
    assert.equal(aSidecar.sensitive?.flagged, true, 'canonical 的敏感告警不得因被拒外部保存而清掉');
    assert.ok(aSidecar.sensitive.kinds.length > 0);
    assert.equal(aSidecar.conflictSnapshots.external.sensitive, undefined);
    assert.ok(aRes.conflictSensitive.canonical.length > 0);
    assert.equal(aRes.conflictSensitive.external.length, 0);

    // 方向二：canonical 非敏感，外部冲突保存含 secret → 命中写入冲突快照 + 并集告警。
    const idB = 'kb-private-sens-b';
    const b1 = await writePrivateEntry(root, entryOf(idB, { title: '普通' }), { body: '普通正文。' });
    assert.equal(b1.ok, true);
    const b2 = await writePrivateEntry(root, entryOf(idB, { title: '普通二' }), {
      body: '普通二正文。',
      baseHash: b1.entryHash,
    });
    assert.equal(b2.ok, true);
    assert.equal(readEntrySidecar(root, idB).sensitive, undefined);
    const bFile = privateEntryPath(root, idB);
    writeFileSync(bFile, entryText(idB, { title: '外部含密', body: `外部 ${secret}` }));
    const bRes = await ingestExternalFile(root, bFile);
    assert.equal(bRes.status, 'conflict');
    const bSidecar = readEntrySidecar(root, idB);
    assert.equal(bSidecar.sensitive?.flagged, true, '冲突快照里的外部命中应并入告警');
    assert.ok(bSidecar.sensitive.kinds.length > 0);
    assert.ok(bSidecar.conflictSnapshots.external.sensitive?.kinds.length > 0);
    assert.equal(bSidecar.conflictSnapshots.canonical.sensitive, undefined);
    assert.ok(bRes.conflictSensitive.external.length > 0);
    assert.equal(bRes.conflictSensitive.canonical.length, 0);
  } finally {
    cleanup(root);
  }
});

test('#336 五审回归：墓碑拒绝程序写复活、删除推进版本，仅显式 recreate（不持旧 baseHash）可重建', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-tomb-write';
    const v1 = await writePrivateEntry(root, entryOf(id, { title: '初版' }), { body: '初版正文。' });
    assert.equal(v1.ok, true);
    const removed = await deletePrivateEntry(root, id);
    assert.equal(removed.ok, true);
    const afterDelete = readEntrySidecar(root, id);
    assert.equal(afterDelete.version, v1.version + 1, '删除必须推进版本');
    assert.equal(afterDelete.tombstone.version, v1.version + 1);
    assert.equal(afterDelete.tombstone.parentVersion, v1.version);

    const stale = await writePrivateEntry(root, entryOf(id, { title: '旧基写' }), {
      body: '旧基正文。',
      baseHash: v1.entryHash,
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, 'TOMBSTONED');
    const plain = await writePrivateEntry(root, entryOf(id, { title: '普通写' }), { body: '普通正文。' });
    assert.equal(plain.ok, false);
    assert.equal(plain.code, 'TOMBSTONED');
    assert.equal(existsSync(privateEntryPath(root, id)), false, '被拒写不得复活文件');
    assert.equal(readIndex(root).entries[id], undefined, '被拒写不得复活索引');
    assert.ok(readEntrySidecar(root, id).tombstone);

    const recreateWithBase = await writePrivateEntry(root, entryOf(id, { title: '强行旧基' }), {
      body: '正文。',
      baseHash: v1.entryHash,
      recreate: true,
    });
    assert.equal(recreateWithBase.ok, false);
    assert.equal(recreateWithBase.code, 'BASE_HASH_MISMATCH');
    assert.equal(existsSync(privateEntryPath(root, id)), false);

    const recreated = await writePrivateEntry(root, entryOf(id, { title: '重建' }), {
      body: '重建正文。',
      recreate: true,
    });
    assert.equal(recreated.ok, true);
    assert.equal(recreated.status, 'recreated');
    assert.equal(recreated.version, v1.version + 2);
    assert.equal(existsSync(privateEntryPath(root, id)), true);
    assert.equal(readEntrySidecar(root, id).tombstone, undefined);
    assert.equal(readIndex(root).entries[id]?.entryHash, recreated.entryHash);
  } finally {
    cleanup(root);
  }
});

test('#336 五审回归：reconcile 稳定读后被删/改名，锁内再核对失败返回 retryable 且不采纳旧快照', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-reconcile-race';
    const created = await writePrivateEntry(root, entryOf(id, { title: '初版' }), { body: '初版正文。' });
    assert.equal(created.ok, true);
    const file = privateEntryPath(root, id);
    writeFileSync(file, entryText(id, { title: '新版', body: '新版正文。' }));

    // 稳定读的第三次 stat 成功后立刻删文件（模拟外部编辑器在 stableRead 与采纳之间删除/改名）。
    const origStat = fs.statSync;
    let targetStats = 0;
    fs.statSync = function patchedStat(target, ...rest) {
      const stat = origStat.call(this, target, ...rest);
      if (String(target) === String(file)) {
        targetStats += 1;
        if (targetStats === 3) {
          try { unlinkSync(file); } catch { /* ignore */ }
        }
      }
      return stat;
    };
    syncBuiltinESMExports();
    let reconciled;
    try {
      reconciled = await reconcilePrivateEntries(root);
    } finally {
      fs.statSync = origStat;
      syncBuiltinESMExports();
    }
    const outcome = reconciled.results.find((r) => r.filePath === `${id}.md`);
    assert.equal(outcome.status, 'incomplete', JSON.stringify(outcome));
    assert.equal(outcome.code, 'FILE_MISSING');
    assert.equal(outcome.retryable, true);
    assert.equal(readEntrySidecar(root, id).version, created.version, '被删文件不得采纳旧快照推进版本');
    assert.equal(readIndex(root).entries[id]?.entryHash, created.entryHash, '索引保留上一版有效条目');
    assert.equal(existsSync(file), false);

    const next = await reconcilePrivateEntries(root);
    assert.equal(next.index.count, 0, '下一轮对账按删除落墓碑/移索引');
    assert.ok(readEntrySidecar(root, id).tombstone);
  } finally {
    cleanup(root);
  }
});

test('#338 低危回归：显式 mainRoot 位于 git 仓库子目录时锁与数据根同源', async () => {
  const repo = mkdtempSync(join(tmpdir(), 's338-lockroot-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const sub = join(repo, 'sub');
    mkdirSync(join(sub, '.Concerto', 'memory'), { recursive: true });
    const id = 'kb-private-lockroot';

    let signalLocked;
    const locked = new Promise((resolve) => { signalLocked = resolve; });
    let releaseLock;
    const holdDone = new Promise((resolve) => { releaseLock = resolve; });
    const lockPromise = withPrivateStoreLock(sub, async () => {
      signalLocked();
      await holdDone;
    }, { mainRoot: sub });
    await locked;
    assert.equal(
      existsSync(join(sidecarRoot(sub), 'locks', 'private-store.lock')),
      true,
      '锁必须落在显式数据根下',
    );

    const writePromise = writePrivateEntry(repo, entryOf(id, { title: '锁根' }), {
      body: '锁根正文。',
      mainRoot: sub,
    });
    let settled = false;
    writePromise.then(() => { settled = true; }, () => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(settled, false, '子目录数据根持锁时写必须等待同一把锁');
    releaseLock();
    await lockPromise;
    const wrote = await writePromise;
    assert.equal(wrote.ok, true, JSON.stringify(wrote));

    assert.equal(existsSync(join(repo, '.Concerto')), false, '锁与数据不得漂到仓库根');
    assert.equal(existsSync(privateEntryPath(sub, id, { mainRoot: sub })), true);
  } finally {
    cleanup(repo);
  }
});

test('#338 低危回归：墓碑后外部新内容重建推进版本并保留历史链', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-tomb-rebuild';
    const file = privateEntryPath(root, id);
    const v1 = await writePrivateEntry(root, entryOf(id, { title: '初版' }), { body: '初版正文。' });
    assert.equal(v1.ok, true);
    writeFileSync(file, entryText(id, { title: '外部二版', body: '外部二版正文。' }));
    const v2 = await ingestExternalFile(root, file);
    assert.equal(v2.ok, true);
    assert.equal(v2.version, 2);
    const removed = await deletePrivateEntry(root, id);
    assert.equal(removed.ok, true);
    const afterDelete = readEntrySidecar(root, id);
    assert.equal(afterDelete.version, 3);

    writeFileSync(file, entryText(id, { title: '重建三', body: '重建正文。' }));
    const rebuilt = await ingestExternalFile(root, file);
    assert.equal(rebuilt.ok, true, JSON.stringify(rebuilt));
    assert.equal(rebuilt.status, 'adopted');
    assert.equal(rebuilt.version, afterDelete.version + 1);
    const sidecar = readEntrySidecar(root, id);
    assert.equal(sidecar.tombstone, undefined);
    assert.equal(sidecar.version, afterDelete.version + 1);
    assert.equal(sidecar.parentVersion, afterDelete.version);
    assert.deepEqual(sidecar.history.map((h) => h.version), [1, 2, afterDelete.version + 1]);
    assert.equal(sidecar.history.at(-1).parentVersion, afterDelete.version);
    assert.equal(readIndex(root).entries[id]?.version, afterDelete.version + 1);
  } finally {
    cleanup(root);
  }
});

test('#338 低危回归：仅排版变化同步历史快照 fileDigest，冲突 canonical 指向最新摘要', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-format-digest';
    const file = privateEntryPath(root, id);
    const v1Text = entryText(id, { title: '初版', body: '初版正文。' });
    const v1 = await writePrivateEntry(root, parseEntry(v1Text, { filename: `${id}.md` }).entry, {
      body: '初版正文。',
    });
    assert.equal(v1.ok, true);
    const v2 = await writePrivateEntry(root, entryOf(id, { title: '二版' }), {
      body: '二版正文。',
      baseHash: v1.entryHash,
    });
    assert.equal(v2.ok, true);
    assert.equal(v2.version, 2);

    const plainV2 = entryText(id, { title: '二版', body: '二版正文。' });
    const formattedV2 = plainV2.replace('title: 二版', 'title: "二版"');
    assert.notEqual(fileDigest(formattedV2), fileDigest(plainV2));
    const parsedPlain = parseEntry(plainV2, { filename: `${id}.md` });
    const parsedFormatted = parseEntry(formattedV2, { filename: `${id}.md` });
    assert.equal(entryHashV2(parsedFormatted.entry, parsedFormatted.body), entryHashV2(parsedPlain.entry, parsedPlain.body));
    writeFileSync(file, formattedV2);
    const formatOnly = await ingestExternalFile(root, file);
    assert.equal(formatOnly.ok, true, JSON.stringify(formatOnly));
    assert.equal(formatOnly.status, 'unchanged');
    const formattedDigest = fileDigest(formattedV2);
    const afterFormat = readEntrySidecar(root, id);
    assert.equal(afterFormat.history.find((h) => h.version === 2)?.fileDigest, formattedDigest);

    writeFileSync(file, v1Text);
    const conflict = await ingestExternalFile(root, file);
    assert.equal(conflict.status, 'conflict');
    const sidecar = readEntrySidecar(root, id);
    assert.equal(sidecar.conflictSnapshots.canonical.fileDigest, formattedDigest);
    assert.equal(sidecar.conflictSnapshots.canonical.text, formattedV2);
  } finally {
    cleanup(root);
  }
});

test('#338 低危回归：坏文件正文里的 id 不声明存活，不阻止消失条目落墓碑', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-badbody';
    const created = await writePrivateEntry(root, entryOf(id, { title: '待删' }), { body: '正文。' });
    assert.equal(created.ok, true);
    unlinkSync(privateEntryPath(root, id));
    writeFileSync(
      join(privateVisibleRoot(root), 'broken.md'),
      ['---', 'title: "坏文件"', '---', '', `id: ${id}`, ''].join('\n'),
    );

    const reconciled = await reconcilePrivateEntries(root);
    assert.equal(reconciled.ok, true);
    assert.ok(readEntrySidecar(root, id).tombstone, '坏文件正文里的 id 不得阻止删除');
    assert.equal(readIndex(root).entries[id], undefined);
  } finally {
    cleanup(root);
  }
});

test('#338 低危回归：合法 v2 frontmatter 声明的其他文件保护同 id 不落墓碑', async () => {
  const root = makeRoot();
  try {
    const id = 'kb-private-protect';
    const created = await writePrivateEntry(root, entryOf(id, { title: '受保护' }), { body: '正文。' });
    assert.equal(created.ok, true);
    const renamed = join(privateVisibleRoot(root), 'renamed-protect.md');
    renameSync(privateEntryPath(root, id), renamed);

    const reconciled = await reconcilePrivateEntries(root);
    assert.equal(reconciled.ok, true);
    assert.equal(readEntrySidecar(root, id).tombstone, undefined, '合法 frontmatter 声明必须保护该 id');
    assert.equal(readIndex(root).entries[id]?.entryHash, created.entryHash);
    assert.equal(existsSync(renamed), true);
  } finally {
    cleanup(root);
  }
});

void readPrivateIndex;
