/**
 * 自 lib/index.js 原样搬出（重构 #131）：apply() 内的路径解析块。
 * 纯搬家不改逻辑：闭包变量 config 改为工厂参数，其余一行不差。
 */

import { existsSync } from 'node:fs';
import { isAbsolute, resolve as resolvePath, basename, join } from 'node:path';

/**
 * 路径解析助手工厂。config.projectsRoot 是唯一闭包变量。
 * @param {{projectsRoot: string}} config
 */
export function createPaths(config) {
  function sessionCwd(exec) {
    return exec?.agent?.session?.header?.cwd;
  }

  function projectsRootDir(exec) {
    if (isAbsolute(config.projectsRoot)) return config.projectsRoot;
    const base = sessionCwd(exec) ?? process.cwd();
    return resolvePath(base, config.projectsRoot);
  }

  /** 判定一个目录是不是「代码工作区」：有 .git / .coordinate / .coordinate 就算。 */
  function isWorkDir(dir) {
    return existsSync(join(dir, '.git')) || existsSync(join(dir, '.coordinate'));
  }

  /**
   * 解析仓库目录。name 三种形态：
   * 1. 仓库名 → projectsRoot 下查找；
   * 2. 目录绝对/相对路径 → 直接用；
   * 3. 省略且会话 cwd 本身就是仓库 → 就地解析。
   */
  function workDir(nameArg, exec) {
    const root = projectsRootDir(exec);
    const cwd = sessionCwd(exec) ?? process.cwd();
    if (isWorkDir(cwd) && (!nameArg || !nameArg.trim() || nameArg.trim() === '.' || nameArg.trim() === basename(cwd))) {
      return cwd;
    }
    if (nameArg && nameArg.trim()) {
      const trimmed = nameArg.trim();
      if (isAbsolute(trimmed)) return trimmed;
      if (trimmed.includes('/') || trimmed.includes('\\')) return resolvePath(root, trimmed);
      const underRoot = join(root, trimmed);
      if (isWorkDir(underRoot)) return underRoot;
      const asCwdPath = resolvePath(cwd, trimmed);
      if (isWorkDir(asCwdPath)) return asCwdPath;
      return underRoot;
    }
    return root;
  }

  return { sessionCwd, projectsRootDir, isWorkDir, workDir };
}
