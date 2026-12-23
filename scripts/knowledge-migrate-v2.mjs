#!/usr/bin/env node
/**
 * knowledge-migrate-v2.mjs —— S4 知识条目 v1 → v2 一次性迁移 CLI。
 *
 * 用法：
 *   node scripts/knowledge-migrate-v2.mjs dry-run [--root <dir>] [--json]
 *   node scripts/knowledge-migrate-v2.mjs apply   --maintenance-window [--root <dir>] [--json]
 *   node scripts/knowledge-migrate-v2.mjs finalize --maintenance-window [--root <dir>] [--json]
 *   node scripts/knowledge-migrate-v2.mjs rollback --maintenance-window [--root <dir>] [--json]
 *
 * dry-run 只读零写；apply 必须显式声明 --maintenance-window，先快照旧文件再写 v2 产物：
 * 非 git 仓直接原子写切换标记；git 仓写过公开层则进入 pending（运行时仍 v1），
 * 提交公开层 v2 后运行 finalize 才原子切 switch。rollback 同样要求显式维护窗口，
 * 恢复快照并清理 pending，同时把当前 v2 状态另存 pre-rollback 备份。
 * --root 缺省为当前目录（解析到主工作区根）；迁移/回滚拒绝在 linked worktree 里执行。
 */
import {
  applyKnowledgeMigration, finalizeKnowledgeMigration, planKnowledgeMigration, rollbackKnowledgeMigration,
} from '../lib/concerto-knowledge-migration.js';

function parseArgs(argv) {
  const args = { mode: 'dry-run', root: '', json: false, maintenanceWindow: false };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') { args.json = true; continue; }
    if (a === '--maintenance-window') { args.maintenanceWindow = true; continue; }
    if (a === '--root' || a === '-r') { args.root = argv[++i] ?? ''; continue; }
    if (a.startsWith('--root=')) { args.root = a.slice('--root='.length); continue; }
    if (a === '--apply' || a === 'apply') { args.mode = 'apply'; continue; }
    if (a === '--finalize' || a === 'finalize') { args.mode = 'finalize'; continue; }
    if (a === '--rollback' || a === 'rollback') { args.mode = 'rollback'; continue; }
    if (a === '--dry-run' || a === 'dry-run' || a === 'plan') { args.mode = 'dry-run'; continue; }
    rest.push(a);
  }
  if (rest[0] === 'dry-run' || rest[0] === 'plan') args.mode = 'dry-run';
  else if (rest[0] === 'apply') args.mode = 'apply';
  else if (rest[0] === 'finalize') args.mode = 'finalize';
  else if (rest[0] === 'rollback') args.mode = 'rollback';
  return args;
}

function printPlan(plan) {
  if (!plan?.counts || !plan?.totals) {
    console.log(`knowledge v2 迁移 dry-run 不可用: ${plan?.code ?? 'UNKNOWN'}`);
    if (plan?.root) console.log(`root: ${plan.root}`);
    for (const e of plan?.errors ?? []) console.log(`  ${e.code ?? ''} ${e.msg ?? ''}`.trimEnd());
    return;
  }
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
    const res = await applyKnowledgeMigration(root, { maintenanceWindow: args.maintenanceWindow === true ? true : undefined });
    if (args.json) { console.log(JSON.stringify(res, null, 2)); }
    else if (!res.ok) {
      console.error(`apply 失败: ${res.code ?? 'UNKNOWN'}`);
      for (const e of res.errors ?? []) console.error(`  ${e}`);
      if (res.plan) printPlan(res.plan);
    } else {
      console.log(`apply ${res.alreadySwitched ? '（已切换，no-op）' : res.pending ? '（pending，等待提交公开层并 finalize）' : '完成'}: root=${res.root}`);
      if (res.counts) console.log(`create=${res.counts.create} skip=${res.counts.skip} blocked=${res.counts.blocked}`);
      if (res.snapshot) console.log(`快照: ${res.snapshot}`);
      for (const w of res.warnings ?? []) console.log(`警告 ${w.code} ${w.msg}`);
      if (res.publicCommitRequired) {
        console.log('下一步（必须在恢复运行时前完成）: git add docs/knowledge && git commit -m "chore: migrate knowledge to v2"');
        console.log('提交后执行: node scripts/knowledge-migrate-v2.mjs finalize --maintenance-window');
      }
    }
    if (!res.ok) process.exitCode = 1;
    return;
  }
  if (args.mode === 'finalize') {
    const res = await finalizeKnowledgeMigration(root, { maintenanceWindow: args.maintenanceWindow === true ? true : undefined });
    if (args.json) { console.log(JSON.stringify(res, null, 2)); }
    else if (!res.ok) {
      console.error(`finalize 失败: ${res.code ?? 'UNKNOWN'}`);
      for (const e of res.errors ?? []) console.error(`  ${e}`);
    } else {
      console.log(`finalize ${res.alreadySwitched ? '（已切换，no-op）' : '完成'}: root=${res.root}`);
    }
    if (!res.ok) process.exitCode = 1;
    return;
  }
  if (args.mode === 'rollback') {
    const res = await rollbackKnowledgeMigration(root, { maintenanceWindow: args.maintenanceWindow === true ? true : undefined });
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
