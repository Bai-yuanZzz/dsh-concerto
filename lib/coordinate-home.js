/**
 * #233：用户级 `.coordinate` 落盘根只有这一份解析。
 *
 * 为什么单独一个模块：`marks.json` / `workspaces.json` / `projects.json` / `bindings.json`
 * 四个写点过去各算各的（有的 import 期把 `homedir()` 定死，有的只认 `DSH_HOME`，有的
 * 干脆只认 `homedir()`）。于是 `DSH_COORDINATE_DIR` 只对其中一份生效，测试把 env 指到
 * 临时目录后，剩下几份仍旧写真实 `~/.dsh`。
 *
 * 铁律：**每次调用求值**，不许在 import 期算成常量。ESM 的 import 求值顺序由调用方决定，
 * 测试 helper 只要在库模块之后才 import 就会被定死 —— 这正是 #233 的病根。
 *
 * 优先级：
 *   `DSH_COORDINATE_DIR` > `DSH_HOME/coordinate` > `~/.dsh/coordinate`
 *
 * `productionCoordinateDirs()` 故意**不接受**任何覆盖：硬闸拿它当「真实台账目录」的基准。
 * 它是**集合**而不是单值 —— 宿主用 `DSH_HOME` 重定位后，`<DSH_HOME>/coordinate` 上放的
 * 就是真实台账（旧位置那份成了孤儿），只认 `~/.dsh/coordinate` 会让硬闸在重定位宿主上
 * 变成空闸：`clearMarks()` 会真抹掉真实 `marks.json`。
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

function envPath(name) {
  return String(process.env[name] ?? '').trim();
}

/** 重定位前的旧落点（同时也是没设 `DSH_HOME`/`DSH_COORDINATE_DIR` 时的当前落点）。只读回退用它。 */
export function legacyCoordinateDir() {
  return join(homedir(), '.dsh', 'coordinate');
}

/** 当前落点是否已经离开旧位置（#234）：决定读侧要不要去旧位置找孤儿台账。 */
export function isRelocated() {
  return !samePath(coordinateHome(), legacyCoordinateDir());
}

/** 真实台账根集合：缺省 `~/.dsh/coordinate`，设了 `DSH_HOME` 时再加上 `<DSH_HOME>/coordinate`。 */
export function productionCoordinateDirs() {
  const dirs = [legacyCoordinateDir()];
  const home = envPath('DSH_HOME');
  if (home) dirs.push(join(home, 'coordinate'));
  return dirs;
}

/** 本次进程实际使用的落盘根。测试靠 `DSH_COORDINATE_DIR` 把它挪进临时目录。 */
export function coordinateHome() {
  return envPath('DSH_COORDINATE_DIR') || join(envPath('DSH_HOME') || join(homedir(), '.dsh'), 'coordinate');
}

/** 解析出的落盘根是不是真实台账目录（命中任一即算）。硬闸的唯一判据。 */
export function isProductionCoordinateDir(dir = coordinateHome()) {
  return productionCoordinateDirs().some((candidate) => samePath(dir, candidate));
}

/** 落盘根下的某个文件。 */
export function coordinateFile(...parts) {
  return join(coordinateHome(), ...parts);
}

/** 路径同一性：先 resolve 再比，`a/../b`、尾分隔符、win/mac 大小写都不该把生产路径放过去。 */
export function samePath(a, b) {
  return resolve(a).toLowerCase() === resolve(b).toLowerCase();
}
