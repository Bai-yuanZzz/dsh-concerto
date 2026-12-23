#!/usr/bin/env node
// scripts/knowledge-retrieval-eval.mjs — 知识层检索离线评测（#342）
// 固定 fixture 查询集 + 确定性假 embedder（无网络、无外部依赖），输出 lexical/semantic/hybrid 的 recall@3 与 MRR 对比。
// 用法：node scripts/knowledge-retrieval-eval.mjs [--json]
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addKnowledge } from '../lib/concerto-knowledge-store.js';
import { retrieveKnowledge } from '../lib/concerto-knowledge-loop.js';

const CONCEPTS = [
  ['发布', '部署', '上线', '流水线', 'pipeline', 'deploy'],
  ['缓存', 'cache', 'node_modules', '依赖'],
  ['数据库', '迁移', 'schema', 'migration'],
  ['权限', '授权', 'token', '密钥'],
];

/** 确定性假 embedder：按概念词表计数的 4 维向量（离线、可复现）。 */
export function fakeEmbed(text) {
  const s = String(text ?? '').toLowerCase();
  const vec = [0, 0, 0, 0];
  CONCEPTS.forEach((words, i) => {
    for (const w of words) if (s.includes(w)) vec[i] += 1;
  });
  if (!vec.some((x) => x > 0)) vec[3] = 0.01;
  return vec;
}

const FIXTURES = [
  { rule: 'CI 流水线红灯时先查依赖缓存锁', query: '发布流程挂了', expect: '流水线' },
  { rule: '数据库迁移前先备份 schema', query: '数据库迁移失败', expect: '数据库迁移' },
  { rule: '密钥不得写入日志', query: '授权 token 凭据', expect: '密钥' },
];

function metrics(results, expectId) {
  const rank = results.findIndex((h) => h.id === expectId);
  return { hit: rank >= 0 && rank < 3, reciprocalRank: rank >= 0 ? 1 / (rank + 1) : 0 };
}

async function main() {
  const base = mkdtempSync(join(tmpdir(), 'kb-eval-'));
  const root = join(base, '.Concerto', 'worktrees', 'issue-eval');
  mkdirSync(join(base, '.Concerto', 'memory'), { recursive: true });
  mkdirSync(root, { recursive: true });
  try {
    const created = [];
    for (const fx of FIXTURES) {
      const { item } = await addKnowledge(root, {
        rule: fx.rule, kind: 'fact', repos: ['repo-a'], status: 'draft',
      });
      created.push({ id: item.id, ...fx });
    }
    const embedder = { embed: async (t) => fakeEmbed(t), embedBatch: async (ts) => ts.map(fakeEmbed) };
    const embedConfig = { provider: 'ollama', endpoint: 'http://127.0.0.1:9/api/embeddings', model: 'fixture-bge' };
    const report = {};
    for (const mode of ['lexical', 'semantic', 'hybrid']) {
      let recallSum = 0;
      let mrrSum = 0;
      const perQuery = [];
      for (const fx of created) {
        const res = await retrieveKnowledge(root, {
          query: fx.query, repos: ['repo-a'], includeDraft: true, includeMemory: false, limit: 3,
          ...(mode === 'lexical' ? {} : { mode, embedder, embedConfig, embedEnv: {} }),
        });
        const m = metrics(res.hits, fx.id);
        recallSum += m.hit ? 1 : 0;
        mrrSum += m.reciprocalRank;
        perQuery.push({ query: fx.query, expect: fx.id, top: res.hits[0]?.id ?? null, hit: m.hit, rr: m.reciprocalRank });
      }
      report[mode] = {
        recallAt3: recallSum / created.length,
        mrr: mrrSum / created.length,
        queries: perQuery,
      };
    }
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log('# 知识层检索离线评测（fixed fixture, fake embedder, 无网络）');
      console.log(`# 查询数=${created.length} k=3`);
      for (const mode of ['lexical', 'semantic', 'hybrid']) {
        const r = report[mode];
        console.log(`${mode.padEnd(8)} recall@3=${r.recallAt3.toFixed(2)}  MRR=${r.mrr.toFixed(2)}`);
        for (const q of r.queries) {
          console.log(`  - q="${q.query}" expect=${q.expect} top=${q.top ?? '(无命中)'} hit=${q.hit} rr=${q.rr.toFixed(2)}`);
        }
      }
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
