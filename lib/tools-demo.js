// lib/tools-demo.js — tools.js 的自检 demo 前半（自 tools.js 纯搬家拆出）。
// 守卫仍在 tools.js：`node lib/tools.js` 直接跑，失败即抛。后半在 tools-demo-extra.js。
import { persistPrIdentity } from './concerto-pr.js';
import { markChild, unmarkChild, markOf } from './session-roles.js';
import { getIssue, upsertIssue } from './concerto-store.js';
import { demoPart2 } from './tools-demo-extra.js';

export async function demoPart1(createTools) {
  const writes = [];
  const fakeStore = async (dir, patch) => { writes.push({ dir, patch }); return patch; };
  const result = { url: 'https://github.com/o/n/pull/7', branch: 'issue/3', prNumber: '7', prId: 'PR_7', headSha: 'abc', baseBranch: 'main' };
  await persistPrIdentity('/repo', { id: '3', attempt: 2, status: 'RUNNING' }, { ...result, state: 'MERGED' }, fakeStore);
  const patch = writes[0]?.patch;
  if (writes[0]?.dir !== '/repo' || patch?.prNumber !== '7' || patch?.prId !== 'PR_7'
    || patch?.prAttempt !== 2 || patch?.headSha !== 'abc' || patch?.baseBranch !== 'main'
    || patch?.status !== 'REVIEW' || patch?.executionStatus !== 'REVIEW') {
    throw new Error(`tools demo FAIL: ${JSON.stringify(writes)}`);
  }
  await persistPrIdentity('/repo', { id: '4' }, result, fakeStore);
  if (writes[1]?.patch?.prAttempt !== 1) throw new Error('tools demo FAIL: default prAttempt');
  const manual = createTools({ workDir: () => '/repo', loadSessionGithub: async () => ({ repo: 'acme/app', autoMerge: false }) });
  // A4-1：autoMerge 现在还要 host.identity（每次调用按 ctx.exec.agent 派生），demo 给一个带 id 的会话
  const disabled = await manual.opRegistry.run('autoMerge', { id: '4' }, { dir: '/repo', exec: { agent: { id: 'tools-demo' } } });
  if (disabled.ok || JSON.parse(disabled.text).reason !== 'disabled') throw new Error('tools demo FAIL: autoMerge default off');

  // set 不能指定审校身份：审校会话只能由插件 dispatch 铸。否则主 Agent 把任意会话
  // `set role=main|reviewer` 抬成审校者，再自己写 PASS —— 上一轮的自审自过就是这么来的。
  {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'cs-tools-role-'));
    const concerto = createTools({
      workDir: () => dir,
      loadSessionGithub: async () => ({ repo: '', autoMerge: false }),
      trackConcertoChild: () => {},
    });
    for (const role of ['reviewer', 'main']) {
      const bad = await concerto.concertoTool.execute({ action: 'set', id: '901', childId: `x-${role}`, role }, { agent: {} });
      if (bad?.ok !== false || !/另起新会话/.test(String(bad?.report ?? ''))) {
        throw new Error(`tools demo FAIL: set role=${role} 应被拒: ${JSON.stringify(bad)}`);
      }
      if (markOf(`x-${role}`) !== undefined) throw new Error(`tools demo FAIL: 被拒的 set 不该登记会话（${role}）`);
    }
    // 插件自己起的审校会话（dispatch 登记 role=reviewer）也不许被 set 当实现者复用 ——
    // 会话标记是全局的，一个会话只有一个角色。
    markChild('rv-1', { role: 'reviewer', label: 'issue:901' });
    const asWorker = await concerto.concertoTool.execute({ action: 'set', id: '901', childId: 'rv-1' }, { agent: {} });
    if (asWorker?.ok !== false || !/已经以 role=reviewer 登记过/.test(String(asWorker?.report ?? ''))) {
      throw new Error(`tools demo FAIL: reviewer 会话不该被 set 当实现者: ${JSON.stringify(asWorker)}`);
    }
    const rowRv = await getIssue(dir, '901');
    if (rowRv?.childId !== undefined || rowRv?.reviewerChildId !== undefined) {
      throw new Error(`tools demo FAIL: 被拒的 set 不该写任何 childId: ${JSON.stringify(rowRv)}`);
    }
    // 实现者照常登记，默认 worker。#191：set 不再替外部会话造登记 —— 没登记先拒
    // （`CHILD_ID_UNREGISTERED`，闸的问询对象与写端不能再是同一次调用），
    // 外部起的会话只能显式 adopt=true 记名（provenance=typed，回执只说「未验证」）。
    const noMark = await concerto.concertoTool.execute({ action: 'set', id: '901', childId: 'impl-1' }, { agent: {} });
    if (noMark?.code !== 'CHILD_ID_UNREGISTERED') {
      throw new Error(`tools demo FAIL: 没登记的 childId 应先拒（CHILD_ID_UNREGISTERED）: ${JSON.stringify(noMark)}`);
    }
    const adopted = await concerto.concertoTool.execute({ action: 'set', id: '901', childId: 'impl-1', adopt: true }, { agent: {} });
    if (markOf('impl-1')?.role !== 'worker') throw new Error('tools demo FAIL: set 默认角色应为 worker');
    if (markOf('impl-1')?.provenance !== 'typed') throw new Error('tools demo FAIL: adopt 记名必须是 typed（未验证）');
    if (!/已记名（未验证/.test(String(adopted?.report ?? ''))) {
      throw new Error(`tools demo FAIL: adopt 回执只说已记名（未验证）: ${JSON.stringify(adopted)}`);
    }
    const rowImpl = await getIssue(dir, '901');
    if (rowImpl?.childId !== 'impl-1') throw new Error(`tools demo FAIL: 实现者应记进 childId: ${JSON.stringify(rowImpl)}`);
    unmarkChild('rv-1', { issue: '901' }); unmarkChild('impl-1', { issue: '901' });
  }

  // set / submit 能写 write_scope 与 declaredDeletes：判据闸只读这两个字段，
  // 没有写入入口的话「删了文件」的单子永远合不进主干（delete-not-declared 恒 FAIL）。
  {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'cs-tools-scope-'));
    const concerto = createTools({
      workDir: () => dir,
      loadSessionGithub: async () => ({ repo: '', autoMerge: false }),
      trackConcertoChild: () => {},
    });
    await concerto.concertoTool.execute({ action: 'set', id: '911', title: 't' }, { agent: {} });
    // #398：判据输入（write_scope / folders / declaredDeletes）只认主 Agent —— demo 也得摆明是主管在写，
    // 否则它示范的正是那条被禁掉的路（这单已有行，含 declaredDeletes 的一笔不算「首次声明」）。
    const root = { agent: { id: 'demo-root', session: { header: { id: 'demo-root', parentSession: null, origin: 'user' } } } };
    await concerto.concertoTool.execute({
      action: 'set', id: '911', write_scope: ['lib/**'], declaredDeletes: ['./src/a.js', 'src\\b.js'],
    }, root);
    const row = await getIssue(dir, '911');
    if (JSON.stringify(row?.write_scope) !== JSON.stringify(['lib/**'])
      || JSON.stringify(row?.declaredDeletes) !== JSON.stringify(['src/a.js', 'src/b.js'])) {
      throw new Error(`tools demo FAIL: set 应写 write_scope/declaredDeletes: ${JSON.stringify(row)}`);
    }
    // openRef：单 ↔ 待办（机器报 changed 后据此判 readyToClear/inProgress/noIssue）。
    await concerto.concertoTool.execute({
      action: 'set', id: '911', openRef: { seq: '3', key: ' pozhang-mac ', part: '后端' },
    }, { agent: {} });
    const ref = (await getIssue(dir, '911'))?.openRef;
    if (ref?.key !== 'pozhang-mac' || ref?.seq !== 3 || ref?.part !== '后端') {
      throw new Error(`tools demo FAIL: set 应写 openRef（seq/key/part 归一）: ${JSON.stringify(ref)}`);
    }
    const noKey = await concerto.concertoTool.execute({ action: 'set', id: '911', openRef: { seq: 1 } }, { agent: {} });
    if (!/key/.test(String(noKey?.report ?? ''))) throw new Error('tools demo FAIL: openRef 缺 key 应被拒');
  }

  // #46：待办只能由用户在面板销账 —— 凭面板令牌判，不看会话身份。
  // exec.agent 判不了人机：面板 iframe 带 ?sid= 会解析出活 Agent（真人点面板反被拒），
  // MCP 入口 exec={} 又让外部 Agent 照样能清。四种形状都要钉住。
  {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { writeOpen, readOpen } = await import('./concerto-open-items.js');
    const { panelToken } = await import('./concerto-panel-token.js');
    const dir = await mkdtemp(join(tmpdir(), 'cs-tools-open-'));
    await writeOpen(dir, { items: [{ seq: 1, key: 'k1', title: '待办一' }] });
    const concerto = createTools({ workDir: () => dir });
    const token = panelToken();

    // ① 无令牌：Agent 形状与 MCP 形状（exec:{}）都要拒，且不落 verifiedAt。
    for (const [label, exec] of [['Agent', { agent: { id: 'a1' } }], ['MCP', {}]]) {
      for (const action of ['openItemVerify', 'openItemClear']) {
        const denied = await concerto.concertoTool.execute({ action, key: 'k1' }, exec);
        if (denied?.ok !== false || denied?.code !== 'USER_ONLY') {
          throw new Error(`tools demo FAIL: ${label} 调 ${action}（无令牌）应被拒 USER_ONLY: ${JSON.stringify(denied)}`);
        }
      }
    }
    if (readOpen(dir).items[0]?.verifiedAt) throw new Error('tools demo FAIL: 无令牌调用不该写 verifiedAt');

    // ② 令牌错 → 拒。
    const wrong = await concerto.concertoTool.execute({ action: 'openItemVerify', key: 'k1', panelToken: token.slice(0, 31) + 'x' }, {});
    if (wrong?.ok !== false || wrong?.code !== 'USER_ONLY') {
      throw new Error(`tools demo FAIL: 错令牌应被拒 USER_ONLY: ${JSON.stringify(wrong)}`);
    }

    // ③ 面板活跃会话形状（真人点面板：sid 解析出活 Agent + 正确令牌）→ 放行，这是上一版漏掉的回归。
    const ver = await concerto.concertoTool.execute(
      { action: 'openItemVerify', key: 'k1', panelToken: token },
      { agent: { id: 'live-sid' } },
    );
    const verified = readOpen(dir).items[0];
    if (ver?.ok === false || !verified?.verifiedAt || verified.verifiedBy !== 'panel') {
      throw new Error(`tools demo FAIL: 面板（活会话 + 令牌）验证应放行并按 by=panel 留痕: ${JSON.stringify({ ver, verified })}`);
    }
    // ④ 带正确令牌清理 → 放行并清空。
    const cleared = await concerto.concertoTool.execute({ action: 'openItemClear', key: 'k1', panelToken: token }, { agent: { id: 'live-sid' } });
    if (cleared?.ok === false || readOpen(dir).items.length !== 0) {
      throw new Error(`tools demo FAIL: 面板清理应放行: ${JSON.stringify(cleared)}`);
    }
  }

  // set triage：trunk 档已删（文档直接改，不开单），只剩 branch/split/blocked。
  {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'cs-tools-triage-'));
    const concerto = createTools({
      workDir: () => dir,
      loadSessionGithub: async () => ({ repo: '', autoMerge: false }),
      trackConcertoChild: () => {},
    });
    await concerto.concertoTool.execute({ action: 'set', id: '920', title: 't' }, { agent: {} });
    const rejected = await concerto.concertoTool.execute({ action: 'set', id: '920', triage: 'trunk' }, { agent: {} });
    if (!/只接受/.test(String(rejected?.report ?? ''))) throw new Error('tools demo FAIL: 已删的 trunk 档应被拒（枚举外）');
    await concerto.concertoTool.execute({ action: 'set', id: '920', triage: 'split' }, { agent: {} });
    const row = await getIssue(dir, '920');
    if (row?.triage?.decision !== 'split') throw new Error(`tools demo FAIL: set 应写 triage=split: ${JSON.stringify(row?.triage)}`);
  }

  // S7b：set progress 只追加一条进度，report/status/review/childId 原样不动；空 text 忽略。
  {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'cs-tools-progress-'));
    const concerto = createTools({
      workDir: () => dir,
      loadSessionGithub: async () => ({ repo: '', autoMerge: false }),
      trackConcertoChild: () => {},
    });
    // #191：台账写 childId 前必须有会话登记 —— 夹具先登记再落 row（S3 段同样是先 markChild）。
    markChild('impl-9', { role: 'worker', label: 'issue:920' });
    await upsertIssue(dir, { id: '920', status: 'REVIEW', report: '报告', review: { verdict: 'PASS', by: 'rv' }, childId: 'impl-9' });
    const before = await getIssue(dir, '920');
    await concerto.concertoTool.execute({ action: 'set', id: '920', progress: '开工：改 lib/x.js' }, { agent: {} });
    await concerto.concertoTool.execute({ action: 'set', id: '920', progress: '   ' }, { agent: {} });
    const after = await getIssue(dir, '920');
    unmarkChild('impl-9', { issue: '920' });
    const untouched = ['status', 'report', 'review', 'childId']
      .every((key) => JSON.stringify(before[key]) === JSON.stringify(after[key]));
    if (!untouched || after.progress?.length !== 1 || after.progress[0].text !== '开工：改 lib/x.js') {
      throw new Error(`tools demo FAIL: set progress 应只追加一条且不动其它字段: ${JSON.stringify(after)}`);
    }
  }

  // S3：把已在干活的实现者会话改标成 reviewer = 自己实现自己审，必须当场拒。
  {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'cs-tools-s3-'));
    const concerto = createTools({
      workDir: () => dir,
      loadSessionGithub: async () => ({ repo: '', autoMerge: false }),
      trackConcertoChild: () => {},
    });
    // #191：实现者会话的登记由「见过它的路径」（dispatch）建，set 不再代造 —— 夹具先登记。
    markChild('impl-2', { role: 'worker', label: 'issue:902' });
    await concerto.concertoTool.execute({ action: 'set', id: '902', childId: 'impl-2' }, { agent: {} });
    const clash = await concerto.concertoTool.execute({ action: 'set', id: '902', childId: 'impl-2', role: 'reviewer' }, { agent: {} });
    if (clash?.ok !== false || !/另起新会话/.test(String(clash?.report ?? ''))) {
      throw new Error(`tools demo FAIL: 实现者会话改标 reviewer 应被拒: ${JSON.stringify(clash)}`);
    }
    if (markOf('impl-2')?.role !== 'worker') throw new Error('tools demo FAIL: 被拒的 set 不该改会话标记');
    if ((await getIssue(dir, '902'))?.reviewerChildId !== undefined) throw new Error('tools demo FAIL: 被拒的 set 不该写 reviewerChildId');
    unmarkChild('impl-2', { issue: '902' });

    // A1：byRole 若由调用方填，worker 只要写 byRole:'main' 就绕过了白名单。
    // #191：上一段 unmark 掉了登记，这里重新按宿主登记（否则身份先被判成「未登记」）。
    markChild('impl-2', { role: 'worker', label: 'issue:902' });
    await concerto.concertoTool.execute({ action: 'set', id: '902', childId: 'impl-2' }, { agent: {} });
    const spoofed = await concerto.concertoTool.execute(
      { action: 'set', id: '902', review: { verdict: 'PASS', byRole: 'main', by: 'impl-2' } },
      { agent: { id: 'impl-2' } },
    );
    if (spoofed?.ok !== false || !/REVIEW_BY_IMPLEMENTER/.test(String(spoofed?.report ?? ''))) {
      throw new Error(`tools demo FAIL: 实现者会话谎报 byRole 应被拒: ${JSON.stringify(spoofed)}`);
    }
    if ((await getIssue(dir, '902'))?.review !== undefined) throw new Error('tools demo FAIL: 谎报 byRole 的 review 不该落账');
    unmarkChild('impl-2', { issue: '902' });
  }
  await demoPart2(createTools);
  console.log('tools: demo OK');
}
