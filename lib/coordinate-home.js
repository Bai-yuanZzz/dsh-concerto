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
 * `productionCoordinateDir()` 故意**不接受**任何覆盖：硬闸拿它当「真实生产目录」的基准，
 * 它必须恒等于未重定位的 `~/.dsh/coordinate`。
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

function envPath(name) {
  return String(process.env[name] ?? '').trim();
}

/** 真实生产落盘根（不接受 `DSH_HOME` / `DSH_COORDINATE_DIR` 重定位）。 */
export function productionCoordinateDir() {
  return join(homedir(), '.dsh', 'coordinate');
}

/** 本次进程实际使用的落盘根。测试靠 `DSH_COORDINATE_DIR` 把它挪进临时目录。 */
export function coordinateHome() {
  return envPath('DSH_COORDINATE_DIR') || join(envPath('DSH_HOME') || join(homedir(), '.dsh'), 'coordinate');
}

/** 落盘根下的某个文件。 */
export function coordinateFile(...parts) {
  return join(coordinateHome(), ...parts);
}

/** 路径同一性：先 resolve 再比，`a/../b`、尾分隔符、win/mac 大小写都不该把生产路径放过去。 */
export function samePath(a, b) {
  return resolve(a).toLowerCase() === resolve(b).toLowerCase();
}
