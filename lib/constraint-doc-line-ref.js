/**
 * constraint-doc-line-ref —— 「行号类文档按哪棵树取的」判定零件（#235，#237 放宽）。
 *
 * 文档里的 `path:line` 只能按「落地后那棵树」取；规则层写了两条，但全靠人记：
 * #229 按 aa3f28b 取全部正确，等 #233 合进 main、lib/session-roles.js 整段 +3，
 * 同一批数字一落地就错。人记不住，就由合并闸在 diff 上问一句：
 * 这份文档有没有声明基准 banner，且 banner 里的 sha 是不是 head 的祖先。
 *
 * banner 认两路（#237 审校后统一口径）：
 *   (a) **声明行**：整行是引用块（`> …`），或该行出现「行号」二字 —— 全文任意位置；
 *   (b) **裸句** `按 [main] <sha> 取` —— 只认文首 12 行；正文中段（如 handoff-triage 的 :88）
 *       必须写成引用块或带「行号」，否则就是正文叙述、不算声明。
 * 两路的 sha 两侧都容忍反引号/加粗/下划线（仓里惯例是 `` `4aba7a9` ``、`**main `x`（merge #234）**`）。
 *
 * 判定分两段：本文件只做结构与「声明了哪棵树」；「banner sha 是不是 head（或基线分支）
 * 的祖先」要问 git，由判据层（lib/constraint-defs-docs.js）用 merge-base --is-ancestor 判。
 * 纯函数，不碰 git。
 */

// 文档里会写出 `path:line` 的文件后缀。带后缀才判，是为了不把 `12:30`、
// `https://x.com:8080` 这类东西当成行号引用（`com` 不在表里）。
const LINE_REF = /[A-Za-z0-9_][\w./-]*\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|ya?ml|sh|ps1|py|sql|html|css):\d+/;

// 基准 banner 的三种实际写法（#229 现场）：
//   > 行号按 **main `4aba7a9`** 取，…               （引用块 + 行号）
//   > `按 main 9dd8cdc 取`                          （纯引用块）
//   **行号基准**：按 main `4aba7a9` 取（…）          （正文里的行号基准句）
// 两路：(a) 声明行（引用块 / 带「行号」的行）全文任意位置；(b) 裸句只认文首 12 行。
// 共同尾段：sha 后同一行内还要出现「取」（旧文案「按 main <sha> 取」照抄即可）。
const SHA_CORE = '按\\s*[*_`]{0,3}(?:main\\s*)?[*_`]{0,3}([0-9a-f]{7,40})[*_`]{0,3}[^\\n]*取';
const BANNER_DECLARED = new RegExp('(?:^[ \\t]*>[^\\n]*?|行号[^\\n]{0,12}?)' + SHA_CORE, 'm');
// ponytail: 裸句只认文首 12 行 —— 够覆盖现行打回文案教的写法；要更宽就把它也写成引用块。
const HEAD_LINES = 12;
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

/** 两路取最早一处：声明行（全文）与裸句（仅文首 HEAD_LINES 行）。 */
function findBanner(text) {
  const declared = BANNER_DECLARED.exec(text);
  const head = text.split('\n').slice(0, HEAD_LINES).join('\n');
  const bare = BANNER_BARE.exec(head);
  const candidates = [
    declared && { index: declared.index, sha: declared[1], via: '声明行' },
    bare && { index: bare.index, sha: bare[1], via: `文首 ${HEAD_LINES} 行裸句` },
  ].filter(Boolean);
  if (!candidates.length) return null;
  return candidates.sort((a, b) => a.index - b.index)[0];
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
          + `应在引用块行写「行号按 main <sha> 取」，或在文首 ${HEAD_LINES} 行写「按 main <sha> 取」`,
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
