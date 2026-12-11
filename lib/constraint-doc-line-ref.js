/**
 * constraint-doc-line-ref —— 「行号类文档按哪棵树取的」判定零件（#235；#237 放宽 banner；#242 查目标）。
 *
 * 文档里的 `path:line` 只能按「落地后那棵树」取；规则层写了两条，但全靠人记：
 * #229 按 aa3f28b 取全部正确，等 #233 合进 main、lib/session-roles.js 整段 +3，
 * 同一批数字一落地就错。人记不住，就由合并闸在 diff 上问两句：
 *   ① 这份文档声明了哪棵树（checkDocLineRefBasis，且 banner 的 sha 得是祖先，#237）；
 *   ② 声明的那棵树里，被引用的文件与行号是否真的存在（checkDocLineRefTargets，#242）。
 * 第二句才是最后一里：banner 诚实、数字抄错（#239 把 `:164-172` 写到一个 171 行的文件上）时，
 * 只问 ① 是查不出来的。
 *
 * banner 只认**文首区域**（#250 审校后收紧；#237 曾放宽到全文任意位置）：
 *   (a) **声明行**：整行是引用块（`> …`），或该行出现「行号」二字；
 *   (b) **裸句** `按 <sha> 取`；
 * 两路都只在文首区域里找 —— 前 12 行，或 H1 之后 6 行（文档带前置元信息时以 H1 为锚）。
 * 正文中段的一句「行号按 main <sha> 取」是叙述，不是整篇的取值声明：旧实现认全文任意位置，
 * 于是表格里一句旧值就把整篇的基准罩成了另一棵树（#250 的 handoff-triage 实测）。
 * 「按」与 sha 之间允许有限的限定词（`main` / `本单提交` / `本单改动后的树` / 也可什么都没有）：
 * 副本改了被引用的文件时，按 main 取的行号在 main 上根本不成立，诚实 banner 写的是自己那条
 * 分支的提交；只认「main」一种措辞等于逼人写假 banner 或白跑一轮（#239/#241 实测被误判）。
 * 放宽的只是措辞，sha 仍要过祖先检查（判据层问 git）：不是祖先照样 FAIL。
 *
 * 判定分两段：本文件只做结构与「声明了哪棵树 / 目标在那棵树里长什么样」；
 * 「banner sha 是不是 head（或基线分支）的祖先」要问 git，由判据层用 merge-base --is-ancestor 判；
 * 目标文件的读取也由判据层注入（read 回调）—— 纯函数不碰 git，用例才能不起子进程。
 */

// 文档里会写出 `path:line` 的文件后缀。带后缀才判，是为了不把 `12:30`、
// `https://x.com:8080` 这类东西当成行号引用（`com` 不在表里）。
const EXT = 'js|mjs|cjs|ts|tsx|jsx|json|md|ya?ml|sh|ps1|py|sql|html|css';
// 路径体：允许正斜杠与反斜杠（文档里有人写 `lib\foo.js:3`），首字符限定为字母数字下划线，
// 免得把 `../x` 这类前缀整个吃进来（相对路径在判据层按仓库根解析）。
const PATH_BODY = '[A-Za-z0-9_][\\w./\\\\-]*';
// 行号引用两种写法：`path:NNN`（可带区间 `-N` / `–N`）与 `path#LNNN`（GitHub 形态）。
// 两份正则共用同一份后缀表：换后缀就两边一起换，别新造一套。
// 用字符串拼接而不是模板插值构造：RegExp 是注入判据的 sink，模板插值会被它判红
// （`shell-template-injection` 已知上限：拼接判不了；这里插的全是本文件的常量）。
const LINE_REF = new RegExp(PATH_BODY + '\\.(?:' + EXT + ')(?::\\d+|#L\\d+)');
const ALL_REFS = new RegExp(
  '(' + PATH_BODY + '\\.(?:' + EXT + '))'
    + '(?:#L(\\d+)(?:-L?(\\d+))?|:(\\d+)(?:[-\u2013\u2014](\\d+))?)',
  'g',
);

// 基准 banner 的四种实际写法（#229 / #239 / #241 现场）：
//   > 行号按 **main `4aba7a9`** 取，…               （引用块 + 行号）
//   > `按 main 9dd8cdc 取`                          （纯引用块）
//   **行号基准**：按 main `4aba7a9` 取（…）          （正文里的行号基准句）
//   行号基准：按本单改动后的树 `7028abe` 取（base …）（副本改了被引用文件时的诚实写法）
// 两路：(a) 声明行（引用块 / 带「行号」的行）全文任意位置；(b) 裸句只认文首 12 行。
// 共同尾段：sha 后同一行内还要出现「取」（旧文案「按 main <sha> 取」照抄即可）。
// ponytail: 「按」与 sha 之间只放 0~16 个非换行字符。够覆盖上面四种写法与人话限定词；
// 不解析语法 —— 真要写更长的从句，落成引用块里一句短的即可（长从句本来就该另起一行）。
const SHA_CORE = '按[^\\n]{0,16}?[*_`]{0,3}([0-9a-f]{7,40})[*_`]{0,3}[^\\n]*取';
const BANNER_DECLARED = new RegExp('(?:^[ \\t]*>[^\\n]*?|行号[^\\n]{0,12}?)' + SHA_CORE, 'm');
// ponytail: 文首区域 = 前 12 行，或 H1 之后 6 行（取更靠后的边界）。够覆盖现行写法；
// 更长的前置说明就先把 banner 挪到 H1 下方。
const HEAD_LINES = 12;
const AFTER_H1_LINES = 6;
const H1 = /^#[ \t]/;
const BANNER_BARE = new RegExp(SHA_CORE);

// 发版碎片：changelog.d/*.md 是发版脚本的原料，不承载文档坐标，整类豁免（issue 第 3 步）。
const SKIP = /^changelog\.d\//;

// 存档文档：记录「当时」的事实（审校报告、立项计划），sha 落后是应该的。
// 有 sha banner，或写明「存档 / 当时那棵树 / 历史快照」，都算声明过基准，不比对 sha。
const ARCHIVED = /^docs\/review-[^/]*\.md$|^docs\/implementation-plan\.md$/;
const ARCHIVE_MARK = /存档|当时那棵树|历史快照/;

/** 存档文档判定（按仓库相对路径，正斜杠）。 */
export function isArchivedDoc(path) {
  return ARCHIVED.test(String(path).replace(/\\/g, '/'));
}

const normSha = (value) => String(value ?? '').trim().toLowerCase();

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

/** 文首区域：前 HEAD_LINES 行，或 H1 之后 AFTER_H1_LINES 行（文档带前置元信息时以 H1 为锚）。 */
function headerRegion(text) {
  const lines = text.split('\n');
  let end = HEAD_LINES;
  const h1 = lines.findIndex((line) => H1.test(line));
  if (h1 >= 0) end = Math.max(end, h1 + 1 + AFTER_H1_LINES);
  return lines.slice(0, end).join('\n');
}

/** 两路取最早一处，且都只在文首区域里找（正文中段的声明句是叙述，不算整篇基准）。 */
function findBanner(text) {
  const head = headerRegion(text);
  const declared = BANNER_DECLARED.exec(head);
  const bare = BANNER_BARE.exec(head);
  const candidates = [
    declared && { index: declared.index, sha: declared[1], via: '文首声明行' },
    bare && { index: bare.index, sha: bare[1], via: '文首裸句' },
  ].filter(Boolean);
  if (!candidates.length) return null;
  return candidates.sort((a, b) => a.index - b.index)[0];
}

/**
 * 文本行数（行号引用按 1 起算）。末尾换行不算多一行，CRLF 与 LF 同口径 ——
 * 否则「文件 171 行、最后一行是 `:171`」会被算成 172 行，越界闸反过来假绿。
 */
function countLines(text) {
  const t = String(text ?? '').replace(/\r\n/g, '\n');
  if (!t) return 0;
  return t.replace(/\n$/, '').split('\n').length;
}

/**
 * @param {{files?: Array<{path:string, text:string}>,
 *          isArchived?: (path:string)=>boolean}} args
 *   files     —— 本次改动的 md（path 用仓库相对路径，text 是全文）
 *   isArchived—— 存档判定，默认 isArchivedDoc
 * @returns {{verdicts: Array<{path:string, ok:boolean, reason:string, line?:number,
 *            bannerSha?:string, bannerLine?:number, archive?:boolean}>}}
 *   bannerSha 非空且 archive 不为 true 时，调用方还要问 git 一句「它是不是 head 的祖先」。
 */
export function checkDocLineRefBasis({ files, isArchived = isArchivedDoc } = {}) {
  const verdicts = [];
  for (const file of files ?? []) {
    const path = String(file?.path ?? '').replace(/\\/g, '/');
    const text = String(file?.text ?? '');
    if (SKIP.test(path)) {
      verdicts.push({ path, ok: true, reason: 'changelog.d 发版碎片：不承载文档坐标，整类豁免' });
      continue;
    }
    const ref = LINE_REF.exec(text);
    if (!ref) {
      verdicts.push({ path, ok: true, reason: '无 path:line 引用，不判' });
      continue;
    }
    const line = lineOf(text, ref.index);
    const archived = isArchived(path);
    if (archived && ARCHIVE_MARK.test(text)) {
      verdicts.push({
        path, ok: true, line, archive: true,
        reason: '存档文档：写明是当时那棵树取的值，不比对 sha',
      });
      continue;
    }
    const banner = findBanner(text);
    if (!banner) {
      verdicts.push({
        path, ok: false, line,
        reason: `含 path:line 引用（首处第 ${line} 行）却没有基准 banner；`
          + `应在文首（前 ${HEAD_LINES} 行或 H1 之后 ${AFTER_H1_LINES} 行）的引用块行写「行号按 main <sha> 取」，`
          + `或写「行号按本单提交 <sha> 取」`,
      });
      continue;
    }
    const bannerSha = normSha(banner.sha);
    const bannerLine = lineOf(text, banner.index);
    if (archived) {
      verdicts.push({
        path, ok: true, line, bannerSha, bannerLine, archive: true,
        reason: `存档文档：只要求存在 banner（${bannerSha}），不比对 sha`,
      });
      continue;
    }
    verdicts.push({
      path, ok: true, line, bannerSha, bannerLine,
      reason: `banner ${bannerSha}（第 ${bannerLine} 行，${banner.via}）`,
    });
  }
  return { verdicts };
}

/** 抽出文档里所有行号引用（`path:NNN` / `path#LNNN`，可带区间）。 */
function lineRefs(text) {
  const out = [];
  ALL_REFS.lastIndex = 0;
  for (let m = ALL_REFS.exec(text); m; m = ALL_REFS.exec(text)) {
    // 前面紧挨 `/` 的是 URL 或绝对路径（`https://github.com/o/r/blob/main/lib/a.js#L12`、
    // `C:/repo/lib/a.js:3`），不是本仓相对路径 —— 判它只会假红。
    if (m.index > 0 && text[m.index - 1] === '/') continue;
    const from = Number(m[2] ?? m[4]);
    const toRaw = m[3] ?? m[5];
    out.push({
      ref: m[0],
      target: m[1].replace(/\\/g, '/'),
      from,
      to: toRaw == null ? null : Number(toRaw),
      line: lineOf(text, m.index),
    });
  }
  return out;
}

/**
 * 第二句：引用指向的文件与行号，在 banner 声明的那棵树里真的存在吗（#242）。
 *
 * @param {{files?: Array<{path:string, text:string}>,
 *          read?: (tree:string|null, target:string)=>object,
 *          isArchived?: (path:string)=>boolean}} args
 *   read —— 由判据层注入：`(tree, target)` 返回
 *     `{text}`               读到了（tree 为 null 表示「按本次 diff 的 head 侧」）
 *     `{missing:true}`       树在、这个路径不在 → doc-line-ref-unresolvable
 *     `{treeMissing,reason}` 声明的树本身不是本仓提交（存档文档据此跳过）
 *     `{unknown:reason}`     git 跑不动 → 判不了，调用方置 ctx.unknown
 * @returns {{verdicts: Array<object>}} 每条 doc 至少一条；`ok:false` 的带 `code`
 *   （`doc-line-ref-unresolvable` / `doc-line-ref-out-of-range`）。
 */
export function checkDocLineRefTargets({ files, read, isArchived = isArchivedDoc } = {}) {
  const verdicts = [];
  for (const file of files ?? []) {
    const path = String(file?.path ?? '').replace(/\\/g, '/');
    const text = String(file?.text ?? '');
    if (SKIP.test(path)) {
      verdicts.push({ path, ok: true, reason: 'changelog.d 发版碎片：不承载文档坐标，整类豁免' });
      continue;
    }
    const refs = lineRefs(text);
    if (!refs.length) {
      verdicts.push({ path, ok: true, reason: '无 path:line 引用，不判' });
      continue;
    }
    const archived = isArchived(path);
    const banner = findBanner(text);
    if (archived && !banner) {
      // 存档文档没有 banner：不知道当时按哪棵树取，按 head 侧判只会冤枉历史快照。
      verdicts.push({ path, ok: true, archive: true, reason: '存档文档未声明树：不判（不知道当时按哪棵树取）' });
      continue;
    }
    const tree = banner ? normSha(banner.sha) : null;
    const where = tree ? `banner 声明的树 \`${tree}\`` : '本次 diff 的 head 侧';
    let ok = true;
    let unknown = false;
    let done = false;
    for (const r of refs) {
      const got = typeof read === 'function' ? read(tree, r.target) : { unknown: '判据层没有注入读取器' };
      if (got?.treeMissing) {
        if (archived) {
          verdicts.push({ path, ok: true, archive: true, line: r.line, reason: `存档文档声明的树 ${tree} 不在本仓：不判（${got.reason}）` });
          done = true;
          break;
        }
        // 声明的树不是本仓提交：这是具体缺陷（basis 那条也会 FAIL），不是「git 跑不动」——
        // 别把它折进 UNKNOWN，否则一条假 banner 会同时产出 FAIL 与「判不了」两套结论。
        ok = false;
        verdicts.push({
          path, ok: false, code: 'doc-line-ref-unresolvable', line: r.line, tree, ref: r.ref, target: r.target,
          reason: `doc-line-ref-unresolvable：\`${r.ref}\`（文档第 ${r.line} 行）无树可读 —— ${got.reason}`,
        });
        continue;
      }
      if (got?.unknown) {
        ok = false;
        unknown = true;
        verdicts.push({
          path, ok: false, unknown: true, line: r.line, tree, ref: r.ref, target: r.target,
          reason: `doc-line-ref-unresolvable：\`${r.ref}\`（文档第 ${r.line} 行）判不了 —— ${got.unknown}`,
        });
        continue;
      }
      if (!got || got.missing) {
        ok = false;
        verdicts.push({
          path, ok: false, code: 'doc-line-ref-unresolvable', line: r.line, tree, ref: r.ref, target: r.target,
          reason: `doc-line-ref-unresolvable：\`${r.ref}\`（文档第 ${r.line} 行）指向的 ${r.target} 在${where}里读不到`,
        });
        continue;
      }
      const lines = countLines(got.text);
      const bad = r.from < 1 || r.from > lines || (r.to != null && (r.to > lines || r.from > r.to));
      if (bad) {
        ok = false;
        verdicts.push({
          path, ok: false, code: 'doc-line-ref-out-of-range', line: r.line, tree, ref: r.ref, target: r.target, lines,
          reason: `doc-line-ref-out-of-range：\`${r.ref}\`（文档第 ${r.line} 行）越界 —— ${r.target} 在${where}里只有 ${lines} 行`,
        });
      }
    }
    if (done || !ok || unknown) continue;
    verdicts.push({ path, ok: true, reason: `${refs.length} 处引用都能在${where}里解析` });
  }
  return { verdicts };
}
