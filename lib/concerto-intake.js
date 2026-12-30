// 规范化 issue 入口：本地收件（inbox/*.json）、GitHub issue、前台 Agent 手动提 ——
// 三个来源都先过这里，落成同一种 issue 形状再进台账，避免三处各写一套解析。
//
// 规范形状（就是 issues.json 里那一条）：
//   { id, title, body, repo, folders: string[], status }
//
// 规则（懒，但边界清楚）：
//   - id 必填；缺省用 idFallback（文件名 / gh 编号），去前导 #
//   - folders 统一 normalizeFolder（正斜杠、无 ./、无尾 /），去重，≤12
//   - folders 为空且给了 body → 只从显式 `folders:` 标记抽（foldersFromMarker）；正文里的路径不是证据
//   - status 缺省 'READY'
//   - 返回 { ok, missing[], issue }；missing 非空 = 还不能派单（调用方决定跳过/留原地）
import { normalizeFolder, normalizeProgress, normalizeDependsOn } from './concerto-store.js';
import { deriveWriteScope } from './concerto-dispatch-decide.js';
import { foldersFromMarker } from './concerto-github.js';
import { inScope, normalizeRepoPath } from './constraint-util.js';
import { normalizeLane, normalizeStage } from './concerto-plan.js';

export const MAX_FOLDERS = 12;

/** 计划段里只写了「照上面做 / 同上」这类占位话时，不算有施工单。 */
const PLAN_PLACEHOLDER = /^(照上面做|照上面的做|照上面所述做|同上|见上|略|无)[。.!！]?$/;

/**
 * 行级围栏掩码：代码围栏内（``` / ~~~，含开栏行本身）为 true。
 * 未闭合的围栏一直算围栏内（CommonMark 同）。用来把「示例里的 ## 怎么做」与真段标题分开。
 * @param {string[]} lines
 * @returns {boolean[]}
 */
function fencedLines(lines) {
  const inside = new Array(lines.length).fill(false);
  let fence = null;
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]);
    if (!fence) {
      // 反引号围栏的 info string 里不能再有反引号（CommonMark），否则不算开栏。
      if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
        fence = { ch: m[1][0], len: m[1].length };
        inside[i] = true;
      }
      continue;
    }
    inside[i] = true;
    // 闭合围栏：同字符、不短于开栏、后面只剩空白。
    if (m && m[1][0] === fence.ch && m[1].length >= fence.len && !m[2].trim()) fence = null;
  }
  return inside;
}

/**
 * 取 issue 正文里的 `## 怎么做` 段（#96 起是备单/派单的必填段：给接单 Agent 的施工单）。
 * 用标题行比较（trim 后等于「怎么做」，允许尾巴带一对括注如 `## 怎么做（四小块）`），
 * 不用 `indexOf('## 怎么做')` —— 后者会把正文里引用的字样一起吃进去，也会被全角空格绕过。
 * 代码围栏里的同名字样是示例，不是段标题（#100）；围栏里的 `## 验收` 也不截断计划段。
 * 内容到下一个一级/二级标题为止（允许段内有 `###` 子标题）。
 * @param {string} body
 * @returns {{ok: boolean, text: string, reason: string}}
 */
export function planSectionOf(body) {
  const lines = String(body ?? '').split(/\r?\n/);
  const fenced = fencedLines(lines);
  for (let i = 0; i < lines.length; i += 1) {
    if (fenced[i]) continue;
    const h = /^##(?!#)\s*(.+?)\s*$/.exec(lines[i]);
    // 剥掉尾部一对括注再比：`## 怎么做（四小块）` 算计划段；`## 怎么做参考` 仍是别的段。
    if (!h || h[1].trim().replace(/\s*[（(][^（）()]*[）)]$/, '') !== '怎么做') continue;
    const rest = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      if (!fenced[j] && /^#{1,2}(?!#)\s+/.test(lines[j])) break;
      rest.push(lines[j]);
    }
    const text = rest.join('\n').trim();
    if (!text) return { ok: false, text: '', reason: '`## 怎么做` 段是空的' };
    if (PLAN_PLACEHOLDER.test(text)) return { ok: false, text: '', reason: '`## 怎么做` 段只有一句「照上面做」之类的占位话' };
    return { ok: true, text, reason: '' };
  }
  return { ok: false, text: '', reason: '正文里没有 `## 怎么做` 段' };
}

// ---- 施工单里的路径 vs 写域（#270；误报收口 #273）----
// 只认反引号包裹的**显式**仓库路径：散文里的路径不抽（抽散文等于把「路径只认显式声明」废掉）。
// 命令/代码片段含空格或 `<>()=` 的一律不算；`path:12` / `path:12-14` 先剥行号再判。
const PLAN_PATH_ROOTS = ['lib/', 'test/', 'docs/', 'scripts/', 'web/', 'changelog.d/'];

function planPathOf(raw) {
  return String(raw ?? '').trim().replace(/:\d+(?:-\d+)?$/, '').replace(/^\.\//, '').replace(/\/+$/, '');
}

function isPlanPath(p) {
  if (!p || /[\s<>()=]/.test(p)) return false;
  // #273：`lib/*.js`、`*.md` 这类通配是「范围」不是「路径」—— 判不了越界就不判（判了只能误拒）。
  if (/[?*]/.test(p)) return false;
  if (PLAN_PATH_ROOTS.some((root) => p.startsWith(root) && p.length > root.length)) return true;
  return p.endsWith('.md') && !p.includes('/');  // 根级 *.md
}

// 否定 / 引用语境的句尾词（#273）：`不改 \`lib/x.js\``、`词表来自 \`lib/x.js\``、`如 \`lib/*.js\``。
// 只判「紧邻片段的句尾」—— 整段 NLP 会开始猜，猜错比误拒更难查。
const PLAN_SKIP_TAIL = /(?:不改|不碰|不动|不许改|禁止改|不要改|不做|不在|来自|见|参考|例如|比如|举例|沿用|取自|定义在|位于|查|如|先读|读|照|指向|反例|坏名)\s*[：:（(]?\s*$/;

/**
 * 反引号片段的前置上下文是不是「否定 / 引用」语境（#273）：同一句、紧邻 40 字内的句尾词。
 * @param {string} pre 片段之前的原文
 * @returns {boolean}
 */
export function planContextSkip(pre) {
  const sentence = String(pre ?? '').slice(-40).split(/[。！？!?；;\n]/).pop() ?? '';
  return PLAN_SKIP_TAIL.test(sentence);
}

/**
 * 取 `## 怎么做` 里点名的仓库路径（反引号包裹、去重、剥行号；#273 跳过否定/引用语境与通配）。
 * @param {string} text
 * @returns {string[]}
 */
export function planPathsOf(text) {
  const src = String(text ?? '');
  const out = [];
  for (const m of src.matchAll(/`([^`\n]+)`/g)) {
    if (planContextSkip(src.slice(0, m.index))) continue;
    const p = planPathOf(m[1]);
    if (isPlanPath(p) && !out.includes(p)) out.push(p);
  }
  return out;
}

// 显式放行口：`不在写域：`path`（理由）` —— 理由为空/无括号说明的不算放行。
const PLAN_WAIVER = /不在写域\s*[：:]\s*`([^`\n]+)`\s*[（(]\s*([^（）()]*?)\s*[）)]/g;

/**
 * 取施工单里声明的「不在写域」路径（只收带理由的）。
 * @param {string} text
 * @returns {string[]}
 */
export function planWaiversOf(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(PLAN_WAIVER)) {
    const p = planPathOf(m[1]);
    if (m[2].trim() && isPlanPath(p) && !out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * 逐路径判写域；waived 里的路径不计越界（回执另记警告）。
 * @param {string[]} paths
 * @param {string[]} writeScope
 * @param {string[]} [waived]
 * @returns {{ ok: boolean, outside: string[] }}
 */
export function planWithinScope(paths, writeScope, waived = []) {
  const scope = Array.isArray(writeScope) ? writeScope : [];
  const skip = new Set((Array.isArray(waived) ? waived : []).map(planPathOf));
  const outside = (Array.isArray(paths) ? paths : []).filter((p) => !skip.has(p) && !inScope(p, scope));
  return { ok: outside.length === 0, outside };
}

function asString(value) {
  return value == null ? '' : String(value);
}

/**
 * 把任意来源的一条 issue 原始记录规范成统一形状。
 * @param {object} raw 原始记录（来自收件 json / gh issue / 前台 Agent）
 * @param {{ idFallback?: string, maxFolders?: number }} [opts]
 * @returns {{ ok: boolean, missing: string[], issue: { id:string, title:string, body:string, repo:string, folders:string[], status:string } }}
 */
export function normalizeIssue(raw, opts = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const id = asString(src.id ?? opts.idFallback).trim().replace(/^#/, '');
  const title = asString(src.title).trim();
  const body = asString(src.body);
  const repo = asString(src.repo).trim();
  const status = asString(src.status).trim().toUpperCase() || 'READY';

  // folders：先归一化给定的，空了只从显式 `folders:` 标记抽（foldersFromMarker）；正文里的路径不是证据。
  let folders = (Array.isArray(src.folders) ? src.folders : [])
    .map((f) => normalizeFolder(asString(f)))
    .filter(Boolean);
  if (!folders.length && body) {
    folders = foldersFromMarker(body).map((f) => normalizeFolder(f)).filter(Boolean);
  }
  folders = [...new Set(folders)].slice(0, opts.maxFolders ?? MAX_FOLDERS);

  // write_scope：统一走 deriveWriteScope（#168 复审）：这里派生出来的值就是台账最终值，
  // send/bind 落的都是它 —— 派生规则（含 folders 含 lib 时并入根级同步文件）必须在这一处生效，
  // 否则下游再补派生分支全是死代码（normalizeIssue 已先把 write_scope 填满，「显式优先」永远先命中）。
  // 显式给了就不覆盖 —— 调用方比这里的推导更懂这单该碰哪几个文件。空 folders ⇒ 空数组（「无写域」，
  // 合并审计据此跳过越界判据并写 warning，不当作 FAIL）。
  const write_scope = deriveWriteScope(src, folders);

  // declaredDeletes：本次**有意删除**的文件路径。合并判据据此放行；漏写而删了写域外的文件会判 FAIL。
  // #398：与写域同一份路径归一（`normalizeRepoPath`）—— 两条腿口径不同，`a/../b` 就是下一个洞。
  const declaredDeletes = [...new Set(
    (Array.isArray(src.declaredDeletes) ? src.declaredDeletes : [])
      .map((s) => normalizeRepoPath(asString(s))).filter(Boolean),
  )];

  // caps：这单要求执行器具备的能力（`tools`/`sandbox`/`skills`/`memory`…）。
  // 非数组一律当没声明 —— 一个写错的字段不该让整单被拒；重复与空白去掉。
  const caps = [...new Set(
    (Array.isArray(src.caps) ? src.caps : []).map((s) => asString(s).trim()).filter(Boolean),
  )];

  // #431 依赖边：`dependsOn: ['#427']` = 这单要等 #427 合进主干才会被唤醒。
  // 归一化（去 `#`/去空/去重）与成环检测都各有唯一实现：归一在 store 的 `normalizeDependsOn`（写口），
  // 成环在 `applyIssuePatch` 锁内（任何写路径都过不去）。这里只把形状对齐，不重复判环。
  const dependsOn = normalizeDependsOn(src.dependsOn);

  // progress：进度流水，只保留最近 20 条；空 text 丢掉。
  const progress = normalizeProgress(src.progress);

  // #267 计划视图：lane（支线档位分组）与 stage（主线档位关联）。
  // 归一化规则住在 lib/concerto-plan.js —— 计划视图自己也要判它，两处各写一套就会分叉。
  const lane = normalizeLane(src.lane);
  const stage = normalizeStage(src.stage);  // 不合法 ⇒ ''，下面整条字段都不落（不是落个空串）

  const missing = [];
  if (!id) missing.push('id');  // folders 空不再算「缺字段」拒单：口语化 issue 抽不出路径是常态，
  // 缺 folders 不再特殊处理：folders 只作合并撞车检测与知识匹配依据，空数组合法。
  const unrouted = folders.length === 0;

  // tags：显式标签，只从调用方给的 src.tags 收（tags 不派生自 folders —— 路径碎片不是标签）。
  // 归一化：去空白、去重复、上限 5（与 set/linkRemote 的既有口径一致）。
  const tags = [...new Set(
    (Array.isArray(src.tags) ? src.tags : []).map((s) => asString(s).trim()).filter(Boolean),
  )].slice(0, 5);

  return {
    ok: missing.length === 0,
    missing,
    unrouted,
    issue: {
      id, title, body, repo, folders, write_scope, declaredDeletes, caps, tags, progress, lane, dependsOn,
      ...(stage ? { stage } : {}),
      status,
    },
  };
}

// ---- 自检 ----
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('concerto-intake.js')) {
  const assert = (cond, msg) => { if (!cond) throw new Error(`concerto-intake demo FAIL: ${msg}`); };

  // 全字段 + folders 归一化/去重/斜杠
  {
    const r = normalizeIssue({ id: '#12', title: ' 修登录 ', folders: ['./src/auth/', 'src\\auth', 'src/api'] });
    assert(r.ok, 'full record ok');
    assert(r.issue.id === '12', 'strip leading #');
    assert(r.issue.title === '修登录', 'trim title');
    assert(r.issue.status === 'READY', 'default status READY');
    assert(JSON.stringify(r.issue.folders) === JSON.stringify(['src/auth', 'src/api']), `folders normalized+deduped, got ${JSON.stringify(r.issue.folders)}`);
    assert(JSON.stringify(r.issue.write_scope) === JSON.stringify(['src/auth/**', 'src/api/**']), `write_scope derived from folders, got ${JSON.stringify(r.issue.write_scope)}`);
  }
  // 显式 write_scope 不被 folders 覆盖
  {
    const r = normalizeIssue({ id: '20', folders: ['src/x'], write_scope: ['src/x/only.js'] });
    assert(JSON.stringify(r.issue.write_scope) === JSON.stringify(['src/x/only.js']), 'explicit write_scope wins');
  }
  // #168：folders 含 lib 时写域并入根级同步文件 —— 必须在这里（生产入口）就生效
  {
    const r = normalizeIssue({ id: '27', folders: ['lib'] });
    for (const p of ['lib/**', 'README.md', 'ARCHITECTURE.md', 'skills/**']) {
      assert(r.issue.write_scope.includes(p), `lib scope missing ${p}, got ${JSON.stringify(r.issue.write_scope)}`);
    }
    assert(!r.issue.write_scope.includes('CHANGELOG.md'), 'CHANGELOG.md must stay out of derived scope');
  }
  // declaredDeletes 归一化（反斜杠 / ./ / 重复），缺省为空数组
  {
    const r = normalizeIssue({ id: '21', folders: ['src/x'], declaredDeletes: ['./src/a.js', 'src\\a.js', 'src/b.js'] });
    assert(JSON.stringify(r.issue.declaredDeletes) === JSON.stringify(['src/a.js', 'src/b.js']),
      `declaredDeletes normalized+deduped, got ${JSON.stringify(r.issue.declaredDeletes)}`);
    const none = normalizeIssue({ id: '22', folders: ['src/x'] });
    assert(Array.isArray(none.issue.declaredDeletes) && none.issue.declaredDeletes.length === 0, 'declaredDeletes defaults to []');
  }
  // caps：数组去重/去空白后保留；非数组当没声明
  {
    const r = normalizeIssue({ id: '23', folders: ['src/x'], caps: [' tools ', 'tools', 'sandbox'] });
    assert(JSON.stringify(r.issue.caps) === JSON.stringify(['tools', 'sandbox']),
      `caps normalized+deduped, got ${JSON.stringify(r.issue.caps)}`);
    const junk = normalizeIssue({ id: '24', folders: ['src/x'], caps: 'tools' });
    assert(Array.isArray(junk.issue.caps) && junk.issue.caps.length === 0, 'non-array caps ignored, got ' + JSON.stringify(junk.issue.caps));
  }
  // #431 dependsOn：去 `#`、去空、去重；非数组 ⇒ 空数组
  {
    const r = normalizeIssue({ id: '32', folders: ['src/x'], dependsOn: [' #427 ', '#427', '428', ''] });
    assert(JSON.stringify(r.issue.dependsOn) === JSON.stringify(['427', '428']),
      `dependsOn normalized+deduped, got ${JSON.stringify(r.issue.dependsOn)}`);
    const junk = normalizeIssue({ id: '33', folders: ['src/x'], dependsOn: '427' });
    assert(Array.isArray(junk.issue.dependsOn) && junk.issue.dependsOn.length === 0, 'non-array dependsOn ignored');
  }
  // progress：归一化 {at,text}、丢空 text、只留最近 20 条
  {
    const many = Array.from({ length: 21 }, (_, i) => ({ at: `t${i}`, text: `p${i}` }));
    const r = normalizeIssue({ id: '25', folders: ['src/x'], progress: [...many, { at: 't', text: '   ' }] });
    assert(r.issue.progress.length === 20 && r.issue.progress[0].text === 'p1' && r.issue.progress.at(-1).text === 'p20',
      `progress normalized+trimmed, got ${JSON.stringify(r.issue.progress)}`);
    const none = normalizeIssue({ id: '26', folders: ['src/x'] });
    assert(Array.isArray(none.issue.progress) && none.issue.progress.length === 0, 'progress defaults to []');
  }
  // id 缺省取 idFallback（文件名）
  {
    const r = normalizeIssue({ title: 't', folders: ['src/x'] }, { idFallback: 'gh-99.json' });
    assert(r.ok && r.issue.id === 'gh-99.json', 'id from fallback');
  }
  // folders 为空 + 正文里的路径不再算证据（只认显式 `folders:` 标记）
  {
    const r = normalizeIssue({ id: '3', body: '改 src/auth/token.ts 和 src/api/user.ts' });
    assert(r.ok, 'prose-only issue still ok');
    assert(r.issue.folders.length === 0, `prose paths are not folders, got ${JSON.stringify(r.issue.folders)}`);
    assert(r.unrouted === true, 'prose-only issue is unrouted');
    const marker = normalizeIssue({ id: '4', body: '<!-- folders: src/auth, src/api -->' });
    assert(JSON.stringify(marker.issue.folders) === JSON.stringify(['src/auth', 'src/api']), `explicit folders marker still works, got ${JSON.stringify(marker.issue.folders)}`);
  }
  // 缺 id 且无 fallback → missing id
  {
    const r = normalizeIssue({ title: 't', folders: ['src/x'] });
    assert(!r.ok && r.missing.includes('id'), 'missing id flagged');
  }
  // 缺 folders 且正文没有显式标记 → 不再拒单，标 unrouted 兜底
  {
    const r = normalizeIssue({ id: '7', body: '就一句话没有路径' });
    assert(r.ok, 'no folders no longer rejects');
    assert(r.unrouted === true && r.issue.folders.length === 0, 'unrouted flagged');
    assert(!r.missing.includes('folders'), 'folders not in missing');
  }
  // 非对象输入不抛（无 body → unrouted，但 id 由 fallback 补上所以 ok）
  {
    const r = normalizeIssue(null, { idFallback: 'x' });
    assert(r.ok && r.issue.id === 'x' && r.unrouted === true, 'null raw tolerated → unrouted');
  }
  // 计划段：缺/空/占位话都拒；全角空格与 ### 子标题不影响判定
  {
    const missing = planSectionOf('## 问题\n就一句话');
    assert(!missing.ok, 'missing plan section rejected');
    assert(!planSectionOf('## 怎么做\n\n## 验收\nx').ok, 'empty plan section rejected');
    assert(!planSectionOf('## 怎么做\n照上面做。').ok, 'placeholder plan rejected');
    const ok = planSectionOf('## 要求\nx\n\n## 怎么做\n1. 先读 lib/a.js。\n\n### 顺序\n2. 再改 lib/a.js。\n\n## 验收\ny');
    assert(ok.ok, `good plan accepted, got ${JSON.stringify(ok)}`);
    assert(ok.text.includes('### 顺序'), `subsection stays in plan, got ${ok.text}`);
    assert(!ok.text.includes('## 验收'), 'plan stops at next h2');
    const wide = planSectionOf('##　怎么做\n先读文件再动手，只改一处。');
    assert(wide.ok, 'full-width space after ## tolerated');
    // 围栏里的同名字样是示例，不算段标题（#100）；围栏里的 h2 也不截断计划段。
    assert(!planSectionOf('## 问题\n示例：\n```md\n## 怎么做\n1. 先读文件。\n```\n\n## 验收\nx').ok, 'fenced example is not a plan section');
    const fencedH2 = planSectionOf('## 怎么做\n1. 第一步。\n\n```md\n## 验收\n示例\n```\n\n## 验收\nx');
    assert(fencedH2.ok && fencedH2.text.includes('## 验收') && fencedH2.text.includes('示例'), `fenced h2 stays in plan, got ${JSON.stringify(fencedH2)}`);
    const tilde = planSectionOf('## 怎么做\n1. 第一步。\n\n~~~md\n## 验收\n示例\n~~~\n\n## 验收\n真验收');
    assert(tilde.ok && tilde.text.includes('示例') && !tilde.text.includes('真验收'), `tilde fence tolerated, got ${JSON.stringify(tilde)}`);
    // 标题带括注（#223）：`## 怎么做（四小块）` 算计划段；括注以外不放宽。
    const paren = planSectionOf('## 怎么做（四小块，各自带反证）\n1. 先读文件。\n\n## 验收\nx');
    assert(paren.ok && paren.text.includes('先读文件'), `paren-titled plan accepted, got ${JSON.stringify(paren)}`);
    assert(!planSectionOf('## 怎么做参考\n先读文件再动手，只改一处。').ok, 'suffix after 怎么做 is still not a plan');
    assert(!planSectionOf('## 怎么做（参考）\n照上面做。').ok, 'paren-titled plan with placeholder still rejected');
  }
  // #270 施工单路径 vs 写域：只抽反引号路径，命令/散文不抽；`path:12` 剥行号；豁免要带理由。
  {
    assert(JSON.stringify(planPathsOf('改 `lib/a.js:12` 与 `docs/x.md`，还有 `test/a.test.mjs`')) === '["lib/a.js","docs/x.md","test/a.test.mjs"]',
      `plan paths, got ${JSON.stringify(planPathsOf('改 `lib/a.js:12` 与 `docs/x.md`，还有 `test/a.test.mjs`'))}`);
    assert(planPathsOf('散文里的 lib/a.js 不算，`npm test` 与 `path:line` 也不算').length === 0, 'prose / commands are not plan paths');
    const out = planWithinScope(['lib/a.js', 'docs/x.md'], ['docs/**']);
    assert(!out.ok && JSON.stringify(out.outside) === '["lib/a.js"]', `out-of-scope, got ${JSON.stringify(out)}`);
    assert(planWithinScope(['lib/a.js'], ['docs/**'], planWaiversOf('不在写域：`lib/a.js`（历史遗留）')).ok, 'waiver with reason passes');
    assert(planWithinScope(['lib/a.js'], ['docs/**'], planWaiversOf('不在写域：`lib/a.js`（）')).outside.length === 1, 'empty reason is not a waiver');
  }
  // #273 误报收口：否定/引用语境与通配不算点名；只跳过那一处，同句后面的真目标照抽。
  {
    assert(planPathsOf('- 不改 `lib/web-server.js` 的可见性。').length === 0, '否定语境不算点名');
    assert(planPathsOf('- `status` 词表来自 `lib/concerto-store.js`。').length === 0, '引用语境不算点名');
    assert(planPathsOf('新增文件会被自检当 `lib/**` 扫。').length === 0, '通配不算路径');
    assert(JSON.stringify(planPathsOf('- 不动 `lib/a.js`，只改 `lib/b.js`。')) === '["lib/b.js"]', '同句只跳过否定那条');
    assert(planContextSkip('把 `x` 改坏，见 '), 'planContextSkip 可独立单测');
  }
  // #267 计划视图的 lane/stage：归一化住 concerto-plan.js，这里只验「不合法值不落地」。
  {
    assert(normalizeIssue({ id: '28', folders: ['src/x'], lane: 123 }).issue.lane === 'main', 'lane 非字符串 ⇒ main');
    assert(normalizeIssue({ id: '29', folders: ['src/x'], lane: ' ui ' }).issue.lane === 'ui', 'lane trim 后保留');
    assert(!('stage' in normalizeIssue({ id: '30', folders: ['src/x'], stage: 'S7ab' }).issue), 'stage 不合法 ⇒ 整条丢掉');
    assert(normalizeIssue({ id: '31', folders: ['src/x'], stage: ' S7a ' }).issue.stage === 'S7a', 'stage 归一化后保留');
  }
  console.log('concerto-intake: demo OK');
}
