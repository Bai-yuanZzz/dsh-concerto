/**
 * constraint-doc-line-ref —— 「行号类文档按哪棵树取的」判定零件（#235，#237 放宽）。
 *
 * 文档里的 `path:line` 只能按「落地后那棵树」取；规则层写了两条，但全靠人记：
 * #229 按 aa3f28b 取全部正确，等 #233 合进 main、lib/session-roles.js 整段 +3，
 * 同一批数字一落地就错。人记不住，就由合并闸在 diff 上问一句：
 * 这份文档有没有声明基准 banner，且 banner 里的 sha 是不是 head 的祖先。
 *
 * #237 三个实测教训都落在这里：
 *   - 仓里的 banner 习惯把 sha 包在反引号里（`4aba7a9`），也常带 `**加粗**`；
 *   - banner 不一定在文首（docs/handoff-triage.md 的声明在 :88，首个引用在 :30）；
 *   - banner 不一定是裸句 `按 main x 取`，也可能是「行号按 …」「行号基准：按 …」。
 * 所以 banner 只在**声明行**上认：引用块行（`> …`），或带「行号」前缀的同一行。
 * 正文里叙述性的「按 main xxxx 取」（没有 `>` 也没有「行号」）不算声明。
 *
 * 判定分两段：本文件只做结构与「声明了哪棵树」；「banner sha 是不是 head 的祖先」
 * 要问 git，由判据层（lib/constraint-defs-docs.js）用 merge-base --is-ancestor 判。
 * 纯函数，不碰 git。
 */

// 文档里会写出 `path:line` 的文件后缀。带后缀才判，是为了不把 `12:30`、
// `https://x.com:8080` 这类东西当成行号引用（`com` 不在表里）。
const LINE_REF = /[A-Za-z0-9_][\w./-]*\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|ya?ml|sh|ps1|py|sql|html|css):\d+/;

// 基准 banner：声明「这些 path:line 是按哪棵树取的」。实际写法三种：
//   > 行号按 **main `4aba7a9`** 取，…               （引用块 + 行号）
//   > `按 main 9dd8cdc 取`                          （纯引用块）
//   **行号基准**：按 main `4aba7a9` 取（…）          （正文里的行号基准句）
// 取全文第一处命中：banner 可以在文件任意位置，不要求在首个引用之前（#229 handoff-triage.md）。
const BANNER = /(?:^[ \t]*>[^\n]*?|行号[^\n]{0,12}?)[*_`]{0,3}按\s*[*_`]{0,3}(?:main\s*)?[*_`]{0,3}([0-9a-f]{7,40})[*_`]{0,3}[^\n]*取/m;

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
    const banner = BANNER.exec(text);
    if (!banner) {
      verdicts.push({
        path, ok: false, line,
        reason: `含 path:line 引用（首处第 ${line} 行）却没有基准 banner；`
          + '应在引用块行写「行号按 main <sha> 取」，或在「行号基准」后写「按 main <sha> 取」',
      });
      continue;
    }
    const bannerSha = normSha(banner[1]);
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
      reason: `banner ${bannerSha}（第 ${bannerLine} 行）`,
    });
  }
  return { verdicts };
}
