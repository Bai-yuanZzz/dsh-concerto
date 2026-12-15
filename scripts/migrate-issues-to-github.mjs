#!/usr/bin/env node
// #300 迁移 CLI：未完成本地单 → GitHub Issues。
// 默认 dry-run（不调网络）；--apply 才真实创建并回写 githubNumber。
//
//   node scripts/migrate-issues-to-github.mjs [--work DIR] [--repo OWNER/REPO] [--apply] [--json]
//
// repo 默认取 <work>/.Concerto/github.json；token 默认取 <work>/.Concerto/github-token（或 --token）。
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { migrateIssuesToGithub } from '../lib/concerto-github-migrate.js';

function parseArgs(argv) {
  const args = { apply: false, json: false, work: process.cwd(), repo: '', token: undefined, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--apply' || flag === '--dry-run') args.apply = flag === '--apply';
    else if (flag === '--json') args.json = true;
    else if (flag === '--help' || flag === '-h') args.help = true;
    else if (flag === '--work' || flag === '--repo' || flag === '--token') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${flag} 缺少参数值`);
      args[flag.slice(2)] = value;
      i += 1;
    } else throw new Error(`未知参数：${flag}`);
  }
  args.work = resolve(args.work);
  return args;
}

export function formatReport(result) {
  const counts = result.counts ?? {};
  const lines = [];
  lines.push(`迁移模式：${result.mode === 'apply' ? 'apply（真实调用 GitHub API）' : 'dry-run（不调网络）'}`);
  lines.push(`目标仓库：${result.repo || '（未配置）'}`);
  if (result.reason) lines.push(`错误 [${result.code}]：${result.reason}`);
  const reasons = counts.byReason && Object.keys(counts.byReason).length
    ? `（${Object.entries(counts.byReason).map(([k, v]) => `${k} ${v}`).join(' / ')}）`
    : '';
  lines.push(`计划创建 ${result.planned.length} 条，跳过 ${result.skipped.length} 条${reasons}`);
  for (const item of result.planned) {
    const assignees = Array.isArray(item.payload?.assignees) && item.payload.assignees.length
      ? ` assignees=${item.payload.assignees.map((a) => `@${a}`).join(',')}`
      : ' assignees=-';
    lines.push(`  [将创建] #${item.id} [${item.label}]${assignees} ${item.title}`);
  }
  for (const item of result.skipped) {
    const extra = item.githubNumber ? ` githubNumber=#${item.githubNumber}` : '';
    lines.push(`  [跳过] #${item.id} ${item.code}${extra} ${item.title}`);
  }
  if (result.mode === 'apply') {
    lines.push(`执行结果：成功 ${counts.created ?? 0} 条，失败 ${counts.failed ?? 0} 条`);
    for (const row of result.results ?? []) {
      if (row.ok) {
        lines.push(`  [成功] #${row.id} → GitHub #${row.githubNumber}${row.url ? ` ${row.url}` : ''}`);
      } else {
        const remote = row.githubNumber ? `（GitHub 已创建 #${row.githubNumber}，回写失败，请人工 linkRemote）` : '';
        lines.push(`  [失败] #${row.id} [${row.code}]${remote} ${row.reason ?? ''}`);
      }
    }
  } else {
    lines.push('（dry-run：未发送任何请求；确认后用 --apply 真实创建）');
  }
  return lines.join('\n');
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  let args;
  try { args = parseArgs(argv); } catch (error) {
    console.error(String(error?.message ?? error));
    process.exitCode = 2;
    return null;
  }
  if (args.help) {
    console.log('用法：node scripts/migrate-issues-to-github.mjs [--work DIR] [--repo OWNER/REPO] [--apply] [--json]\n'
      + '  默认 dry-run，不调用网络；--apply 才创建并回写 githubNumber（需要 repo 与 token）。\n'
      + '  token 默认取 <work>/.Concerto/github-token；-h/--help 显示本帮助。');
    return null;
  }
  const result = await migrateIssuesToGithub({
    work: args.work,
    repo: args.repo,
    token: args.token,
    apply: args.apply,
    fetchImpl: deps.fetchImpl,
  });
  console.log(args.json ? JSON.stringify(result, null, 2) : formatReport(result));
  if (!result.ok) process.exitCode = 1;
  return result;
}

const invoked = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (import.meta.url === invoked) await main();
