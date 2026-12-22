#!/usr/bin/env node
/**
 * knowledge-migrate-v2.mjs —— S4 知识条目 v1 → v2 一次性迁移 CLI。
 *
 * 用法：
 *   node scripts/knowledge-migrate-v2.mjs dry-run [--root <dir>] [--json]
 *   node scripts/knowledge-migrate-v2.mjs apply   [--root <dir>] [--json]
 *   node scripts/knowledge-migrate-v2.mjs rollback [--root <dir>] [--json]
 *
 * dry-run 只读零写；apply 先快照旧文件，再写 v2 产物并原子写切换标记；rollback 恢复快照。
 * --root 缺省为当前目录（解析到主工作区根）；迁移/回滚拒绝在 linked worktree 里执行。
 */
import { applyKnowledgeMigration, planKnowledgeMigration, rollbackKnowledgeMigration } from '../lib/concerto-knowledge-migration.js';

function parseArgs(argv) {
  const args = { mode: 'dry-run', root: '', json: false };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') { args.json = true; continue; }
    if (a === '--root' || a === '-r') { args.root = argv[++i] ?? ''; continue; }
    if (a.startsWith('--root=')) { args.root = a.slice('--root='.length); continue; }
    if (a === '--apply' || a === 'apply') { args.mode = 'apply'; continue; }
    if (a === '--rollback' || a === 'rollback') { args.mode = 'rollback'; continue; }
    if (a === '--dry-run' || a === 'dry-run' || a === 'plan') { args.mode = 'dry-run'; continue; }
    rest.push(a);
  }
  if (rest[0] === 'dry-run' || rest[0] === 'plan') args.mode = 'dry-run';
  else if (rest[0] === 'apply') args.mode = 'apply';
  else if (rest[0] === 'rollback') args.mode = 'rollback';
  return args;
}

function printPlan(plan) {
  const { totals } = plan;
  console.log(`knowledge v2 迁移 dry-run${plan.switched ? '（已切换，无需再迁）' : ''}`);
  console.log(`root: ${plan.root}`);
  if (plan.switched) return;
  console.log(`私有 knowledge.json: total=${plan.counts.private.total} create=${plan.counts.private.create} update=${plan.counts.private.update} skip=${plan.counts.private.skip} blocked=${plan.counts.private.blocked}`);
  console.log(`公开 docs/knowledge: total=${plan.counts.public.total} create=${plan.counts.public.create} skip=${plan.counts.public.skip} blocked=${plan.counts.public.blocked}`);
  console.log(`合计 create=${totals.create} skip=${totals.skip} blocked=${totals.blocked} conflicts=${totals.conflicts}`);
  for (const c of plan.conflicts) console.log(`冲突 ${c.code} ${c.id ?? ''} ${c.msg ?? ''}`);
  for (const b of plan.blocked) console.log(`阻塞 ${b.code} ${b.id ?? ''} ${b.msg ?? ''}`);
  for (const w of plan.warnings) console.log(`警告 ${w.code} ${w.id ?? ''} ${w.msg ?? ''}`);
  for (const e of plan.public.entries) {
    console.log(`公开 ${e.id}: ${e.action} oldHash=${e.oldHash} v1RecomputedHash=${e.v1RecomputedHash} match=${e.match}`);
  }
  console.log(`ok=${plan.ok}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // 传原始 root：迁移器要先用它判定是否 linked worktree，再解析私有主工作树根。
  const root = args.root || process.cwd();
  if (args.mode === 'dry-run') {
    const plan = planKnowledgeMigration(root);
    if (args.json) { console.log(JSON.stringify(plan, null, 2)); }
    else printPlan(plan);
    if (!plan.ok) process.exitCode = 1;
    return;
  }
  if (args.mode === 'apply') {
    const res = await applyKnowledgeMigration(root);
    if (args.json) { console.log(JSON.stringify(res, null, 2)); }
    else if (!res.ok) {
      console.error(`apply 失败: ${res.code ?? 'UNKNOWN'}`);
      for (const e of res.errors ?? []) console.error(`  ${e}`);
      if (res.plan) printPlan(res.plan);
    } else {
      console.log(`apply ${res.alreadySwitched ? '（已切换，no-op）' : '完成'}: root=${res.root}`);
      if (res.counts) console.log(`create=${res.counts.create} skip=${res.counts.skip} blocked=${res.counts.blocked}`);
      if (res.snapshot) console.log(`快照: ${res.snapshot}`);
      for (const w of res.warnings ?? []) console.log(`警告 ${w.code} ${w.msg}`);
      if (res.publicCommitRequired) {
        console.log('下一步（必须在恢复运行时前完成）: git add docs/knowledge && git commit -m "chore: migrate knowledge to v2"');
      }
    }
    if (!res.ok) process.exitCode = 1;
    return;
  }
  if (args.mode === 'rollback') {
    const res = await rollbackKnowledgeMigration(root);
    if (args.json) { console.log(JSON.stringify(res, null, 2)); }
    else if (!res.ok) console.error(`rollback 失败: ${res.code ?? 'UNKNOWN'}`);
    else console.log(`rollback 完成: root=${res.root}（旧 knowledge.json / 公开层 / 侧车 / 投影已恢复，v2 产物已清理）`);
    if (!res.ok) process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err?.stack ?? err);
  process.exitCode = 1;
});
