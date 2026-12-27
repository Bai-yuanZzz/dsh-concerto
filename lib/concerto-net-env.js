/**
 * concerto / concerto-net-env —— 子进程的 TLS 环境净化 + git 的 CA 显式兜底（#374）。
 *
 * 根因：DSH 进程环境里带 `SSL_CERT_FILE=<企业根合并包>`（本机实测 1.1 MB），子进程一律继承：
 *   - git 用 openssl 后端时从它取信任锚 → `fatal: … error adding trust anchors from file:`（实测复现）；
 *   - gh（Go）拿它替掉系统证书库 → x509 报错（#309 已在 runner 里单独剥过一次）。
 *   - Node 进程内的 fetch 也失败（`unable to verify the first certificate`）→ 所以 GitHub 链路改走 gh api。
 * 临时解曾是用户机器状态（`git config --local http.sslBackend=openssl` + `http.sslCAInfo`），
 * 换仓库/换机器就复现 —— 所以收口到代码：
 *   1. spawn git/gh 的子进程 env 先净化（去掉 TLS 覆盖变量）；
 *   2. git 再把同一个 CA 文件**显式**经 `-c http.sslCAInfo` 交给它（文件不存在则完全不插参数）。
 * 信任面不变（企业根仍被信任），且不依赖用户是否手改过 git config。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 取 default）。
 */
import { existsSync } from 'node:fs';

/** 会整包替换子进程信任锚的环境变量。Windows 环境变量名大小写不敏感，比对统一折大写。 */
export const TLS_OVERRIDE_KEYS = Object.freeze(['SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS']);

/**
 * 返回去掉 TLS 覆盖变量后的 env 副本（不改入参，不依赖 platform）。
 * @param {NodeJS.ProcessEnv|object} [env]
 * @returns {Record<string, string|undefined>}
 */
export function childEnvWithoutTlsOverrides(env = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (TLS_OVERRIDE_KEYS.includes(String(key).toUpperCase())) continue;
    out[key] = value;
  }
  return out;
}

/**
 * git 的 CA 兜底参数：CA 文件存在时强制 openssl 后端并显式指向它，否则返回空数组（零行为变化）。
 * @param {string} [caPath]
 * @param {{exists?: (p: string) => boolean}} [opts] exists 可注入（单测替身）
 * @returns {string[]}
 */
export function gitTlsArgs(caPath, { exists = existsSync } = {}) {
  const path = String(caPath ?? '').trim();
  if (!path) return [];
  let present = false;
  try { present = Boolean(exists(path)); } catch { present = false; }
  if (!present) return [];
  return ['-c', 'http.sslBackend=openssl', '-c', `http.sslCAInfo=${path}`];
}

/**
 * 从（宿主）env 里取 CA 路径再算 git 兜底参数 —— 调用点只关心 env，不关心变量名。
 * @param {NodeJS.ProcessEnv|object} [env]
 * @param {{exists?: (p: string) => boolean}} [opts]
 * @returns {string[]}
 */
export function gitTlsArgsFromEnv(env = process.env, opts = {}) {
  return gitTlsArgs(env?.SSL_CERT_FILE ?? env?.ssl_cert_file ?? '', opts);
}
