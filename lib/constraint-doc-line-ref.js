/**
 * constraint-doc-line-ref —— 「行号类文档按哪棵树取的」判定零件（#235）。
 *
 * 文档里的 `path:line` 只能按「落地后那棵树」取。规则层写了两条，但全靠人记：
 * #229 按 aa3f28b 取全部正确，等 #233 合进 main、lib/session-roles.js 整段 +3，
 * 同一批数字一落地就错。人记不住，就由合并闸在 diff 上问一句：
 * 这份文档有没有「按 main <sha> 取」的基准 banner，且 sha 是不是本条基线的 merge-base。
 *
 * 纯函数，不碰 git —— 树与 sha 由判据层（lib/constraint-defs-docs.js）提供。
 */

// 文档里会写出 `path:line` 的文件后缀。带后缀才判，是为了不把 `12:30`、
// `https://x.com:8080` 这类东西当成行号引用（`com` 不在表里）。
const LINE_REF = /[A-Za-z0-9_][\w./-]*\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|ya?ml|sh|ps1|py|sql|html|css):\d+/;

// 基准 banner：`按 main 9dd8cdc 取` / `按 9dd8cdc 取`。取第一处 —— banner 按约定写在文首，
// 后面正文里出现的「按 main xxxx 取」是举例/引文，不该再改变这份文档的基准。
const BANNER = /按\s*(?:main\s*)?([0-9a-f]{7,40})\s*取/;

// 存档文档：记录「当时」的事实（审校报告、立项计划），sha 落后是应该的，
// 只要求 banner 存在，不比对 merge-base。
const ARCHIVED = /^docs\/review-[^/]*\.md$|^docs\/implementation-plan\.md$/;

/** 存档文档判定（按仓库相对路径，正斜杠）。 */
export function isArchivedDoc(path) {
  return ARCHIVED.test(String(path).replace(/\\/g, '/'));
}

const normSha = (value) => String(value ?? '').trim().toLowerCase();

/** 短 sha 与长 sha 的同一性：短的是长的前缀（banner 里常只写 7 位）。 */
function sameSha(a, b) {
  const x = normSha(a);
  const y = normSha(b);
  if (!x || !y) return false;
  if (x === y) return true;
  return x.length < y.length ? y.startsWith(x) : x.startsWith(y);
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

/**
 * @param {{files?: Array<{path:string, text:string}>, baseSha?: string,
 *          isArchived?: (path:string)=>boolean}} args
 *   files     —— 本次改动的 md（path 用仓库相对路径，text 是全文）
 *   baseSha   —— 期望基准 sha（基线与 head 的 merge-base）
 *   isArchived—— 存档判定，默认 isArchivedDoc
 * @returns {{verdicts: Array<{path:string, ok:boolean, reason:string, line?:number,
 *            bannerSha?:string, baseSha:string}>}}
 */
export function checkDocLineRefBasis({ files, baseSha, isArchived = isArchivedDoc } = {}) {
  const base = normSha(baseSha);
  const verdicts = [];
  for (const file of files ?? []) {
    const path = String(file?.path ?? '').replace(/\\/g, '/');
    const text = String(file?.text ?? '');
    const ref = LINE_REF.exec(text);
    if (!ref) {
      verdicts.push({ path, ok: true, reason: '无 path:line 引用，不判', baseSha: base });
      continue;
    }
    const line = lineOf(text, ref.index);
    const banner = BANNER.exec(text);
    if (!banner) {
      verdicts.push({
        path, ok: false, line, baseSha: base,
        reason: `含 path:line 引用（首处第 ${line} 行）却没有基准 banner；文首应写「按 main ${base || '<merge-base>'} 取」`,
      });
      continue;
    }
    const bannerSha = normSha(banner[1]);
    if (isArchived(path)) {
      verdicts.push({
        path, ok: true, line, bannerSha, baseSha: base,
        reason: `存档文档：只要求存在 banner（${bannerSha}），不比对 sha`,
      });
      continue;
    }
    if (!base) {
      // 判不了 ≠ 通过：调用方拿不到 merge-base 时不能假装 banner 是对的。
      verdicts.push({
        path, ok: false, line, bannerSha, baseSha: '',
        reason: `拿不到 merge-base sha，判不了 banner ${bannerSha} 是否过期`,
      });
      continue;
    }
    if (!sameSha(bannerSha, base)) {
      verdicts.push({
        path, ok: false, line, bannerSha, baseSha: base,
        reason: `banner 写的是 ${bannerSha}，本条基线的 merge-base 是 ${base}`
          + ' —— banner 老了或取错了树（两者都说明行号对不上）',
      });
      continue;
    }
    verdicts.push({
      path, ok: true, line, bannerSha, baseSha: base,
      reason: `banner ${bannerSha} = merge-base`,
    });
  }
  return { verdicts };
}
