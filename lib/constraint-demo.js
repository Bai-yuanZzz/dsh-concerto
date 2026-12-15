/**
 * constraint-demo —— demo：临时 git 仓覆盖 PASS / FAIL / WARN / 降级。
 * #107 从 lib/concerto-constraints.js 原样搬出（纯搬家、零行为变化）。
 * 直跑 `node lib/concerto-constraints.js` 时由 barrel 触发（见 barrel 末尾的 argv 门）。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from './constraint-util.js';
import { BUILTIN } from './constraint-defs.js';
import { loadConstraints } from './constraint-load.js';
import { checkDiff, formatReport } from './constraint-engine.js';

export function runDemo() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-constraints-'));
  const sh = (args) => git(dir, args);
  try {
    sh(['init', '-q']);
    sh(['config', 'user.email', 'demo@example.com']);
    sh(['config', 'user.name', 'demo']);
    writeFileSync(join(dir, 'app.js'), 'export const a = 1;\n', 'utf8');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { a: '1.0.0' } }, null, 2), 'utf8');
    sh(['add', '-A']);
    sh(['commit', '-qm', 'init']);

    // PASS：无改动
    const clean = checkDiff(dir, { scope: ['app.js'], constraints: BUILTIN });
    if (clean.verdict !== 'PASS' || clean.hits.length) throw new Error(`PASS 路径不对：${JSON.stringify(clean)}`);

    // FAIL：改 app.js，写域是 lib
    writeFileSync(join(dir, 'app.js'), 'export const a = 2;\n', 'utf8');
    const outside = checkDiff(dir, { scope: ['lib'], constraints: BUILTIN });
    if (outside.verdict !== 'FAIL' || !outside.hits.some((h) => h.id === 'outside-write-scope')) {
      throw new Error(`FAIL 路径不对：${JSON.stringify(outside)}`);
    }
    if (!/^VERDICT: FAIL$/m.test(formatReport(outside).split('\n').pop())) throw new Error('formatReport 末行不对');

    // FAIL：新增疑似密钥（运行时拼出来，源码里不留字面量）
    const fakeKey = ['sk', 'demo'.repeat(6)].join('-');
    writeFileSync(join(dir, 'app.js'), `export const a = 2;\nconst KEY = "${fakeKey}";\n`, 'utf8');
    const secret = checkDiff(dir, { scope: ['app.js'], constraints: BUILTIN });
    if (secret.verdict !== 'FAIL' || !secret.hits.some((h) => h.id === 'secret-in-code')) {
      throw new Error(`secret 路径不对：${JSON.stringify(secret)}`);
    }

    // 误报：构建产物单行压缩 → 不该判 secret-in-code，但要留一条 WARN（别静默）
    writeFileSync(join(dir, 'app.js'), 'export const a = 1;\n', 'utf8');
    mkdirSync(join(dir, 'lib', 'web-dist'), { recursive: true });
    const minified = `function ep(e,t){return {token:"${'A'.repeat(200)}"}}` + 'x'.repeat(1200);
    writeFileSync(join(dir, 'lib', 'web-dist', 'concerto.js'), `${minified}\n`, 'utf8');
    const artifact = checkDiff(dir, { scope: ['lib/web-dist'], constraints: BUILTIN });
    if (artifact.hits.some((h) => h.id === 'secret-in-code')) {
      throw new Error(`压缩产物不应 FAIL secret-in-code：${JSON.stringify(artifact.hits)}`);
    }
    if (!artifact.warnings.some((w) => /secret-in-code 跳过/.test(w))) {
      throw new Error(`跳过压缩产物要留 WARN：${JSON.stringify(artifact.warnings)}`);
    }
    // 路径不像产物但单行超长 → 同样按压缩产物跳过并计数
    writeFileSync(join(dir, 'big.js'), `const t = {token:"${'B'.repeat(200)}"};${'y'.repeat(1200)}\n`, 'utf8');
    const big = checkDiff(dir, { scope: ['big.js'], constraints: BUILTIN });
    if (big.hits.some((h) => h.id === 'secret-in-code') || !/超长单行 1 行/.test(big.warnings.join('\n'))) {
      throw new Error(`超长单行应按压缩产物跳过并留 WARN：${JSON.stringify(big)}`);
    }
    // 名字里带 dist 的普通源码不享受豁免：真密钥仍 FAIL
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'dist-utils.js'), `const k = "${fakeKey}";\n`, 'utf8');
    const named = checkDiff(dir, { scope: ['src'], constraints: BUILTIN });
    if (named.verdict !== 'FAIL' || !named.hits.some((h) => h.id === 'secret-in-code')) {
      throw new Error(`普通源码里的真密钥应仍 FAIL：${JSON.stringify(named)}`);
    }
    rmSync(join(dir, 'lib'), { recursive: true, force: true });
    rmSync(join(dir, 'big.js'), { force: true });
    rmSync(join(dir, 'src'), { recursive: true, force: true });

    // WARN：新增依赖（app.js 先复原，别让上一步的密钥串场）
    writeFileSync(join(dir, 'app.js'), 'export const a = 1;\n', 'utf8');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { a: '1.0.0', b: '2.0.0' } }, null, 2), 'utf8');
    const dep = checkDiff(dir, { scope: ['app.js', 'package.json'], constraints: BUILTIN });
    if (dep.verdict !== 'WARN' || !dep.hits.some((h) => h.id === 'dependency-added')) {
      throw new Error(`WARN 路径不对：${JSON.stringify(dep)}`);
    }

    // 坏 constraints.md：降级忽略，不抛
    mkdirSync(join(dir, 'docs'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'constraints.md'), '| 没有id列 | x |\n|---|---|\n| a | b |\n', 'utf8');
    const loaded = loadConstraints(dir);
    if (!loaded.warnings.length || !loaded.items.length) throw new Error('坏 constraints.md 未降级');

    // git 跑不动（非仓库目录）：UNKNOWN，不是 WARN —— 判不了不能当没问题
    const plain = mkdtempSync(join(tmpdir(), 'cs-constraints-nogit-'));
    try {
      const broken = checkDiff(plain, { scope: ['a'] });
      if (broken.verdict !== 'UNKNOWN' || !broken.reason) {
        throw new Error(`git 跑不动应为 UNKNOWN：${JSON.stringify(broken)}`);
      }
      if (!/^VERDICT: UNKNOWN$/m.test(formatReport(broken).split('\n').pop())) {
        throw new Error('UNKNOWN 的报告末行不对');
      }
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }

    // 删除语义：写域内 WARN（列出来让人看见）、写域外 FAIL、无写域 WARN
    sh(['rm', '-q', 'app.js']);
    const delIn = checkDiff(dir, { scope: ['app.js', 'package.json', 'docs/constraints.md'], constraints: BUILTIN });
    if (delIn.verdict !== 'WARN' || !delIn.hits.some((h) => h.id === 'delete-not-declared' && h.level === 'WARN' && /app\.js$/.test(h.path))) {
      throw new Error(`写域内删除应为 WARN 且列出路径：${JSON.stringify(delIn)}`);
    }
    const delOut = checkDiff(dir, { scope: ['src'], constraints: BUILTIN });
    if (delOut.verdict !== 'FAIL' || !delOut.hits.some((h) => h.id === 'delete-not-declared' && h.level === 'FAIL')) {
      throw new Error(`写域外删除应 FAIL：${JSON.stringify(delOut)}`);
    }
    const delNoScope = checkDiff(dir, { scope: [], constraints: BUILTIN });
    if (delNoScope.verdict === 'FAIL' || !delNoScope.hits.some((h) => h.id === 'delete-not-declared' && h.level === 'WARN')) {
      throw new Error(`无写域时删除应降 WARN：${JSON.stringify(delNoScope)}`);
    }
    // 报告里显式声明删除（`[删除] <path>` 由 declaredDeletes 传入）→ 不再提示
    const delDeclared = checkDiff(dir, { scope: ['src'], declaredDeletes: ['app.js'], constraints: BUILTIN });
    if (delDeclared.hits.some((h) => h.id === 'delete-not-declared')) {
      throw new Error('已声明的删除仍被提示');
    }
    // git rm 把删除也暂存了，所以要从 HEAD 取回，不能只从 index 取
    sh(['checkout', 'HEAD', '--', 'app.js']);
    // 写域 glob：`**` 要含零层目录（src/**/*.js 同时命中 src/x.js 与 src/a/x.js）
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'flat.js'), 'export const f = 1;\n', 'utf8');
    const flat = checkDiff(dir, { scope: ['src/**/*.js'] });
    if (flat.hits.some((h) => h.id === 'outside-write-scope' && /src\/flat\.js$/.test(h.path))) {
      throw new Error('glob ** 未匹配零层目录');
    }

    // 基分支缺失：只有 trunk 时不能退 HEAD 静默 PASS —— 已 commit 的改动会全部隐身
    const trunkOnly = mkdtempSync(join(tmpdir(), 'cs-constraints-trunk-'));
    try {
      git(trunkOnly, ['init', '-q', '-b', 'trunk']);
      git(trunkOnly, ['config', 'user.email', 'd@e.com']);
      git(trunkOnly, ['config', 'user.name', 'd']);
      writeFileSync(join(trunkOnly, 'a.txt'), 'x\n', 'utf8');
      git(trunkOnly, ['add', '-A']);
      git(trunkOnly, ['commit', '-qm', 'init']);
      writeFileSync(join(trunkOnly, 'a.txt'), 'y\n', 'utf8');
      git(trunkOnly, ['commit', '-aqm', 'change']);
      const noBase = checkDiff(trunkOnly, { scope: ['a.txt'] });
      if (noBase.verdict !== 'UNKNOWN' || !/基线分支/.test(String(noBase.reason))) {
        throw new Error(`基分支缺失应为 UNKNOWN：${JSON.stringify(noBase)}`);
      }
    } finally {
      rmSync(trunkOnly, { recursive: true, force: true });
    }

    // 规则降级攻击：副本里把 outside-write-scope 降成 WARN。
    // 真正的防线是「合并闸只从合并目标读规则」——拿主仓（无此文件）的规则判副本时越界仍 FAIL。
    mkdirSync(join(dir, 'docs'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'constraints.md'), '| id | level | when |\n|---|---|---|\n| outside-write-scope | WARN | 任意 |\n| constraint-rules-modified | PASS | 任意 |\n', 'utf8');
    const withRules = loadConstraints(dir);
    const rulesMod = withRules.items.find((i) => i.id === 'constraint-rules-modified');
    if (rulesMod?.level !== 'WARN') throw new Error(`constraint-rules-modified 被项目层降级了：${JSON.stringify(rulesMod)}`);
    const reported = checkDiff(dir, { scope: ['lib'], constraints: withRules.items });
    if (!reported.hits.some((h) => h.id === 'constraint-rules-modified' && h.level === 'WARN')) {
      throw new Error(`改 docs/constraints.md 应触发 constraint-rules-modified：${JSON.stringify(reported)}`);
    }
    if (BUILTIN.find((i) => i.id === 'constraint-rules-modified')?.fixed !== true) {
      throw new Error('constraint-rules-modified 应为 fixed');
    }
    const fromTarget = checkDiff(dir, { scope: ['lib'], constraints: BUILTIN });
    if (fromTarget.verdict !== 'FAIL' || !fromTarget.hits.some((h) => h.id === 'outside-write-scope' && h.level === 'FAIL')) {
      throw new Error(`拿主仓规则判副本时越界应仍 FAIL：${JSON.stringify(fromTarget)}`);
    }

    console.log('demo OK');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
