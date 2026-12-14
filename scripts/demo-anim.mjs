// 生长树动画演示：往目标仓库的 issues.json 注入 4 个演示 issue，按时间轴推进状态。
// 用法: node scripts/demo-anim.mjs --dir <仓库路径> [--delay 60] [--step 8] [--clean]
//   --dir    目标仓库（必填，无默认值）
//   --delay  开跑前倒计时秒数（给你切到面板的时间）
//   --step   每步状态推进间隔秒数（面板 6s 轮询，>=7 才保证每步被看到）
//   --clean  只清理演示 issue 后退出
// 只写 .Concerto/issues.json，不动 git、不起子会话。Ctrl+C 中止。
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const dirArg = arg('--dir', '');
if (!dirArg) { console.error('缺少 --dir <仓库路径>'); process.exit(2); }
const DIR = resolve(dirArg);
const DELAY = Number(arg('--delay', '60'));
const STEP = Number(arg('--step', '8'));
const FILE = join(DIR, '.Concerto', 'issues.json');
const MARK = '演示·';

const load = () => JSON.parse(readFileSync(FILE, 'utf8'));
const save = (data) => {
  const tmp = FILE + '.tmp';
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmp, FILE);
};
const setStatus = (id, status) => {
  const data = load();
  const it = data.issues.find((i) => String(i.id) === String(id));
  if (!it) return;
  it.status = status;
  it.updatedAt = new Date().toISOString();
  if (status === 'DONE' && !it.report) it.report = '[演示] 动画验证用假报告：这条 issue 是 demo-anim.mjs 生成的。';
  save(data);
  console.log(`  [${new Date().toLocaleTimeString()}] #${id} → ${status}`);
};
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

if (!existsSync(FILE)) { console.error('找不到 ' + FILE); process.exit(1); }

if (argv.includes('--clean')) {
  const data = load();
  const before = data.issues.length;
  data.issues = data.issues.filter((i) => !(i.title || '').startsWith(MARK));
  save(data);
  console.log(`已清理演示 issue ${before - data.issues.length} 条`);
  process.exit(0);
}

// 先清掉上次残留，再建 4 个新演示单；id 在含旧演示的最大值上递增，保证每次都是新节点（树才会生长）
const data = load();
const base = data.issues.reduce((m, i) => Math.max(m, Number(i.id) || 0), 0);
data.issues = data.issues.filter((i) => !(i.title || '').startsWith(MARK));
const ids = [1, 2, 3, 4].map((n) => String(base + n));
const titles = ['像素树生长动画验证 A', '统计卡筛选联动验证 B', '状态变色脉冲验证 C', '轮次合批验证 D'];
ids.forEach((id, n) => data.issues.push({
  id, title: MARK + titles[n], status: 'READY',
  folders: ['demo'], tags: ['demo'], changedFiles: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), report: '',
}));
save(data);
console.log(`已创建演示 issue: ${ids.map((i) => '#' + i).join(' ')}（初始全 READY，灰色节点）`);
console.log(`${DELAY}s 倒计时后开始推进状态，每 ${STEP}s 一步。请现在切到 BH 监控面板。`);

await sleep(DELAY);
const [A, B, C, D] = ids;
const script = [
  [A, 'RUNNING'], [B, 'RUNNING'],
  [A, 'REVIEW'], [A, 'DONE'],
  [B, 'REVIEW'], [C, 'RUNNING'], [B, 'DONE'],
  [C, 'REVIEW'], [D, 'RUNNING'], [C, 'DONE'],
  [D, 'REVIEW'], [D, 'DONE'],
];
for (const [id, st] of script) { setStatus(id, st); await sleep(STEP); }
console.log('演示完成：4 条全部 DONE（绿）。再跑 `node scripts/demo-anim.mjs --clean` 可清理。');
