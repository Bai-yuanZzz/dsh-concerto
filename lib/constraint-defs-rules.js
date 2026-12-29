/**
 * constraint-defs-rules —— 内置判据（档②，共 <!-- constraints:count:rules -->17<!-- /constraints:count --> 条）。
 *
 * #280：docs/rules-injection-design.md:80-103 的档② <!-- constraints:count:rules -->17<!-- /constraints:count --> 条从提示词落成机器判据，
 * 一律 WARN（只提示，不改现有闸的放行行为）。来源：.Concerto/memory/rules.json 的
 * 规则序号 1/4/5/7/8/10/12/13/14/19/21/23/25/31/38/39/44，分类结果不动。
 * 每条的触发条件与反向用例见 docs/rules-injection-design.md:87-103 第 3/4 列。
 *
 * 全部共用下面一个 scan()（文件集合 + 新增行模式 + 少量组合条件）；RULES_DEFS 只写数据，
 * 不逐条复制 run（条数以上面的标记为准，这里不手抄）。判不了的一律返回 [] 并写 ctx.warnings，
 * 不设 ctx.unknown —— WARN 判据不该把整轮推成 UNKNOWN。
 */
import { git, MAX_EVIDENCE } from './constraint-util.js';

const norm = (p) => String(p).replace(/\\/g, '/');
const MERGE_SUBJECT = /^(?:Merge branch|Merge pull request|merge issue-|merge #\d+|Merge remote-tracking)/;
const IDENTITY_SANITIZER = /^(?:normalizeIssueId|normalize\w*|\w*[Ss]anitize\w*|escape\w*)$/;
const SAFE_ASSIGN = /\b(?:const|let|var)\s+([\w$]+)\s*=\s*([\w$]+)\s*\(/;

/**
 * 档② 唯一的 diff 扫描 helper。opts：
 *   files       新增行路径需命中的正则（省略=任意路径）
 *   line        新增行文本需命中的正则
 *   absent      diff.files 里出现该路径即放过（「本轮已改 X」类否定条件）
 *   requireAll  diff.files 里这些路径全齐才放过（三同步类条件；缺任一才判）
 *   removed     diff.removed 里需有命中行（改共享导出类条件）
 *   deletedRef  新增行还需提到某个 status=D 的文件（死命令类条件）
 *   unlessAny   任一新增行命中该正则即放过（双信号 / 显式声明类豁免）
 *   minFiles    命中不同文件数下限（症状路径叠 guard 类条件）
 *   subjects    仓库级检查：只在 HEAD 属 main/master 时读 git log base..head 的非 merge subject
 *   sanitizedInterp  插值标识符由消毒器赋值（本行/上一行）或带 `// gate: safe` 时放过该行
 *   action      命中时的文案
 */
function scan(ctx, opts) {
  const {
    files, line, absent, requireAll, removed, deletedRef, unlessAny,
    minFiles = 1, subjects = false, action = '',
  } = opts;
  const changed = (ctx.diff.files ?? []).map((f) => ({ ...f, path: norm(f.path) }));
  const added = (ctx.diff.addedAt ?? []).map((a) => ({ ...a, path: norm(a.path) }));
  const has = (re) => changed.some((f) => re.test(f.path));
  const hit = (path, num, evidence) => ({ path, line: num, evidence });
  const why = (a) => `${action}；命中行：${a.text.trim().slice(0, MAX_EVIDENCE)}`;

  if (subjects) {
    // 「主干只接合并 commit」是仓库级检查，不是 diff 作用域检查：合并闸以 dir=副本 跑 checkDiff
    // （base=merge-base(main,HEAD)、head=WORKTREE），副本分支上 base..HEAD 读到的是副本自己的
    // feat(...)/fix(...)，每条 issue 合并都会多一条 WARN 把 verdict 从 PASS 拉成 WARN。
    // 所以只审 HEAD 真是主干的树；不在主干上直接不命中（返回空），git 跑不动同样不判。
    let branch;
    try {
      branch = git(ctx.dir, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    } catch (error) {
      ctx.warnings?.push(`main-merge-only 读不到当前分支（${error?.message ?? error}），本次不判`);
      return [];
    }
    if (!/^(?:main|master)$/.test(branch)) return [];
    // 空 diff 不误报：工作树干净时没有「本次改动」，也不该翻区间里的历史提交。
    if (!changed.length || !ctx.base) return [];
    const head = !ctx.head || ctx.head === 'WORKTREE' ? 'HEAD' : ctx.head;
    let subjectsOfRange;
    try {
      subjectsOfRange = git(ctx.dir, ['log', '--format=%s', `${ctx.base}..${head}`])
        .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    } catch (error) {
      ctx.warnings?.push(`main-merge-only 读不到区间提交（${error?.message ?? error}），本次不判`);
      return [];
    }
    return subjectsOfRange
      .filter((s) => !MERGE_SUBJECT.test(s))
      .map((s) => hit(changed[0].path, 1, `${action}；提交 subject：「${s.slice(0, MAX_EVIDENCE)}」`));
  }

  if (absent && has(absent)) return [];
  if (requireAll && requireAll.every((re) => has(re))) return [];
  if (removed && !(ctx.diff.removed ?? []).some((t) => removed.test(t))) return [];
  if (unlessAny && added.some((a) => unlessAny.test(a.text))) return [];
  const deleted = changed.filter((f) => f.status === 'D');
  if (deletedRef && !deleted.length) return [];

  const hits = added.filter((a) => {
    if (files && !files.test(a.path)) return false;
    if (!line.test(a.text)) return false;
    if (opts.sanitizedInterp) {
      const id = /\$\{\s*([\w$]+)\s*\}/.exec(a.text)?.[1];
      const safe = added.some((b) => {
        if (b.path !== a.path || (b.line !== a.line && b.line !== a.line - 1)) return false;
        if (b.text.includes('// gate: safe')) return true;
        const m = SAFE_ASSIGN.exec(b.text);
        return !!m && m[1] === id && IDENTITY_SANITIZER.test(m[2]);
      });
      if (safe) return false;
    }
    if (!deletedRef) return true;
    return deleted.some((d) => a.text.includes(d.path) || a.text.includes(d.path.split('/').pop()));
  });
  if (new Set(hits.map((a) => a.path)).size < minFiles) return [];
  return hits.map((a) => hit(a.path, a.line, why(a)));
}

const def = (id, when, check, action, opts) => ({
  id, level: 'WARN', when, check, action,
  run: (ctx) => scan(ctx, { action, ...opts }),
});

export const RULES_DEFS = [
  def(
    'report-on-disk',
    'REVIEW 报告里写「实测/已跑/验证：跑过」，但本轮 diff 没有 docs/ 或 .Concerto/ 台账新增',
    '扫 .md 新增行里的报告性声明（验证：跑过 / 实测 / 已跑 / 报告已发会话），且 diff.files 没有 docs/ 或 .Concerto/ 路径才提示；会话里的报告不是 diff，判不了，只认 diff 里出现的声明行',
    '审查/排查报告当场落盘到 docs/ 或台账，只发会话会被压缩丢失',
    { files: /\.md$/, line: /(?:验证[:：]\s*跑过|实测[:：]|已跑[:：]|报告已发会话)/, absent: /^(?:docs\/|\.Concerto\/)/ },
  ),
  def(
    'lesson-declare-home',
    '新增 `- [经验]` 行没写 `@gate:` 也没写 `@nongate:`',
    '只扫 .md 新增行里的 `- [经验]` 条目，用负向先行断言逐行判行内有没有 @gate:/@nongate:；没有归宿即提示',
    '经验条目行尾补 @gate:<判据id> 或 @nongate:<理由>，二者必居其一',
    { files: /\.md$/, line: /-\s*\[经验\](?!.*@(?:non)?gate[:：])/ },
  ),
  def(
    'fix-root-mechanism',
    '多个调用点各自新增判空 return 之类症状 guard，而共享函数未改',
    '扫 .js 新增行的判空 return 形态，要求命中 ≥2 个不同文件（按文件集合判，不数关键词）；diff 里已有 lib/constraint-defs-*.js 机制层改动时放过',
    '修在机制上：guard 收进共享函数一处，别在症状路径叠特判或后置校验',
    { files: /\.js$/, line: /^\s*if\s*\(\s*!\s*[\w.$]+\s*\)\s*return\b/, minFiles: 2, absent: /^lib\/constraint-defs-[\w-]*\.js$/ },
  ),
  def(
    'flatten-evidence-args',
    '证据日志写入函数签名出现可被覆盖的多个字段参数',
    '扫 .js/.mjs 新增行里名字含 log/evidence 的函数声明，签名里有逗号（多参数）即提示；单个 JSON 字符串参数不命中',
    '入参压平成单个 JSON 字符串，字段不由调用方覆盖',
    { files: /\.(?:js|mjs)$/, line: /(?:function\s+\w*(?:log|evidence)\w*|(?:const|let)\s+\w*(?:log|evidence)\w*\s*=\s*\()\s*[^)]*,[^)]*\)/i },
  ),
  def(
    'diff-shared-fields',
    '共享导出函数签名被改窄（- 行多参数 / + 行少参数），调用点未同步新字段',
    '要求 diff.removed 里有 lib/*.js 的多参数 export 签名、新增行里有少参数 export 签名；只按文件名比对的夹具不会命中',
    '逐字段对照旧实现与全部调用点，丢字段 = 静默降级；新增字段同步所有写盘点',
    { files: /^lib\/.*\.js$/, removed: /export\s+(?:async\s+)?function\s+\w+\([^)]*,[^)]*\)/, line: /export\s+(?:async\s+)?function\s+\w+\([^)]*\)/ },
  ),
  def(
    'sweep-dead-selfrefs',
    '删了文件，但 README/CHANGELOG/docs 新增行里仍留着指向该文件的「可跑」命令',
    '从 diff.files 取 status=D 的路径，扫 .md 新增行里同时含该路径（或文件名）与 node/npm/pnpm/npx 命令形态的死命令；只扫 docs/ 会漏',
    '同单扫一遍「谁还在自称可跑」，删掉或改写指向已删文件的死命令',
    { files: /\.md$/, line: /\b(?:node|npm|pnpm|npx)\s+\S/, deletedRef: true },
  ),
  def(
    'state-root-parity',
    '状态机制测试夹具把 cwd 与 root 设成同一目录',
    '扫 test/*.mjs 新增行里的同值对象字面量（反向引用同一行内捕获的标识符）；跨行赋值形态是已知边界，交给审校',
    '写侧与读侧各自从真实布局找根并断言落点相同；cwd 与 root 同目录的夹具会让根不一致缺陷全绿',
    { files: /^test\/.*\.mjs$/, line: /\{\s*(?:cwd|root)\s*:\s*([\w.]+)\s*,\s*(?:root|cwd)\s*:\s*\1\s*\}/ },
  ),
  def(
    'lesson-gate-exists',
    '文档写「教训已修」，本轮 diff 却没有任何 lib/constraint-defs-*.js 改动',
    '扫 .md 新增行里的「教训已修」类声明，diff.files 里没有 lib/constraint-defs- 前缀模块即提示；按路径模式判，不硬编码 id 清单',
    '教训落成机器闸（改 lib/constraint-defs-*.js），只写文档视为未修',
    { files: /\.md$/, line: /(?:教训已修|教训已落成机器闸|已修在机制上)/, absent: /^lib\/constraint-defs-/ },
  ),
  def(
    'plugin-name-threeway',
    '改包名相关配置时 junction / profile package.json / patch.yml 三处没同时动',
    '新增行命中三处真实形态（patch.yml 的 `insert name:`、package.json 的 `dependencies`/`dsh.bundles` 键、junction 目录路径片段），且 diff.files 没齐三处路径模式时提示；叙述性文字不算',
    '三同步：junction 目录名 / profile package.json 的 dependencies+dsh.bundles / patch.yml insert name',
    { files: /\.(?:json|ya?ml|js|md)$/, line: /(?:insert\s+name\s*:|["'](?:dependencies|dsh\.bundles)["']\s*:|[\/\\]junction[\/\\])/, requireAll: [/package\.json$/, /patch\.ya?ml$/, /(?:junction|profile|bundles)/i] },
  ),
  def(
    'plan-deviation-declared',
    '报告里出现偏离叙述，却没有「偏离第 N 步」的显式声明',
    '扫 .md 新增行里的偏离叙述（未按第 N 步 / 改了做法），全文新增行都没有「偏离第 N 步」声明行时提示；返工豁免靠这行声明，不解析施工单',
    '施工单 N 步的任何偏离在报告里显式写「偏离第 N 步：…」并说明理由',
    { files: /\.md$/, line: /(?:未按第\s*\d+\s*步|没按施工单|改了做法|做法改成)/, unlessAny: /偏离第\s*\d+\s*步/ },
  ),
  def(
    'report-line-ref-live',
    '报告/任务书里的坐标是按 diff 偏移或记忆推算，不是当场 grep -n 的现场值',
    '扫 .md 新增行里的推算措辞（按 diff 偏移 / 按记忆 / 推算）；只判措辞声明，目标文件与行号由 doc-line-ref-targets 管',
    '每个 file:line 当场 grep -n 取现场值，取不到写「未定位」',
    { files: /\.md$/, line: /(?:按\s*(?:diff\s*)?偏移|按记忆|推算)/ },
  ),
  def(
    'stamp-receiver-side',
    '跨会话投递模板里拼调用方传入的身份字段',
    '扫 .js/.mjs/.md 新增行里模板插值直接引用 from/byRole/by/sender/role 等自报身份字段；只查 byRole 一处换个入口就漏。出口同 shell 规则：本行/上一行有 `// gate: safe` 或该标识符由消毒器（normalizeIssueId 等）赋值时不判',
    '来源标识由收到投递的那侧插件按登记身份盖章，判不出身份时写「未知」',
    { files: /\.(?:js|mjs|md)$/, line: /\$\{\s*(?:from|byRole|by|sender|role)\s*\}/, sanitizedInterp: true },
  ),
  def(
    'docs-exit-run-verified',
    'docs 新增「走 code_op op=…」出口文案，本轮 diff 却没有对应 test/*.mjs 用例',
    '扫 .md 新增行里的出口文案，diff.files 里没有 test/*.mjs 时提示；出口必须用该错误自身的场景真跑一遍',
    '承诺面文案里的出口先构造出该错误场景，再断言出口真能走通',
    { files: /\.md$/, line: /(?:出口[:：]\s*`?code_op|走\s*`?code_op\s+op=)/, absent: /^test\/.*\.mjs$/ },
  ),
  def(
    'review-coverage-denominator',
    '审校报告 TEST-COVERAGE 写 executed=0 却列了读文件/grep 等动作',
    '扫 .md 新增行里的 TEST-COVERAGE: executed=0/N 形态；只看 VERDICT 行的判法不会命中',
    '分母把读文件/grep 计成已执行，按 test/constraints-injection.test.mjs 的口径填',
    { files: /\.md$/, line: /TEST-COVERAGE:\s*executed=0\s*\// },
  ),
  def(
    'test-process-dual-signal',
    '判「是否测试进程」只用 NODE_TEST_CONTEXT 或 process.argv 单信号',
    '扫 .js/.mjs 新增行里的单信号判定，全文新增行没有 process.execArgv 时提示（--test-isolation=none 下 NODE_TEST_CONTEXT 不设）',
    'argv 与 execArgv 两个数组都看；真实家目录用 os.userInfo().homedir',
    { files: /\.(?:js|mjs)$/, line: /(?:NODE_TEST_CONTEXT|process\.argv)/, unlessAny: /process\.execArgv/ },
  ),
  def(
    'npm-test-no-prod-marks',
    '测试命令是裸 node --test x.mjs 形态，且未设 DSH_COORDINATE_DIR / DSH_TEST_GUARD 隔离环境变量',
    '扫 .md/.js/.mjs/.json 新增行里的裸 node --test（含 --test-isolation=none）形态，全文没有隔离环境变量行时提示；只查 npm test 字符串的写法漏裸跑',
    '用 npm test（test/helpers/coordinate-home.mjs 已设隔离 env），裸跑会抹生产 marks',
    { files: /\.(?:md|js|mjs|json)$/, line: /\bnode\s+--test(?:-isolation=none)?\s+(?:--test\s+)?[^\s`'"']*\.mjs/, unlessAny: /DSH_COORDINATE_DIR|DSH_TEST_GUARD/ },
  ),
  def(
    'main-merge-only',
    '正在审主干时，本次区间的提交 subject 不是合并闸产生的 merge commit',
    '仓库级判定：先 `git rev-parse --abbrev-ref HEAD`，只有 main/master 才读 git log --format=%s base..head，subject 不匹配 ^(Merge branch|Merge pull request|merge issue-|merge #N|Merge remote-tracking) 即提示；副本分支、空 diff、base 为空、git 跑不动都不提示',
    '主干只接合并闸产生的 merge commit；任何改动先备单走副本',
    { subjects: true },
  ),
];

/** 自检：17 条唯一且全 WARN，逐条用最小假 ctx 命中自己的样本，空 diff 不误报。 */
export function demo() {
  const assert = (ok, msg) => { if (!ok) throw new Error(`constraint-defs-rules demo: ${msg}`); };
  assert(RULES_DEFS.length === 17, `条数应为 17，实为 ${RULES_DEFS.length}`);
  assert(new Set(RULES_DEFS.map((d) => d.id)).size === 17, 'id 有重复');
  assert(RULES_DEFS.every((d) => d.level === 'WARN'), 'level 不是全 WARN');
  assert(RULES_DEFS.every((d) => typeof d.run === 'function'), '有 def 缺 run');

  const samples = {
    'report-on-disk': ['docs-note.md', '验证：跑过 npm test'],
    'lesson-declare-home': ['docs/lesson.md', '- [经验] 测试要跑两遍'],
    'fix-root-mechanism': ['lib/a.js', '  if (!args.x) return;'],
    'flatten-evidence-args': ['lib/evidence.js', 'function logEvidence(args, extra) {'],
    'diff-shared-fields': ['lib/shared.js', 'export function loadIssue(id) {'],
    'sweep-dead-selfrefs': ['README.md', 'node scripts/old-tool.mjs 跑自测'],
    'state-root-parity': ['test/state.test.mjs', 'const fixture = { cwd: dir, root: dir };'],
    'lesson-gate-exists': ['docs/report.md', '教训已修，见本报告'],
    'plugin-name-threeway': ['patch.yml', 'insert name: concerto-next'],
    'plan-deviation-declared': ['docs/report.md', '未按第 3 步，改了做法'],
    'report-line-ref-live': ['docs/report.md', '坐标按 diff 偏移推算'],
    'stamp-receiver-side': ['lib/letter.js', 'const body = `来自 ${from} 的信`;'],
    'docs-exit-run-verified': ['docs/promise.md', '出口：走 `code_op op=unmark`'],
    'review-coverage-denominator': ['docs/review.md', 'TEST-COVERAGE: executed=0/24'],
    'test-process-dual-signal': ['lib/test-probe.js', 'const isTest = !!process.env.NODE_TEST_CONTEXT;'],
    'npm-test-no-prod-marks': ['docs/cmds.md', 'node --test-isolation=none --test test/x.mjs'],
  };
  const ctxOf = (id, extra = {}) => {
    const [path, text] = samples[id] ?? ['docs/case.md', ''];
    const addedAt = [{ path, line: 1, text }];
    if (id === 'fix-root-mechanism') addedAt.push({ path: 'lib/b.js', line: 1, text: '  if (!args.y) return;' });
    const files = [{ status: 'A', path }];
    if (id === 'fix-root-mechanism') files.push({ status: 'A', path: 'lib/b.js' });
    if (id === 'diff-shared-fields') extra.removed = ['export function loadIssue(id, opts) {'];
    if (id === 'sweep-dead-selfrefs') files.push({ status: 'D', path: 'scripts/old-tool.mjs' });
    return {
      dir: process.cwd(), base: 'HEAD', head: 'WORKTREE', warnings: [], scope: [], declared: [],
      diff: { files, addedAt, added: addedAt.map((a) => a.text), removed: extra.removed ?? [], removedAt: [], error: null },
    };
  };
  for (const d of RULES_DEFS) {
    if (d.id === 'main-merge-only') { d.run(ctxOf(d.id)); continue; } // 要真 git 仓，由 test 夹具覆盖；这里只验不抛
    const hits = d.run(ctxOf(d.id));
    assert(hits.length > 0, `${d.id} 的样本没命中`);
    assert(hits.every((h) => !('level' in h) || h.level === 'WARN'), `${d.id} 产出了非 WARN hit`);
    const empty = ctxOf(d.id);
    empty.diff = { files: [], addedAt: [], added: [], removed: [], removedAt: [], error: null };
    assert(d.run(empty).length === 0, `${d.id} 在空 diff 上误报`);
  }
  console.log('constraint-defs-rules demo: PASS（17 条唯一/WARN、逐条样本命中、空 diff 不误报）');
  return true;
}

if (process.argv[1]?.endsWith('constraint-defs-rules.js')) demo();
