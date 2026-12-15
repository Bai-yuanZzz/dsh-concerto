/**
 * Concerto PR —— 用本机 gh CLI 把某个 issue 的改动提成 Pull Request（「B」这条路）。
 *
 * 设计取舍（ponytail）：插件**不存任何 GitHub 凭据**。登录由用户在本机
 * `gh auth login` 完成，凭据留在 gh 自己的 hosts.yml 里，插件只调用 gh。
 * 所有 git/gh 命令走 runner.runCommand；不可信参数使用 argv，不经过 shell。
 *
 * 不做的事（有意留白，别在这里加）：
 *   - 不自动解冲突、不自动推 main（冲突就让 git push 自己失败，人来看）
 *   - 不写 diff/合并引擎；分支与提交交给 git
 *   - PR 列表用于幂等预查；创建后的身份按 number 用 gh JSON 回读
 *
 * #118：拆成 create（建 PR / PR 正文 / issue 侧簿记）+ gh（身份回读）两个职责模块，
 * 本文件只剩 barrel 与自检触发；对外导出面逐名不变。
 */

import {
  DEFAULT_BASE, PR_BRANCH_PREFIX, createPr, resolvePrDir, parsePorcelain,
  persistPrIdentity, clearCleanedWorkspace, withGithubCloses,
} from './concerto-pr-create.js';
import { ghAuthStatus } from './concerto-pr-gh.js';

export {
  DEFAULT_BASE, PR_BRANCH_PREFIX, createPr, resolvePrDir, parsePorcelain,
  persistPrIdentity, clearCleanedWorkspace, withGithubCloses, ghAuthStatus,
};

// 自检：`node lib/concerto-pr.js`（触发条件与拆分前一致）。
if (process.argv[1] && process.argv[1].endsWith('concerto-pr.js')) await import('./concerto-pr-demo.js');
