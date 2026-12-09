// #194：夹具里没有真派单，recordReview 会按「没有起点」拒（REVIEW_UNBOUND）。
// 这里先按副本当下这棵树记一次起点（= 模拟一次审校区间：起点就是现在），再走真逻辑。
// 真派单路径不经过这里：studio-dispatch-send.js 自己记起点。
import { recordReview as impl, stampReviewStart } from '../lib/studio-review-record.js';

export async function recordReview(dir, issueId, opts) {
  const start = await stampReviewStart(dir, issueId);
  // 读不到副本 HEAD 就如实返回，不替夹具伪造一个起点 —— 那正是被测的那条闸。
  if (!start.ok) return start;
  return impl(dir, issueId, opts);
}
