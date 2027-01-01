import './helpers/coordinate-home.mjs';
/**
 * #326：闸的几条硬规则走真执行边界（真 git 仓库 + gitDouble 只答外层 git 命令）：
 * - 改受保护核心 → APPROVING（人工确认）且台账落状态；
 * - 删判据定义（id:/level:'FAIL' 行）→ PROTECTED_CORE_WEAKENED 硬拒，skipAudit 也绕不过；
 * - 跳过过期：账本里的旧 skip 到期后不再继承，落 expiredAt + skip_expire 事件。
 * 核心判定走判据子进程（guard 从 rulesRoot 读）：gitDouble 只答外层 git 命令，判据子进程委托真 runner。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand } from '../lib/runner.js';
import { upsertIssue, getIssue } from '../lib/concerto-store.js';
import { mergeWorkspace as rawMergeWorkspace } from '../lib/concerto-gates-merge.js';
import { ROOT_AGENT } from './helpers/root-agent.mjs';
// #326：skip* 身份闸只认根会话；本文件测受保护核心闸语义，统一以主 Agent 身份调。
const mergeWorkspace = (opts) => rawMergeWorkspace({ agent: ROOT_AGENT, ...opts });
import { eventsDir } from '../lib/concerto-memory-events.js';
import { gitDouble } from './git-double.mjs';
import {
  PROTECTED_CORE, protectedCoreHits, deriveProtectedCore, CORE_SEEDS,
} from '../lib/concerto-core-guard.js';
import { patchIdOf } from '../lib/concerto-worktree.js';
import { reviewSkipIdentity } from '../lib/concerto-skip-policy.js';
import { normalizeReview } from '../lib/concerto-review-parse.js';

const LIB_DIR = fileURLToPath(new URL('../lib/', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

const PASS_REVIEW = { verdict: 'PASS', by: 'r1', at: new Date().toISOString() };

const isCli = (command) => Array.isArray(command) && String(command[1] ?? '').includes('constraint-cli');
function gateFor(issueId, dir) {
  const dbl = gitDouble({ issueId, dir });
  return async (command, opts) => (isCli(command) ? runCommand(command, opts) : dbl(command, opts));
}

async function git(cwd, args) {
  // gate: safe cwd 是 mkdtempSync 现建的临时目录，args 全是本文件硬编码串，不接用户输入
  const r = await runCommand(`git -C "${cwd}" ${args}`, { cwd, timeoutMs: 60000 });
  assert.equal(r.code, 0, `git ${args} 失败：${r.stderr || r.stdout}`);
  return r;
}

async function makeRepo(files, edit) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-core-'));
  // gate: safe dir 由上一行 mkdtempSync 现建，其余是写死字面量
  const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  await git(dir, 'config user.email t@t');
  await git(dir, 'config user.name t');
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), body);
  }
  await git(dir, 'add -A');
  await git(dir, 'commit -q -m base');
  await git(dir, 'checkout -q -b issue-900');
  await edit(dir);
  await git(dir, 'add -A');
  await git(dir, 'commit -q -m change');
  return dir;
}

test('改受保护核心 → APPROVING，台账落状态', async () => {
  const dir = await makeRepo(
    { 'lib/concerto-gates-merge.js': '// core\n', 'lib/other.js': 'x\n' },
    (d) => writeFileSync(join(d, 'lib/concerto-gates-merge.js'), '// core\n// touched\n'),
  );
  const issue = await upsertIssue(dir, {
    id: '900', title: 't', status: 'REVIEW', worktree: dir, write_scope: ['**'], review: PASS_REVIEW,
  });
  const res = await mergeWorkspace({
    issue, dir, runCommand: gateFor('900', dir), skipAudit: true, skipTest: true,
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.code, 'APPROVAL_REQUIRED', JSON.stringify(res));
  const row = await getIssue(dir, '900');
  assert.equal(row.status, 'APPROVING');
  assert.ok(row.approving?.risks?.some((r) => r.id === 'protected-core'), JSON.stringify(row.approving));
});

test('改身份转发入口（tools-op）→ APPROVING，台账落状态', async () => {
  const dir = await makeRepo(
    { 'lib/tools-op.js': '// bridge\n', 'lib/other.js': 'x\n' },
    (d) => writeFileSync(join(d, 'lib/tools-op.js'), '// bridge\n// touched\n'),
  );
  const issue = await upsertIssue(dir, {
    id: '900b', title: 't', status: 'REVIEW', worktree: dir, write_scope: ['**'], review: PASS_REVIEW,
  });
  const res = await mergeWorkspace({
    issue, dir, runCommand: gateFor('900b', dir), skipAudit: true, skipTest: true,
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.code, 'APPROVAL_REQUIRED', JSON.stringify(res));
  const row = await getIssue(dir, '900b');
  assert.equal(row.status, 'APPROVING');
  assert.ok(row.approving?.risks?.some((r) => r.id === 'protected-core'), JSON.stringify(row.approving));
});

test('删判据定义 → PROTECTED_CORE_WEAKENED 硬拒，skipAudit 也绕不过', async () => {
  const dir = await makeRepo(
    { 'lib/constraint-defs-core.js': "export const defs = [\n  {\n    id: 'x',\n    level: 'FAIL',\n  },\n];\n" },
    (d) => writeFileSync(join(d, 'lib/constraint-defs-core.js'), 'export const defs = [\n  {\n  },\n];\n'),
  );
  const issue = await upsertIssue(dir, {
    id: '901', title: 't', status: 'REVIEW', worktree: dir, write_scope: ['**'], review: PASS_REVIEW,
  });
  const res = await mergeWorkspace({
    issue, dir, runCommand: gateFor('901', dir), skipAudit: true, skipTest: true,
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.code, 'PROTECTED_CORE_WEAKENED', JSON.stringify(res));
  assert.match(res.reason ?? '', /弱化|判据定义|删/);
  const row = await getIssue(dir, '901');
  assert.equal(row.status, 'REVIEW');
  assert.equal(row.gate?.code, 'PROTECTED_CORE_WEAKENED');
});

test('rename 受保护核心 → 仍转 APPROVING（旧路径保留比对）', async () => {
  const dir = await makeRepo(
    { 'lib/concerto-gates-merge.js': '// core\n', 'lib/other.js': 'x\n' },
    (d) => renameSync(join(d, 'lib/concerto-gates-merge.js'), join(d, 'lib/moved.js')),
  );
  const issue = await upsertIssue(dir, {
    id: '904', title: 't', status: 'REVIEW', worktree: dir, write_scope: ['**'], review: PASS_REVIEW,
  });
  const res = await mergeWorkspace({
    issue, dir, runCommand: gateFor('904', dir), skipAudit: true, skipTest: true,
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.code, 'APPROVAL_REQUIRED', JSON.stringify(res));
  const row = await getIssue(dir, '904');
  assert.equal(row.status, 'APPROVING');
  assert.ok(row.approving?.risks?.some((r) => r.id === 'protected-core' && r.path === 'lib/concerto-gates-merge.js'), JSON.stringify(row.approving));
});

test('rename 判据定义并删 id/level → PROTECTED_CORE_WEAKENED 仍命中', async () => {
  const dir = await makeRepo(
    { 'lib/constraint-defs-core.js': "export const defs = [\n  {\n    id: 'x',\n    level: 'FAIL',\n  },\n];\n" },
    (d) => {
      renameSync(join(d, 'lib/constraint-defs-core.js'), join(d, 'lib/defs-moved.js'));
      writeFileSync(join(d, 'lib/defs-moved.js'), "export const defs = [\n  {\n  },\n];\n");
    },
  );
  const issue = await upsertIssue(dir, {
    id: '905', title: 't', status: 'REVIEW', worktree: dir, write_scope: ['**'], review: PASS_REVIEW,
  });
  const res = await mergeWorkspace({
    issue, dir, runCommand: gateFor('905', dir), skipAudit: true, skipTest: true,
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.code, 'PROTECTED_CORE_WEAKENED', JSON.stringify(res));
  const row = await getIssue(dir, '905');
  assert.equal(row.status, 'REVIEW');
  assert.equal(row.gate?.code, 'PROTECTED_CORE_WEAKENED');
});

test('过期的 skip 不再继承：REVIEW_REQUIRED + expiredAt + skip_expire 事件', async () => {
  const dir = await makeRepo(
    { 'lib/other.js': 'x\n' },
    (d) => writeFileSync(join(d, 'lib/other.js'), 'x\ny\n'),
  );
  const wt = dir;
  const past = new Date(Date.now() - 3600_000).toISOString();
  const issue = await upsertIssue(dir, {
    id: '902', title: 't', status: 'REVIEW', worktree: wt, write_scope: ['**'],
    reviewSkip: { at: new Date(Date.now() - 7200_000).toISOString(), by: 'a', reason: 'old', expiresAt: past },
  });
  const res = await mergeWorkspace({ issue, dir, runCommand: gateFor('902', dir) });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.code, 'REVIEW_REQUIRED', JSON.stringify(res));
  assert.match(res.reason ?? '', /过期/);
  const row = await getIssue(dir, '902');
  assert.ok(Date.parse(row.reviewSkip?.expiredAt) >= Date.parse(past), 'expiredAt 应写回为过期检定时刻');
  const eventsFile = join(eventsDir(dir), 'workspace.jsonl');
  assert.ok(existsSync(eventsFile), 'skip 事件文件应存在');
  const lines = readFileSync(eventsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.some((e) => e.kind === 'skip_expire' && e.issue === '902' && e.gate === 'review'), JSON.stringify(lines));
});

test('受保护核心清单覆盖判据零件与合并锁', () => {
  for (const f of [
    'lib/constraint-shell-scan.js',
    'lib/constraint-doc-line-ref.js',
    'lib/constraint-replay.js',
    'lib/concerto-merge-lock.js',
  ]) {
    assert.ok(PROTECTED_CORE.includes(f), `${f} 应在受保护核心清单`);
  }
});

test('能把身份/治理参数传给写守卫的调用方全部受保护（改单张合并绕不过闸）', () => {
  const callers = [
    'lib/tools-concerto-set.js',
    'lib/concerto-dispatch-land.js',
    'lib/tools-merge.js',
    'lib/runtime.js',
    'lib/watcher-command.js',
    'lib/watcher-remote.js',
    'lib/remote-store.js',
    'lib/index-child-end.js',
  ];
  for (const f of callers) {
    assert.ok(PROTECTED_CORE.includes(f), `${f} 应在受保护核心清单`);
  }
  const hits = protectedCoreHits({ files: callers.map((path) => ({ path })) });
  assert.deepEqual(hits, [...callers].sort());
});

test('身份转发入口与身份源全部受保护（机器推导：身份谓词/agent 读取/op 桥/宿主 agent 源/治理句柄/注入来源）', () => {
  const IDENTITY_PRED = /\b(?:reviewIdentityOf|auditIdentityOf|approvalIdentityOf|skipIdentityOf|skipGrantIdentityOf)\b/;
  const AGENT_FORWARD = /\b(?:exec|context|opts)\s*\??\.\s*agent\b/;
  const OP_BRIDGE = /opRegistry\.run\(/;
  // #330 复审：宿主 agent 表（ctx.get('agents')）、依赖注入式身份助手调用、治理句柄与装配层构造的 agent 参数。
  const HOST_AGENT_SOURCE = /\.get\??\.\(\s*['"]agents['"]\s*\)/;
  const INJECTED_AGENT_HELPER = /\b(?:liveAgent|resolveAgent)\s*\(/;
  const GOVERNANCE_HANDLE = /\b(?:opRegistry|buildOpRegistry|cancelIssue)\b/;
  // #348：`agent://` 是 A2A 会话地址的 URL 协议（hub 的 session_spawn 拼接地址），不是身份转发字段。
  const AGENT_LITERAL = /\bagent\s*:(?!\/\/)/;
  assert.equal(AGENT_LITERAL.test('`agent://localhost/w/1`'), false, 'agent:// 是 URL 协议，不是身份字段');
  assert.equal(AGENT_LITERAL.test('{ agent: outcome.agent }'), true, '对象字面量的 agent 字段仍要抓');
  const files = readdirSync(LIB_DIR)
    .filter((name) => /\.(?:js|mjs)$/.test(name) && !/-demo/.test(name))
    .map((name) => ({
      path: `lib/${name}`,
      src: readFileSync(join(LIB_DIR, name), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, ''),
    }));
  const hits = new Set();
  for (const f of files) {
    if (IDENTITY_PRED.test(f.src) || AGENT_FORWARD.test(f.src) || OP_BRIDGE.test(f.src)
      || HOST_AGENT_SOURCE.test(f.src) || INJECTED_AGENT_HELPER.test(f.src)
      || GOVERNANCE_HANDLE.test(f.src) || AGENT_LITERAL.test(f.src)) {
      hits.add(f.path);
    }
  }
  // 依赖注入式身份源：受保护模块里用来取/读 agent 的助手（如 liveAgent(sid)、readAgentMemory(...)），
  // 声明它的模块就是身份源 —— 按受保护模块的入参来源推导，而不是写死文件名。
  const providerNames = new Set();
  for (const f of files) {
    if (!PROTECTED_CORE.includes(f.path)) continue;
    for (const m of f.src.matchAll(/\b([A-Za-z_$][\w$]*[Aa]gent[A-Za-z_$]*)\s*\(/g)) providerNames.add(m[1]);
  }
  const providerSources = [];
  for (const f of files) {
    for (const name of providerNames) {
      // 声明形态：function name / const name = / let name = / var name =
      // 字符串拼接而非模板插值：RegExp 是注入判据的 sink，模板插值会被判红。
      if (new RegExp('(?:function|const|let|var)\\s+' + name + '\\b').test(f.src)) {
        providerSources.push({ path: f.path, name });
        hits.add(f.path);
        break;
      }
    }
  }
  assert.ok(providerSources.some((p) => p.path === 'lib/web-server-panel.js' && p.name === 'liveAgent'),
    `注入来源推导应抓出 web-server-panel.js 定义 liveAgent，实际：${JSON.stringify(providerSources)}`);
  assert.ok(hits.size >= 10, `至少应扫出 10 个身份转发入口/身份源，实际 ${hits.size}`);
  const hitList = [...hits].sort();
  for (const p of hitList) {
    assert.ok(PROTECTED_CORE.includes(p), `${p} 是身份转发入口/身份源，漏在受保护核心清单之外`);
  }
  const diffHits = protectedCoreHits({ files: hitList.map((path) => ({ path })) });
  assert.deepEqual(diffHits, hitList, 'protectedCoreHits 必须命中全部身份转发入口/身份源');
});

test('改身份源（web-server-panel 的 liveAgent/ctx.get(agents) 注入）→ APPROVING，台账落状态', async () => {
  const dir = await makeRepo(
    { 'lib/web-server-panel.js': '// panel\n', 'lib/other.js': 'x\n' },
    (d) => writeFileSync(join(d, 'lib/web-server-panel.js'), '// panel\n// liveAgent touched\n'),
  );
  const issue = await upsertIssue(dir, {
    id: '900c', title: 't', status: 'REVIEW', worktree: dir, write_scope: ['**'], review: PASS_REVIEW,
  });
  const res = await mergeWorkspace({
    issue, dir, runCommand: gateFor('900c', dir), skipAudit: true, skipTest: true,
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.code, 'APPROVAL_REQUIRED', JSON.stringify(res));
  const row = await getIssue(dir, '900c');
  assert.equal(row.status, 'APPROVING');
  assert.ok(row.approving?.risks?.some((r) => r.id === 'protected-core'), JSON.stringify(row.approving));
});

test('脊柱种子的 import 闭包（递归）全部受保护（机器推导，不靠手抄）', () => {
  const closure = new Set(CORE_SEEDS);
  const stack = [...closure];
  while (stack.length) {
    const file = stack.pop();
    const src = readFileSync(join(LIB_DIR, '..', file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '') // 文档里的示例不能当依赖
      .replace(/^\s*\/\/.*$/gm, '');
    for (const m of src.matchAll(/(?:^|[^\w$])(?:from|import)\s*\(?\s*['"](\.\.?\/[^'"\s)]{1,200})['"]/g)) {
      const resolved = posix.normalize(posix.join(posix.dirname(file), m[1]));
      if (closure.has(resolved) || !existsSync(join(LIB_DIR, '..', resolved))) continue;
      closure.add(resolved);
      stack.push(resolved);
    }
  }
  assert.ok(closure.size >= 20, `脊柱闭包应至少 20 个模块，实际 ${closure.size}`);
  const lost = [...closure].filter((p) => !PROTECTED_CORE.includes(p));
  assert.deepEqual(lost, [], `闸闭包里的模块漏在受保护核心之外：${lost.join(', ')}`);
  const hits = protectedCoreHits({ files: [...closure].map((path) => ({ path })) });
  assert.deepEqual(hits, [...closure].sort(), 'protectedCoreHits 必须覆盖整个闭包');
});

// #363 反缩水地板：受保护核心从「手抄清单」改成「推导」，这份快照是改造前的全部受保护路径
// （逐单人工审过的保护范围）。推导结果必须覆盖它 —— 变大不红，变小要人工确认后同步快照。
const PROTECTED_CORE_SNAPSHOT = [
  'lib/concerto-constraints.js',
  'lib/constraint-engine.js',
  'lib/constraint-diff.js',
  'lib/constraint-util.js',
  'lib/constraint-load.js',
  'lib/constraint-cli.mjs',
  'lib/constraint-audit-cli.mjs',
  'lib/constraint-shell-scan.js',
  'lib/constraint-doc-line-ref.js',
  'lib/constraint-replay.js',
  'lib/concerto-core-guard.js',
  'lib/constraint-defs.js',
  'lib/constraint-defs-core.js',
  'lib/constraint-defs-injection.js',
  'lib/constraint-defs-changelog.js',
  'lib/constraint-defs-blame.js',
  'lib/constraint-defs-docs.js',
  'lib/constraint-defs-rules.js',
  'lib/concerto-gate-policy.js',
  'lib/concerto-metrics.js',
  'lib/concerto-gates-merge.js',
  'lib/concerto-merge-lock.js',
  'lib/fs-lock.js',
  'lib/concerto-gates-npm.js',
  'lib/concerto-skip-policy.js',
  'lib/concerto-review.js',
  'lib/concerto-review-parse.js',
  'lib/concerto-review-identity.js',
  'lib/concerto-review-record.js',
  'lib/concerto-review-bounce.js',
  'lib/concerto-review-triage.js',
  'lib/tools-concerto-set.js',
  'lib/concerto-dispatch-land.js',
  'lib/concerto-dispatch-bind.js',
  'lib/concerto-dispatch-send.js',
  'lib/concerto-writer.js',
  'lib/tools-merge.js',
  'lib/runtime.js',
  'lib/watcher-command.js',
  'lib/watcher-remote.js',
  'lib/remote-store.js',
  'lib/index-child-end.js',
  'lib/tools-op.js',
  'lib/tools-concerto.js',
  'lib/tools-concerto-dispatch.js',
  'lib/tools-concerto-messenger.js',
  'lib/concerto-hub.js',
  'lib/tools-concerto-pr.js',
  'lib/tools-letter.js',
  'lib/tools-introspect.js',
  'lib/tools-memory.js',
  'lib/index-paths.js',
  'lib/web-server-actions.js',
  'lib/web-server-panel.js',
  'lib/web-server.js',
  'lib/index.js',
  'lib/tools.js',
  'lib/concerto-sessions.js',
  'lib/index-compaction.js',
  'lib/concerto-memory.js',
  'lib/mcp.js',
  'lib/concerto-dispatch.js',
  'lib/concerto-state.js',
  'lib/concerto-tool-gate.js',
  'lib/concerto-pr-review.js',
  'lib/concerto-store.js',
  'lib/concerto-worktree.js',
  'lib/concerto-workspace.js',
  'lib/concerto-memory-events.js',
  'lib/concerto-ids.js',
  'lib/concerto-intake.js',
  'lib/concerto-experience.js',
  'lib/concerto-letters.js',
  'lib/concerto-github-config.js',
  'lib/concerto-github-writeback.js',
  'lib/concerto-pr-gh.js',
  'lib/report-sha-check.js',
  'lib/session-roles.js',
  'lib/watcher-session.js',
  'lib/runner.js',
  'lib/toolkit.js',
];

test('反缩水：推导出的受保护核心必须覆盖改造前的快照', () => {
  const lost = PROTECTED_CORE_SNAPSHOT.filter((p) => !PROTECTED_CORE.includes(p));
  assert.deepEqual(lost, [], `保护范围缩小了（${lost.join(', ')}），需人工确认后同步快照`);
});

test('推导自证：种子实地存在、没有解析不到的相对 import、盲点只有已知 loader', () => {
  const derived = deriveProtectedCore(REPO_ROOT);
  assert.deepEqual(derived.missing, [], '种子在盘上找不到：路径写错或文件被删，推导会漏保护');
  assert.deepEqual(
    derived.unresolved,
    [],
    'lib/ 里有解析不到的相对 import：推导会静默漏保护，先修 import 或把盲点显式列出',
  );
  const opaqueFiles = [...new Set(derived.opaque.map((o) => o.path))];
  assert.deepEqual(
    opaqueFiles,
    ['lib/constraint-cli.mjs'],
    '受保护集合里出现新的「解析不到目标的动态 import」= 推导盲点，需人工确认后同步这份清单',
  );
});

test('推导沿真实 import 图走：闸新增依赖自动纳入，断开来源就不再纳入', () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-derive-'));
  mkdirSync(join(root, 'lib'), { recursive: true });
  // 拿一个种子（脊柱）当入口：它新长出的依赖必须自动进受保护核心
  const gate = join(root, 'lib/concerto-review-identity.js');
  writeFileSync(gate, "import { audit } from './brand-new-audit-step.js';\nexport const identity = audit;\n");
  writeFileSync(join(root, 'lib/brand-new-audit-step.js'), "import { deep } from './deep-helper.js';\nexport const audit = deep;\n");
  writeFileSync(join(root, 'lib/deep-helper.js'), 'export const deep = 1;\n');
  writeFileSync(join(root, 'lib/bystander.js'), 'export const bystander = 1;\n');

  const derived = deriveProtectedCore(root);
  assert.ok(derived.files.includes('lib/brand-new-audit-step.js'), '闸的新直接依赖必须自动受保护');
  assert.ok(derived.files.includes('lib/deep-helper.js'), '闭包要递归到传递依赖');
  assert.equal(derived.files.includes('lib/bystander.js'), false, '没人依赖的模块不该进来');

  // 来源断开 → 不再纳入：证明是沿 import 图长出来的，不是目录白名单
  writeFileSync(gate, 'export const identity = 1;\n');
  const after = deriveProtectedCore(root);
  assert.equal(after.files.includes('lib/brand-new-audit-step.js'), false);
  assert.equal(after.files.includes('lib/deep-helper.js'), false);

  // 解析不到的相对 import 不静默跳过
  writeFileSync(gate, "import { gone } from './gone.js';\nexport const identity = gone;\n");
  const broken = deriveProtectedCore(root);
  assert.deepEqual(broken.unresolved, [{ path: 'lib/concerto-review-identity.js', spec: './gone.js' }]);
});

test('#494 种子闭包走进子目录：子目录 import 按源文件目录解析，不再误报 unresolved', () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-derive-subdir-'));
  mkdirSync(join(root, 'lib/adapters'), { recursive: true });
  writeFileSync(join(root, 'lib/concerto-review-identity.js'),
    "import './mid.js';\nexport const identity = 1;\n");
  writeFileSync(join(root, 'lib/mid.js'),
    "import { run } from './executor.js';\nexport const a = run;\n");
  writeFileSync(join(root, 'lib/executor.js'),
    "import * as dsh from './adapters/dsh.js';\nimport { ADAPTERS } from './adapters/index.js';\nexport const run = [dsh, ADAPTERS];\n");
  writeFileSync(join(root, 'lib/adapters/index.js'),
    "import * as dsh from './dsh.js';\nimport * as cli from './cli.js';\nexport const ADAPTERS = { dsh, cli };\n");
  writeFileSync(join(root, 'lib/adapters/dsh.js'),
    "export const name = 'dsh';\n");
  writeFileSync(join(root, 'lib/adapters/cli.js'),
    "export const name = 'cli';\n");
  const derived = deriveProtectedCore(root);
  assert.deepEqual(derived.unresolved, [], '子目录相对 import（含适配器互引）必须按源文件目录解析');
  for (const p of [
    'lib/executor.js',
    'lib/adapters/index.js',
    'lib/adapters/dsh.js',
    'lib/adapters/cli.js',
  ]) {
    assert.ok(derived.files.includes(p), `${p} 应被种子闭包纳入受保护核心`);
  }
});

test('继承未过期的 skip：binding 对得上才沿用，保留 expiresAt，不重发 skip_grant', async () => {
  const dir = await makeRepo(
    { 'lib/other.js': 'x\n' },
    (d) => writeFileSync(join(d, 'lib/other.js'), 'x\ny\n'),
  );
  const head = (await git(dir, 'rev-parse HEAD')).stdout.trim();
  const pid = patchIdOf(dir);
  assert.equal(pid.ok, true);
  assert.ok(pid.patchId, '测试仓库应有非空 diff patch-id');
  const future = new Date(Date.now() + 3600_000).toISOString();
  const reviewAt = new Date().toISOString();
  const seededReview = { verdict: 'FAIL', by: 'r1', at: reviewAt, headSha: head };
  await upsertIssue(dir, {
    id: '903', title: 't', status: 'REVIEW', worktree: dir, write_scope: ['**'],
    review: seededReview,
    reviewSkip: {
      at: new Date(Date.now() - 7200_000).toISOString(), by: 'u', reason: 'pass',
      overrode: 'PASS', expiresAt: future,
      binding: { verdict: 'FAIL', headSha: head, patchId: pid.patchId, patchOk: true, ...reviewSkipIdentity(seededReview) },
    },
  });
  const res = await mergeWorkspace({
    issue: await getIssue(dir, '903'), dir, runCommand: gateFor('903', dir), skipAudit: true, skipTest: true,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  const row = await getIssue(dir, '903');
  assert.equal(row.reviewSkip.expiresAt, future, JSON.stringify(row.reviewSkip));
  const eventsFile = join(eventsDir(dir), 'workspace.jsonl');
  const lines = existsSync(eventsFile)
    ? readFileSync(eventsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  assert.equal(
    lines.filter((e) => (e.kind === 'skip_grant' || e.type === 'skip_grant') && e.gate === 'review').length,
    0,
    JSON.stringify(lines),
  );
});

test('旧 skip 留痕缺审校结论身份（#326 前形状）：fail-closed，不再按 verdict+HEAD 继承', async () => {
  const dir = await makeRepo(
    { 'lib/other.js': 'x\n' },
    (d) => writeFileSync(join(d, 'lib/other.js'), 'x\ny\n'),
  );
  const head = (await git(dir, 'rev-parse HEAD')).stdout.trim();
  const future = new Date(Date.now() + 3600_000).toISOString();
  const reviewAt = new Date().toISOString();
  const seededReview = { verdict: 'FAIL', by: 'r1', at: reviewAt, headSha: head };
  await upsertIssue(dir, {
    id: '903b', title: 't', status: 'REVIEW', worktree: dir, write_scope: ['**'],
    review: seededReview,
    reviewSkip: {
      at: new Date(Date.now() - 7200_000).toISOString(), by: 'u', reason: 'pass',
      overrode: 'PASS', expiresAt: future,
      binding: { verdict: 'FAIL', headSha: head },
    },
  });
  const res = await mergeWorkspace({
    issue: await getIssue(dir, '903b'), dir, runCommand: gateFor('903b', dir), skipAudit: true, skipTest: true,
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.code, 'REVIEW_REQUIRED', JSON.stringify(res));
  assert.match(String(res.reason ?? ''), /失效/);
});

test('#330 缺 at 旧审校对象：同 HEAD/patch 重试沿用 skip（不因 normalizeReview 读时钟判 stale）', async () => {
  const dir = await makeRepo(
    { 'lib/other.js': 'x\n' },
    (d) => writeFileSync(join(d, 'lib/other.js'), 'x\ny\n'),
  );
  const head = (await git(dir, 'rev-parse HEAD')).stdout.trim();
  const pid = patchIdOf(dir);
  assert.equal(pid.ok, true);
  const future = new Date(Date.now() + 3600_000).toISOString();
  // 旧记录：没有 at、没有 startedAt。留痕是上一轮按当时归一化出的审校身份写入的；
  // 重试时再次 normalizeReview 必须得到同一身份（旧实现每次 new Date → 必判 stale）。
  const oldReview = { verdict: 'FAIL', by: 'r1', headSha: head, report: '审校结论 FAIL' };
  const normalizedAtSeed = normalizeReview(oldReview);
  assert.equal(normalizedAtSeed.at, normalizeReview(oldReview).at, '缺 at 归一化必须稳定');
  await upsertIssue(dir, {
    id: '903at', title: 't', status: 'REVIEW', worktree: dir, write_scope: ['**'],
    review: oldReview,
    reviewSkip: {
      at: new Date(Date.now() - 7200_000).toISOString(), by: 'u', reason: 'fail',
      overrode: 'FAIL', expiresAt: future,
      binding: { verdict: 'FAIL', headSha: head, patchId: pid.patchId, patchOk: true, ...reviewSkipIdentity(normalizedAtSeed) },
    },
  });
  const retry = await mergeWorkspace({
    issue: await getIssue(dir, '903at'), dir, runCommand: gateFor('903at', dir),
    skipAudit: true, skipTest: true,
  });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  const row = await getIssue(dir, '903at');
  assert.equal(row.reviewSkip.expiresAt, future, '继承时不得改写 expiresAt');
  assert.equal(row.reviewSkip.expiredAt, undefined, '不得被判失效');
});

test('旧 skip 绑的 HEAD 相同但 diff 变了：patchId 不一致不继承，REVIEW_REQUIRED + skip_expire', async () => {
  const dir = await makeRepo(
    { 'lib/other.js': 'x\n' },
    (d) => writeFileSync(join(d, 'lib/other.js'), 'x\ny\n'),
  );
  const head = (await git(dir, 'rev-parse HEAD')).stdout.trim();
  const pid = patchIdOf(dir);
  assert.equal(pid.ok, true);
  assert.ok(pid.patchId, 'diff 变动前应算出 patch-id');
  const future = new Date(Date.now() + 3600_000).toISOString();
  await upsertIssue(dir, {
    id: '908', title: 't', status: 'REVIEW', worktree: dir, write_scope: ['**'],
    review: { verdict: 'FAIL', by: 'r1', at: new Date().toISOString(), headSha: head },
    reviewSkip: {
      at: new Date(Date.now() - 7200_000).toISOString(), by: 'u', reason: 'fail',
      overrode: 'FAIL', expiresAt: future,
      binding: { verdict: 'FAIL', headSha: head, patchId: pid.patchId },
    },
  });
  // HEAD 不动、diff 变：把 main 指到同一提交，merge-base..HEAD 由非空变空 → patch-id 变为 ''。
  await git(dir, 'branch -f main HEAD');
  const nowPid = patchIdOf(dir);
  assert.equal(nowPid.ok, true);
  assert.notEqual(nowPid.patchId, pid.patchId, '同 HEAD 下 diff 必须已变');
  const res = await mergeWorkspace({
    issue: await getIssue(dir, '908'), dir, runCommand: gateFor('908', dir), skipAudit: true, skipTest: true,
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.code, 'REVIEW_REQUIRED', JSON.stringify(res));
  assert.match(res.reason ?? '', /不一致|失效|diff/);
  const row = await getIssue(dir, '908');
  assert.ok(row.reviewSkip?.expiredAt, '失效留痕应写回 expiredAt');
  const eventsFile = join(eventsDir(dir), 'workspace.jsonl');
  const lines = readFileSync(eventsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.some((e) => e.kind === 'skip_expire' && e.issue === '908' && e.gate === 'review'), JSON.stringify(lines));
});

test('旧 skip 绑的是旧 HEAD：新提交后不继承，REVIEW_REQUIRED + skip_expire', async () => {
  const dir = await makeRepo(
    { 'lib/other.js': 'x\n' },
    (d) => writeFileSync(join(d, 'lib/other.js'), 'x\ny\n'),
  );
  const head = (await git(dir, 'rev-parse HEAD')).stdout.trim();
  const future = new Date(Date.now() + 3600_000).toISOString();
  await upsertIssue(dir, {
    id: '906', title: 't', status: 'REVIEW', worktree: dir, write_scope: ['**'],
    review: { verdict: 'FAIL', by: 'r1', at: new Date().toISOString(), headSha: head },
    reviewSkip: {
      at: new Date(Date.now() - 7200_000).toISOString(), by: 'u', reason: 'fail',
      overrode: 'FAIL', expiresAt: future,
      binding: { verdict: 'FAIL', headSha: 'f00dfeedf00dfeed', patchId: 'old' },
    },
  });
  const res = await mergeWorkspace({
    issue: await getIssue(dir, '906'), dir, runCommand: gateFor('906', dir),
    skipAudit: true, skipTest: true,
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.code, 'REVIEW_REQUIRED', JSON.stringify(res));
  const row = await getIssue(dir, '906');
  assert.ok(row.reviewSkip?.expiredAt, '失效留痕应写回 expiredAt');
  const eventsFile = join(eventsDir(dir), 'workspace.jsonl');
  const lines = readFileSync(eventsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.some((e) => e.kind === 'skip_expire' && e.issue === '906' && e.gate === 'review'), JSON.stringify(lines));
});

test('旧 skip 绑的是旧 PASS：新审校 FAIL 后不继承，REVIEW_REQUIRED', async () => {
  const dir = await makeRepo(
    { 'lib/other.js': 'x\n' },
    (d) => writeFileSync(join(d, 'lib/other.js'), 'x\ny\n'),
  );
  const head = (await git(dir, 'rev-parse HEAD')).stdout.trim();
  const future = new Date(Date.now() + 3600_000).toISOString();
  await upsertIssue(dir, {
    id: '907', title: 't', status: 'REVIEW', worktree: dir, write_scope: ['**'],
    review: { verdict: 'FAIL', by: 'r1', at: new Date().toISOString(), headSha: head },
    reviewSkip: {
      at: new Date(Date.now() - 7200_000).toISOString(), by: 'u', reason: 'pass-skip',
      overrode: 'PASS', expiresAt: future,
      binding: { verdict: 'PASS', headSha: head, patchId: 'same' },
    },
  });
  const res = await mergeWorkspace({
    issue: await getIssue(dir, '907'), dir, runCommand: gateFor('907', dir),
    skipAudit: true, skipTest: true,
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.code, 'REVIEW_REQUIRED', JSON.stringify(res));
  assert.match(res.reason ?? '', /失效|不一致/);
});

test('同 HEAD 同 patch 同 verdict，但审校换了新报告/覆盖率：旧 skip 不继承', async () => {
  const dir = await makeRepo(
    { 'lib/other.js': 'x\n' },
    (d) => writeFileSync(join(d, 'lib/other.js'), 'x\ny\n'),
  );
  const head = (await git(dir, 'rev-parse HEAD')).stdout.trim();
  const pid = patchIdOf(dir);
  assert.equal(pid.ok, true);
  const oldReview = {
    verdict: 'FAIL', by: 'r1', at: new Date(Date.now() - 600_000).toISOString(), headSha: head,
    report: 'VERDICT: FAIL\nTEST-COVERAGE: executed=1/9',
  };
  const newReview = {
    verdict: 'FAIL', by: 'r1', at: new Date().toISOString(), headSha: head,
    report: 'VERDICT: FAIL\nTEST-COVERAGE: executed=2/9',
  };
  const future = new Date(Date.now() + 3600_000).toISOString();
  await upsertIssue(dir, {
    id: '909', title: 't', status: 'REVIEW', worktree: dir, write_scope: ['**'],
    review: newReview,
    reviewSkip: {
      at: new Date(Date.now() - 7200_000).toISOString(), by: 'u', reason: 'fail',
      overrode: 'FAIL', expiresAt: future,
      binding: { verdict: 'FAIL', headSha: head, patchId: pid.patchId, patchOk: true, ...reviewSkipIdentity(oldReview) },
    },
  });
  const res = await mergeWorkspace({
    issue: await getIssue(dir, '909'), dir, runCommand: gateFor('909', dir), skipAudit: true, skipTest: true,
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.code, 'REVIEW_REQUIRED', JSON.stringify(res));
  const row = await getIssue(dir, '909');
  assert.ok(row.reviewSkip?.expiredAt, '失效留痕应写回 expiredAt');
});
