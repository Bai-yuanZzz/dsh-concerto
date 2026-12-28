// #300：把未完成本地单迁移为 GitHub Issues —— 筛选、映射、dry-run、apply 回写、幂等、部分失败。
// 全部用注入的 API 替身（fakeGitHub），不访问真实 GitHub。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { upsertIssue, getIssue } from '../lib/concerto-store.js';
import {
  migrateIssuesToGithub,
  planMigration,
  buildMigrationPayload,
  statusLabel,
  assigneesOf,
} from '../lib/concerto-github-migrate.js';

const SCRIPT = fileURLToPath(new URL('../scripts/migrate-issues-to-github.mjs', import.meta.url));

function jsonRes(status, data) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

/** GitHub API 替身：GET 仓库信息；POST 创建 issue（failTitles 里的 title 返回 500）。 */
function fakeGitHub() {
  let next = 100;
  const calls = [];
  const failTitles = new Set();
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body, headers: init.headers ?? {} });
    if (method === 'GET' && /\/repos\/acme\/app$/.test(url)) {
      return jsonRes(200, { id: 42, full_name: 'acme/app', default_branch: 'main' });
    }
    if (method === 'POST' && /\/repos\/acme\/app\/issues$/.test(url)) {
      if (failTitles.has(body.title)) return jsonRes(500, { message: 'boom' });
      next += 1;
      const number = next;
      return jsonRes(201, {
        id: 5000 + number,
        number,
        node_id: `I_${number}`,
        html_url: `https://github.test/acme/app/issues/${number}`,
        title: body.title,
        body: body.body,
        labels: body.labels.map((name) => ({ name })),
        state: 'open',
        updated_at: '2026-12-15T10:00:00Z',
      });
    }
    throw new Error(`替身未准备：${method} ${url}`);
  };
  return { fetchImpl, calls, failTitles };
}

test('映射：status → status:* 标签，body 带原文/写域/本地标记，childId 不映射成 assignee', () => {
  assert.equal(statusLabel('READY'), 'status:ready');
  assert.equal(statusLabel('RUNNING'), 'status:running');
  assert.equal(statusLabel('REVIEW'), 'status:review');
  assert.equal(statusLabel('APPROVING'), 'status:approving');
  assert.equal(statusLabel('FAILED'), 'status:failed');
  assert.equal(statusLabel('DONE'), 'status:done');
  assert.equal(statusLabel('PLANNING'), 'status:running');
  assert.equal(statusLabel('AUDITING'), 'status:running');
  assert.equal(statusLabel('weird'), 'status:ready');
  assert.equal(statusLabel(''), 'status:ready');

  const payload = buildMigrationPayload({
    id: '300',
    title: '迁移单',
    status: 'REVIEW',
    body: '## 验收\n- 条目一',
    write_scope: ['lib/**', 'docs/**'],
    folders: ['lib'],
    childId: 'cs-123',
  });
  assert.equal(payload.title, '迁移单');
  assert.deepEqual(payload.labels, ['status:review']);
  assert.ok(payload.body.includes('## 验收'), '原文（含验收）保留');
  assert.ok(payload.body.includes('- `lib/**`') && payload.body.includes('- `docs/**`'), '写域写进 body');
  assert.ok(payload.body.includes('<!-- concerto:local-issue:300 -->'), '本地标记');
  assert.equal('assignees' in payload, false, 'childId 不是 GitHub 用户，不写 assignees');

  assert.deepEqual(assigneesOf({ assignee: 'alice', childId: 'cs-1' }), ['alice']);
  assert.deepEqual(assigneesOf({ assignees: ['@alice', 'bob', 'alice'] }), ['alice', 'bob']);
  const withAssignees = buildMigrationPayload({ id: '1', title: 't', status: 'READY', assignee: 'alice' });
  assert.deepEqual(withAssignees.assignees, ['alice']);
});

test('筛选：DONE 排除、已链接跳过、空标题跳过、其余未完成单全纳入', () => {
  const plan = planMigration([
    { id: '1', status: 'DONE', title: 'done' },
    { id: '2', status: 'REVIEW', title: 'linked', githubNumber: '12' },
    { id: '3', status: 'READY', title: 'r', write_scope: ['lib/**'] },
    { id: '4', status: 'RUNNING', title: 'ru' },
    { id: '5', status: 'REVIEW', title: 'rv' },
    { id: '6', status: 'APPROVING', title: 'ap' },
    { id: '7', status: 'FAILED', title: 'fa' },
    { id: '8', status: 'PLANNING', title: 'pl' },
    { id: '9', status: 'weird', title: 'un' },
    { id: '10', status: 'READY', title: '   ' },
  ]);
  assert.deepEqual(plan.planned.map((p) => p.id), ['3', '4', '5', '6', '7', '8', '9']);
  const codes = Object.fromEntries(plan.skipped.map((s) => [s.id, s.code]));
  assert.equal(codes['1'], 'DONE');
  assert.equal(codes['2'], 'ALREADY_LINKED');
  assert.equal(codes['10'], 'NO_TITLE');
  assert.equal(plan.counts.planned, 7);
  assert.equal(plan.counts.skipped, 3);
});

test('dry-run 零网络；apply 创建并回写 githubNumber；重跑幂等不重复创建', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-migrate-'));
  try {
    await upsertIssue(dir, { id: '10', title: '未完成 A', body: '## 验收\n- A', status: 'REVIEW', write_scope: ['lib/**'] });
    await upsertIssue(dir, { id: '11', title: '已完成 B', status: 'DONE' });
    await upsertIssue(dir, { id: '12', title: '已链接 C', status: 'READY', githubNumber: '99' });

    const dry = await migrateIssuesToGithub({
      work: dir, repo: 'acme/app', token: 'ghp_x',
      fetchImpl: async () => { throw new Error('dry-run 不应联网'); },
    });
    assert.equal(dry.ok, true);
    assert.equal(dry.mode, 'dry-run');
    assert.deepEqual(dry.planned.map((p) => p.id), ['10']);
    assert.deepEqual(dry.skipped.map((s) => s.code).sort(), ['ALREADY_LINKED', 'DONE']);

    const gh = fakeGitHub();
    const first = await migrateIssuesToGithub({ work: dir, repo: 'acme/app', token: 'ghp_x', apply: true, fetchImpl: gh.fetchImpl });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.counts.created, 1);
    const posts = gh.calls.filter((c) => c.method === 'POST');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].headers.Authorization, 'Bearer ghp_x');
    assert.equal(posts[0].body.title, '未完成 A');
    assert.deepEqual(posts[0].body.labels, ['status:review']);
    assert.ok(posts[0].body.body.includes('- `lib/**`'));
    assert.equal('assignees' in posts[0].body, false);

    const linked = await getIssue(dir, '10');
    assert.equal(linked.githubNumber, '101');
    assert.equal(linked.remoteIssueId, 'I_101');
    assert.equal(linked.source, 'github');
    assert.equal(linked.status, 'REVIEW', '迁移不改本地状态');
    assert.equal((await getIssue(dir, '12')).githubNumber, '99', '已链接单原号不动');

    const second = await migrateIssuesToGithub({ work: dir, repo: 'acme/app', token: 'ghp_x', apply: true, fetchImpl: gh.fetchImpl });
    assert.equal(second.ok, true);
    assert.equal(second.counts.created, 0);
    assert.equal(gh.calls.filter((c) => c.method === 'POST').length, 1, '重跑不重复创建');
    assert.ok(second.skipped.some((s) => s.id === '10' && s.code === 'ALREADY_LINKED' && s.githubNumber === '101'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('部分失败不中断：逐条记录，重跑只补失败单', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-migrate-'));
  try {
    await upsertIssue(dir, { id: '1', title: '好单一', status: 'READY' });
    await upsertIssue(dir, { id: '2', title: '坏单', status: 'RUNNING' });
    await upsertIssue(dir, { id: '3', title: '好单二', status: 'REVIEW' });
    const gh = fakeGitHub();
    gh.failTitles.add('坏单');

    const first = await migrateIssuesToGithub({ work: dir, repo: 'acme/app', token: 'ghp_x', apply: true, fetchImpl: gh.fetchImpl });
    assert.equal(first.ok, false, '有失败单 → 整体 ok=false');
    assert.equal(first.counts.created, 2);
    assert.equal(first.counts.failed, 1);
    const failed = first.results.find((r) => !r.ok);
    assert.equal(failed.id, '2');
    assert.equal(failed.code, 'CREATE_FAILED');
    assert.match(failed.reason, /HTTP 500/);
    assert.deepEqual(first.results.filter((r) => r.ok).map((r) => r.id).sort(), ['1', '3']);
    assert.equal((await getIssue(dir, '2')).githubNumber ?? '', '', '失败单未回写');
    assert.equal((await getIssue(dir, '1')).githubNumber, '101');
    assert.equal((await getIssue(dir, '3')).githubNumber, '102');

    gh.failTitles.delete('坏单');
    const second = await migrateIssuesToGithub({ work: dir, repo: 'acme/app', token: 'ghp_x', apply: true, fetchImpl: gh.fetchImpl });
    assert.equal(second.ok, true);
    assert.deepEqual(second.results.map((r) => r.id), ['2'], '重跑只处理失败单');
    const posts = gh.calls.filter((c) => c.method === 'POST');
    assert.equal(posts.length, 4);
    assert.equal(posts[3].body.title, '坏单');
    assert.equal((await getIssue(dir, '2')).githubNumber, '103');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('apply 缺 repo/token 时零请求且不创建', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-migrate-'));
  try {
    await upsertIssue(dir, { id: '1', title: '待迁', status: 'READY' });
    let called = 0;
    const noRepo = await migrateIssuesToGithub({ work: dir, apply: true, token: 'x', fetchImpl: async () => { called += 1; throw new Error('不该调用'); } });
    assert.equal(noRepo.ok, false);
    assert.equal(noRepo.code, 'NO_REPO');
    const noToken = await migrateIssuesToGithub({ work: dir, repo: 'acme/app', apply: true, token: '', fetchImpl: async () => { called += 1; throw new Error('不该调用'); } });
    assert.equal(noToken.ok, false);
    assert.equal(noToken.code, 'NO_TOKEN');
    assert.equal(called, 0);
    assert.equal((await getIssue(dir, '1')).githubNumber ?? '', '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI dry-run 真实新进程：--json 输出计划与跳过项、不联网', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-migrate-cli-'));
  try {
    const out = execFileSync(process.execPath, [SCRIPT, '--work', dir, '--json'], { encoding: 'utf8' });
    const parsed = JSON.parse(out);
    assert.equal(parsed.mode, 'dry-run');
    assert.equal(parsed.planned.length, 0);
    assert.equal(parsed.counts.created, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
