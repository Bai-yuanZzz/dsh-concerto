/**
 * #429 派发与结果的机读契约：`runtime/jobs/<jobId>.json` 是「这次派发到底发生了什么」的单一真相。
 *
 * 为什么要有这份文件：一次派发发生过什么、什么时候结束、退出码多少、产出了哪些文件、结论是什么，
 * 过去只散在会话正文与**自然语言**回执里 —— settle 回执里编造的提交号（#426）、reviewer 跑不了
 * `node --test` 却没人知道它没跑（#442 的 reviewPartial 是补丁）、PR 撞车要靠人工 `git merge` 才发现，
 * 都是这么来的。人读回执从此降级为这份文件的渲染结果（回执不删，另加一行 `jobId=`）。
 *
 * 两个写者先后碰同一个文件：**派发端建**（前半段：谁、派了什么、什么时候开始），
 * **结算端补**（后半段：什么时候结束、退出码、结论、产出、错误尾巴）。所以字段所有权写死在
 * `START_OWNED` / `SETTLE_OWNED` 里，调用方只能给自己的那一半 —— 补写永远保留已有字段。
 *
 * 执行器无关：`executor` 是自由字符串，今天只有 `dsh`；将来接 agy 只是多一个取值，字段一个不加。
 *
 * 不记 argv（参数里可能带 token/URL，脱敏是另一个活）：要定位一次派发，`executor` + `promptSha256` 够了。
 */

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { runtimeDir } from './session-roles.js';
import { writeFileAtomicAsync } from './fs-lock.js';
import { parseVerdict } from './concerto-review-parse.js';

/** 三个角色都用同一份契约（实现者/审校/审计）。 */
export const JOB_ROLES = ['worker', 'reviewer', 'auditor'];

/** 字段顺序 = 盘上 JSON 的键顺序（人读那份文件时要稳定）。 */
const FIELDS = [
  'jobId', 'issueId', 'role', 'executor',
  'startedAt', 'endedAt',
  'status', 'exitCode', 'verdict',
  'promptSha256', 'reportSha256',
  'artifacts', 'stderrTail',
];

/** 派发端写的半段（建 job 时唯一的真相）：谁、哪张单、什么时候开始、派的是什么。 */
const START_OWNED = ['jobId', 'issueId', 'role', 'executor', 'startedAt', 'promptSha256'];

/** 结算端写的半段（补 job 时唯一的真相）：结束时间、执行事实、结论、产出、错误尾巴。 */
const SETTLE_OWNED = ['status', 'endedAt', 'exitCode', 'verdict', 'reportSha256', 'artifacts', 'stderrTail'];

/** `stderrTail` 的上限：4KB 的尾巴够定位一次崩溃，再多就不是「摘要」而是日志仓库了。 */
const STDERR_TAIL_MAX = 4096;

export function jobsDir() {
  return join(runtimeDir(), 'jobs');
}

export function jobPath(jobId) {
  return join(jobsDir(), `${String(jobId ?? '').trim()}.json`);
}

/**
 * 「同一份任务书 / 同一份报告」的比对指纹：8 位十六进制前缀。
 * 不承担防篡改（那要另一套信任模型），只回答「这两次派发派的是不是同一份东西」。
 */
export function sha8(text) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 8);
}

/**
 * jobId = `<issueId>-<role>-<startedAt 的 epoch ms>`：
 * 够唯一（同一单同一角色同一毫秒不可能两次），且从文件名就能看出是哪张单。
 */
export function makeJobId({ issueId, role, startedAt } = {}) {
  const issue = String(issueId ?? '').trim().replace(/^#/, '');
  const wantRole = String(role ?? '').trim() || 'worker';
  const ms = Date.parse(String(startedAt ?? ''));
  return `${issue}-${wantRole}-${Number.isFinite(ms) ? ms : Date.now()}`;
}

/** 结算端没拿到结论 ≠ 崩了：前者 `unknown`，后者 `failed`。两件事别合并。 */
function statusOf({ role, verdict, failure }) {
  if (failure) return 'failed';
  if (role === 'worker' || verdict) return 'done';
  return 'unknown';
}

function defaults() {
  return {
    endedAt: null,
    status: 'running',
    exitCode: null,
    verdict: null,
    reportSha256: null,
    artifacts: [],
    stderrTail: '',
  };
}

function tail(value) {
  const text = String(value ?? '').trim();
  return text.length > STDERR_TAIL_MAX ? text.slice(-STDERR_TAIL_MAX) : text;
}

async function readJob(jobId) {
  try {
    return JSON.parse(await readFile(jobPath(jobId), 'utf8'));
  } catch {
    return null;
  }
}

async function readAllJobs() {
  let names = [];
  try {
    names = await readdir(jobsDir());
  } catch {
    return []; // 目录还没建 = 一次派发都没发生过，不是错误
  }
  const jobs = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const job = await readJob(name.slice(0, -'.json'.length));
    if (job && typeof job === 'object') jobs.push(job);
  }
  return jobs;
}

/**
 * 唯一写盘口：读-改-写 + 同目录 tmp→rename（`writeFileAtomicAsync` 自带读回校验与共享冲突重试）。
 *
 * 谁覆盖谁**在这里定死**，调用方不能自由拼：`phase='start'` 只写 `START_OWNED`，
 * `phase='settle'` 只写 `SETTLE_OWNED`；对方那半无论传什么都原样保留。
 */
async function writeJob(jobId, phase, fields) {
  const owned = phase === 'start' ? START_OWNED : SETTLE_OWNED;
  const existing = await readJob(jobId);
  const merged = { ...defaults(), ...(existing ?? {}) };
  for (const key of owned) {
    if (fields[key] !== undefined) merged[key] = fields[key];
  }
  const job = {};
  for (const key of FIELDS) job[key] = merged[key] ?? null;
  job.artifacts = Array.isArray(job.artifacts) ? job.artifacts.map((one) => String(one)).filter(Boolean) : [];
  job.stderrTail = String(job.stderrTail ?? '');
  await mkdir(jobsDir(), { recursive: true });
  await writeFileAtomicAsync(jobPath(jobId), `${JSON.stringify(job, null, 2)}\n`);
  return job;
}

/**
 * 派发端：拿到 childId 之后建 job（`status:'running'`、`endedAt:null`）。
 * 派发被闸拒（闸、CAPS、分组上限）时**不要**调用它 —— 没发生的事不留痕。
 *
 * @param {{issueId:string|number, role?:string, executor?:string, prompt?:string, startedAt?:string}} input
 * @returns {Promise<{jobId:string, job:object}>}
 */
export async function startJob({ issueId, role = 'worker', executor = 'dsh', prompt = '', startedAt = new Date().toISOString() } = {}) {
  const issue = String(issueId ?? '').trim().replace(/^#/, '');
  const jobId = makeJobId({ issueId: issue, role, startedAt });
  const job = await writeJob(jobId, 'start', {
    jobId,
    issueId: issue,
    role: String(role ?? '').trim() || 'worker',
    executor: String(executor ?? '').trim() || 'dsh',
    startedAt,
    promptSha256: sha8(prompt),
  });
  return { jobId, job };
}

/**
 * 结算端：补同一份 job 的后半段。
 *
 * 三种结局要分开：`verdict` 有值 → `done`；拿不到结论（报告没 `VERDICT:` 行 / 会话崩了但没判失败）
 * → `unknown` 且 `verdict:null`；执行失败 → `failed`。`status` 由 `statusOf` 按角色现算，
 * 调用方传什么都不作数（防手拼）。`unknown` 一定带一句「为什么没结论」（#430）。
 *
 * @param {{jobId?:string, issueId?:string, role?:string, report?:string, failure?:string|null,
 *   exitCode?:number|null, artifacts?:string[], stderrTail?:string}} input
 * @returns {Promise<{ok:boolean, jobId:string|null, job?:object, code?:string}>}
 */
export async function settleJob({
  jobId, issueId, role = 'worker', report = '', failure = null,
  exitCode = null, artifacts = [], stderrTail = '',
} = {}) {
  const wantRole = String(role ?? '').trim() || 'worker';
  const id = String(jobId ?? '').trim() || await findJobId({ issueId, role: wantRole });
  if (!id) return { ok: false, code: 'JOB_NOT_FOUND', jobId: null };
  if (!(await readJob(id))) return { ok: false, code: 'JOB_NOT_FOUND', jobId: id };
  // #430：`verdict` 只对审校/审计有意义 —— 实现者的报告里提到 `VERDICT:` 不该被记成结论。
  const verdict = wantRole === 'worker' ? null : parseVerdict(report);
  const status = statusOf({ role: wantRole, verdict, failure });
  // 失败原因与调用方的说明都进 stderrTail（截断的是**尾巴**，所以失败原因放前面、细节在后）。
  // #430：`unknown` 必须自带「为什么没结论」—— 读侧只有这一处能说，空串等于让人自己猜。
  const note = [String(failure ?? '').trim(), String(stderrTail ?? '').trim()].filter(Boolean).join('\n')
    || (status === 'unknown' ? `报告里没有可解析的 \`VERDICT:\` 行（${wantRole}），结论未落账` : '');
  const job = await writeJob(id, 'settle', {
    status,
    endedAt: new Date().toISOString(),
    exitCode: typeof exitCode === 'number' && Number.isFinite(exitCode) ? exitCode : null,
    verdict,
    reportSha256: String(report ?? '').trim() ? sha8(report) : null,
    artifacts: Array.isArray(artifacts) ? artifacts : [],
    stderrTail: tail(note),
  });
  return { ok: true, jobId: id, job };
}

/**
 * 结算端按 `(issue, role)` 找回这次派发：优先该单该角色最新一份还在 `running` 的，没有再取最新一份。
 *
 * ponytail: 同单同角色真并发两个 job 时归到最新那份（reviewer/auditor 的工位互斥基本排除了这种
 * 形态，worker 的串行复用也只有一份）。要精确就到 `markChild` 里存一个 `jobId` 字段、这里改查登记。
 */
async function findJobId({ issueId, role }) {
  const issue = String(issueId ?? '').trim().replace(/^#/, '');
  const wantRole = String(role ?? '').trim();
  if (!issue || !wantRole) return null;
  const prefix = `${issue}-${wantRole}-`;
  const mine = (await readAllJobs()).filter((job) => String(job.jobId ?? '').startsWith(prefix));
  if (!mine.length) return null;
  const newest = (list) => [...list].sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')))[0];
  return newest(mine.filter((job) => job.status === 'running'))?.jobId ?? newest(mine)?.jobId ?? null;
}

/**
 * 只读查询：`code_op op=jobs` 的数据源。全部参数可选，按 `startedAt` 倒序。
 * @returns {Promise<object[]>}
 */
export async function listJobs({ issueId, role, status, limit = 20 } = {}) {
  const issue = String(issueId ?? '').trim().replace(/^#/, '');
  const wantRole = String(role ?? '').trim();
  const wantStatus = String(status ?? '').trim();
  const max = Math.max(1, Math.trunc(Number(limit) || 20));
  return (await readAllJobs())
    .filter((job) => (!issue || String(job.issueId ?? '') === issue)
      && (!wantRole || String(job.role ?? '') === wantRole)
      && (!wantStatus || String(job.status ?? '') === wantStatus))
    .sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')))
    .slice(0, max);
}

/**
 * 一行一个 job：`<jobId> <issue> <role> <executor> <status> <verdict> <耗时> <artifacts 数>`。
 * 没结束时耗时写 `-`（不是 0，0 会被读成「瞬间结束」）。
 */
export function jobLine(job) {
  const started = Date.parse(String(job?.startedAt ?? ''));
  const ended = Date.parse(String(job?.endedAt ?? ''));
  const took = Number.isFinite(started) && Number.isFinite(ended) && ended >= started
    ? `${((ended - started) / 1000).toFixed(1)}s`
    : '-';
  return [
    job?.jobId ?? '-',
    job?.issueId ?? '-',
    job?.role ?? '-',
    job?.executor ?? '-',
    job?.status ?? '-',
    job?.verdict ?? '-',
    took,
    String(Array.isArray(job?.artifacts) ? job.artifacts.length : 0),
  ].join(' ');
}
