import { capsFor } from './adapters/index.js';
import { isMetaRole } from './concerto-review.js';

/**
 * 执行器对应的能力清单（不探测、只读声明）：
 *   1. 执行器自带的 `caps` 对象（自带能力声明的桥 / 测试用的假执行器）；
 *   2. 否则按 `adapter` / `kind` 查 `lib/adapters/` 的常量表。
 * 两条都答不出 → null（未知适配器）。未知 ≠ 缺能力：不替它编一张表，也就放行。
 *
 * @param {object} executor
 * @returns {object|null}
 */
export function executorCaps(executor) {
  const own = executor?.caps;
  if (own && typeof own === 'object') return { ...own };
  const name = String(executor?.adapter ?? executor?.kind ?? '').trim();
  return name ? capsFor(name) : null;
}

/**
 * 这一单要求的能力：`issue.caps`（数组，显式声明）+ 只读角色隐含的 `sandbox`。
 *
 * 分两档（用户 m32912 拍板方案 B）：
 *   - **硬**：`issue.caps` 里写了的 —— 缺了直接拒，那是调用方明确要求的能力。
 *   - **软**：只读角色隐含的 `sandbox` —— 缺了不拒，派单继续，但回执与任务书都要说清
 *     「这一枪没被钉住」。不做硬拦的原因：CLI 执行器没有 Session，永远钉不住，
 *     硬拦等于让那条路上的审校闸永远满足不了，只能 skipReview —— 比软着陆更糟。
 *     真正的保证改由 `review.sha` 承担：审校者若改了副本，合并时 HEAD 对不上即 `REVIEW_STALE`。
 *
 * @param {object} issue
 * @param {string} role
 * @returns {string[]}
 */
export function requiredCapsFor(issue, role) {
  const required = (Array.isArray(issue?.caps) ? issue.caps : [])
    .map((key) => String(key ?? '').trim()).filter(Boolean);
  if (isMetaRole(role)) required.push('sandbox');
  return [...new Set(required)];
}

/** 只读角色隐含、但缺了不拒的能力（见 requiredCapsFor 的说明）。 */
export function softCapsFor(role) {
  return isMetaRole(role) ? ['sandbox'] : [];
}
