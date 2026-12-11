#!/usr/bin/env node
/**
 * changelog-release —— 把 changelog.d/<单号>.md 碎片按单号升序拼成 CHANGELOG.md 的一段。
 *
 * #139：碎片化是为了让并行的分支各写各的文件，不再抢 CHANGELOG.md 的同一行。
 * 每单只写 `changelog.d/<单号>.md`（正文是这一单的 bullet，每条 `- ` 开头）；
 * 发版时跑本脚本，拼成 `## <YYYY-MM-DD>` 段插到现有最新版本段之前，
 * 再把碎片移进 `changelog.d/.released/<日期>-<单号>.md`（移动、不删，留痕）。
 *
 * 用法：
 *   node scripts/changelog-release.mjs [--dry-run] [--date YYYY-MM-DD] [--root <dir>]
 *   --dry-run  只打印将要写入的段落与移动清单，不落盘、不动碎片
 *   --date     段标题的日期（默认今天，UTC）
 *   --root     仓库根目录（默认本脚本所在仓库）
 *
 * 退出码：拼装成功 0；无碎片 1（打印「无碎片，未改动」——no-op 不是成功，免得
 * 谁看到 0 就以为 CHANGELOG 多了段）；碎片名不合约定（含非 `<单号>.md` 的 *.md）1
 * （列出全部坏名，写完 CHANGELOG 之前就报，一份不动）；参数/IO 出错 2。
 */
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FRAGMENT_DIR = 'changelog.d';
export const RELEASED_DIR = '.released';
export const CHANGELOG_FILE = 'CHANGELOG.md';

/** 仓库根（本脚本在 <root>/scripts/ 下）。 */
export function defaultRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..');
}

/**
 * 读碎片。只认 `<数字>.md`：README.md、`.released/` 及其它文件都不是碎片。
 * 返回按单号数值升序的 [{ id, file, bullets }]（行尾空白剥掉，缩进保留，
 * 因为 CHANGELOG 里的二级 bullet 靠缩进挂在父条下面）。
 *
 * 名字按 readdirSync 给的真实名判，**不做 toLowerCase 归一**：Windows/macOS 上
 * `CHANGELOG.D/` 与 `changelog.d/` 会被文件系统当成同一个目录（checkout 时合并），
 * Linux 上是两个；归一化只会让同一条碎片在不同平台得出相反结论（#259）。
 */
export function collectFragments(root) {
  const dir = join(root, FRAGMENT_DIR);
  if (!existsSync(dir)) return [];
  const out = [];
  const badNames = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    // 前导零直接拒：`007.md` 与 `7.md` 是同一单，收下来会在 .released/ 里撞名、
    // 后者覆盖前者的留痕。README 本来就禁，这里做成硬错（exit 1），不靠「重名加后缀」蒙。
    if (/^0\d+\.md$/.test(entry.name)) {
      const error = new Error(
        `碎片文件名带前导零：${entry.name}（应为 ${entry.name.replace(/^0+/, '')}）`,
      );
      error.code = 'FRAGMENT_NAME';
      throw error;
    }
    const m = /^(\d+)\.md$/.exec(entry.name);
    if (!m) {
      // 不是碎片名的 *.md 一律硬错（#259）：以前静默 continue，作者以为条目会进 CHANGELOG，
      // 实际脚本侧和判据侧都不出声地丢掉。README.md 是文档，`.` 开头的是隐藏草稿，都不算碎片。
      if (entry.name.endsWith('.md') && entry.name !== 'README.md' && !entry.name.startsWith('.')) {
        badNames.push(entry.name);
      }
      continue;
    }
    const bullets = readFileSync(join(dir, entry.name), 'utf8')
      .split(/\r?\n/)
      .filter((line) => /^\s*- \S/.test(line))
      .map((line) => line.replace(/\s+$/, ''));
    out.push({ id: Number(m[1]), file: entry.name, bullets });
  }
  // 坏名一次全列出来（不只第一个），且发生在写 CHANGELOG 之前：出错就一份不动。
  if (badNames.length) {
    const error = new Error(
      `碎片文件名不合约定（应为 <单号>.md，纯数字）：${badNames.sort().join('、')}`,
    );
    error.code = 'FRAGMENT_NAME_BAD';
    throw error;
  }
  // 单号数值升序：`10` 排在 `9` 后面，不按字符串比。
  return out.sort((a, b) => a.id - b.id);
}

/** 拼一个版本段：`## <date>` + 各碎片 bullet（碎片已按号升序）。 */
export function buildSection(fragments, date) {
  const lines = [`## ${date}`];
  for (const f of fragments) lines.push(...f.bullets);
  return lines.join('\n');
}

/** 插到现有最新版本段（第一条 `## ` 标题）之前；文件里没有版本段就追加到末尾。 */
export function insertSection(changelog, section) {
  const lines = changelog.split(/\r?\n/);
  const idx = lines.findIndex((line) => line.startsWith('## '));
  if (idx < 0) return `${changelog.replace(/\s*$/, '')}\n\n${section}\n`;
  return [...lines.slice(0, idx), ...section.split('\n'), '', ...lines.slice(idx)].join('\n');
}

/** 目标文件已存在时换个名字，绝不用新的覆盖旧的（`.released/` 是留痕，不是缓存）。 */
function freeName(dir, base, ext) {
  let name = `${base}${ext}`;
  for (let n = 2; existsSync(join(dir, name)); n += 1) name = `${base}-${n}${ext}`;
  return name;
}

/**
 * 跑一次拼装。返回结构化结果（CLI 与测试共用同一份逻辑）。
 * @returns {{ok:boolean, changed:boolean, dryRun:boolean, date:string, reason?:string,
 *            section?:string, fragments?:Array, moves?:Array, skipped?:Array,
 *            before?:string, after?:string}}
 */
export function release(opts = {}) {
  const root = opts.root ?? defaultRoot();
  const date = opts.date ?? new Date().toISOString().slice(0, 10);
  const dryRun = Boolean(opts.dryRun);
  const all = collectFragments(root);
  const fragments = all.filter((f) => f.bullets.length > 0);
  const skipped = all.filter((f) => f.bullets.length === 0);

  if (!fragments.length) {
    return { ok: false, changed: false, dryRun, date, reason: '无碎片，未改动', skipped };
  }

  const section = buildSection(fragments, date);
  const changelogPath = join(root, CHANGELOG_FILE);
  const before = existsSync(changelogPath) ? readFileSync(changelogPath, 'utf8') : '# Changelog\n';
  const after = insertSection(before, section);
  const releasedDir = join(root, FRAGMENT_DIR, RELEASED_DIR);
  const moves = fragments.map((f) => {
    const name = freeName(releasedDir, `${date}-${f.id}`, '.md');
    return { from: join(root, FRAGMENT_DIR, f.file), to: join(releasedDir, name) };
  });

  if (!dryRun) {
    writeFileSync(changelogPath, after);
    mkdirSync(releasedDir, { recursive: true });
    for (const move of moves) renameSync(move.from, move.to);
  }
  return {
    ok: true, changed: !dryRun, dryRun, date, section, fragments, moves, skipped, before, after,
  };
}

function parseArgs(argv) {
  const opts = { dryRun: false, date: undefined, root: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--date') opts.date = argv[++i];
    else if (arg === '--root') opts.root = argv[++i];
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else return { error: `不认识的参数：${arg}` };
  }
  if (opts.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(opts.date)) {
    return { error: `--date 要 YYYY-MM-DD：${opts.date}` };
  }
  return opts;
}

function main() {
  try {
    run();
  } catch (error) {
    console.error(`changelog-release: ${error?.message ?? error}`);
    // 碎片名不合约定是作者要改的东西（exit 1，与「无碎片」同一档：跑完但没发版）；
    // 其余（读/写/移动失败）是环境问题，exit 2 —— 头注释承诺的就是这个码。
    process.exitCode = /^FRAGMENT_NAME/.test(error?.code ?? '') ? 1 : 2;
  }
}

function run() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error) {
    console.error(`changelog-release: ${opts.error}`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    console.log('用法：node scripts/changelog-release.mjs [--dry-run] [--date YYYY-MM-DD] [--root <dir>]');
    return;
  }
  const result = release(opts);
  for (const f of result.skipped ?? []) {
    console.error(`changelog-release: ${f.file} 里没有任何 \`- \` bullet，已跳过（未移动，先补内容）`);
  }
  if (!result.ok) {
    console.log(result.reason);
    process.exitCode = 1;
    return;
  }
  if (result.dryRun) {
    console.log(`[dry-run] 以下段落将插入 ${CHANGELOG_FILE}（未落盘）：\n`);
    console.log(result.section);
    console.log('\n[dry-run] 将移动的碎片：');
    for (const move of result.moves) console.log(`  ${move.from} -> ${move.to}`);
    return;
  }
  console.log(`${CHANGELOG_FILE} 已新增 ${result.date} 段（${result.fragments.length} 个碎片，按单号升序）`);
  for (const move of result.moves) console.log(`  ${move.from} -> ${move.to}`);
  if (result.skipped.length) console.error(`另有 ${result.skipped.length} 个空碎片未移动`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
