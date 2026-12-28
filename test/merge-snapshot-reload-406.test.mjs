/**
 * #406：合并闸判「审校/审计过没过」必须**判定时刻现读台账**，不能按进门口那份快照判。
 *
 * 实测形状（#396/#398 各盲重试一次才过）：审校 PASS 由 reviewer 结算落账，host 手里的 `issue`
 * 还是 load 那一刻的样子，于是合并闸按旧值报 REVIEW_REQUIRED。反方向才是真事故：盘上已经改判
 * FAIL，闸按旧 PASS 放行把 FAIL 合进主干。
 *
 * 两条用例都用**真子进程**改台账（`node -e` 里 upsertIssue），父进程拿改之前的快照调闸 ——
 * 只读代码推断不算复现：过期的是「同一进程里那份 JS 对象」，不是盘上的文件。
 * 临时仓不用 git：两只用例都在审校闸上就分出结果，不碰副本内容。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeWorkspace as rawMergeWorkspace } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { ROOT_AGENT } from './helpers/root-agent.mjs';

const mergeWorkspace = (opts) => rawMergeWorkspace({ agent: ROOT_AGENT, ...opts });
const STORE_URL = new URL('../lib/concerto-store.js', import.meta.url).href;
const ID = '406';

function makeRepo(tag) {
  const dir = mkdtempSync(join(tmpdir(), `cs-reload-${tag}-`));
  const wt = join(dir, 'copy');
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, 'a.txt'), 'x\n');
  mkdirSync(join(dir, '.Concerto', 'issues'), { recursive: true });
  writeFileSync(join(dir, '.Concerto', 'issues', '_meta.json'), JSON.stringify({ version: 2, queue: false, prMode: false, seq: 0 }));
  return { dir, wt };
}

/** 外部写者：真子进程自己开一次台账再落账（父进程那份快照不会跟着变）。 */
function writeLedgerFromAnotherProcess(dir, patch) {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
const { upsertIssue } = await import(${JSON.stringify(STORE_URL)});
await upsertIssue(${JSON.stringify(dir)}, ${JSON.stringify(patch)});
`], { encoding: 'utf8', timeout: 60000 });
}

const noGit = async () => ({ code: 1, stdout: '', stderr: '本用例不经副本内容' });

test('#406 盘上已经改成 PASS：闸按新值放行（不再 REVIEW_REQUIRED）', async (t) => {
  const { dir, wt } = makeRepo('pass');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = new Date().toISOString();
  await upsertIssue(dir, { id: ID, title: 'reload', status: 'REVIEW', worktree: wt, worktreeBranch: `issue-${ID}`, write_scope: ['**'] }, {});

  const snapshot = await getIssue(dir, ID);
  assert.equal(snapshot.review, undefined, '起点：进门口快照里没有审校结论');
  writeLedgerFromAnotherProcess(dir, { id: ID, review: { verdict: 'PASS', by: 'reviewer-1', at } });
  assert.equal((await getIssue(dir, ID)).review?.verdict, 'PASS', '外部写者确实把 PASS 落了盘');

  const res = await mergeWorkspace({ issue: snapshot, dir, runCommand: noGit });
  assert.notEqual(res.code, 'REVIEW_REQUIRED', `盘上已是 PASS，不该再按旧快照拒：${res.reason}`);
  const trace = (await getIssue(dir, ID)).gate?.trace ?? [];
  assert.ok(
    trace.some((row) => row.gate === 'review' && row.result === 'PASS'),
    `闸内 review 判定应看到 PASS，实际 trace=${JSON.stringify(trace)}`,
  );
});

test('#406 盘上已经改成 FAIL：闸按新值拒（旧 PASS 放行才是真事故）', async (t) => {
  const { dir, wt } = makeRepo('fail');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = new Date().toISOString();
  await upsertIssue(dir, {
    id: ID, title: 'reload', status: 'REVIEW', worktree: wt, worktreeBranch: `issue-${ID}`, write_scope: ['**'],
    review: { verdict: 'PASS', by: 'reviewer-1', at },
  }, {});

  const snapshot = await getIssue(dir, ID);
  assert.equal(snapshot.review?.verdict, 'PASS', '起点：进门口快照拿的是 PASS');
  writeLedgerFromAnotherProcess(dir, { id: ID, review: { verdict: 'FAIL', by: 'reviewer-1', at } });
  assert.equal((await getIssue(dir, ID)).review?.verdict, 'FAIL', '外部写者确实把 FAIL 落了盘');

  const res = await mergeWorkspace({ issue: snapshot, dir, runCommand: noGit });
  assert.equal(res.code, 'REVIEW_REQUIRED', `盘上已是 FAIL，不能按旧 PASS 放行：${res.reason}`);
  assert.match(res.reason, /审校结论是 FAIL/, '拒因要说清是 FAIL');
  // 回执必须点明「判的是哪一版」——否则人只会以为闸又读了一次同一个旧值。
  assert.match(res.reason, /判定前重读过台账：review\.verdict 由快照的「PASS」变为「FAIL」/, res.reason);
  assert.match(res.reason, /review\.verdict=FAIL/, '回执要写清现读到的 verdict');
});
