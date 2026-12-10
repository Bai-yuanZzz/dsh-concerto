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
import { homedir, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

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

/**
 * 当前进程是不是测试运行器里的测试文件进程（#236）。
 *
 * `node --test` 给每个测试文件子进程设 `NODE_TEST_CONTEXT`（实测 `child-v8`），**父进程没有** ——
 * 所以判据只能放在库函数里（被测试子进程调用时求值），不能写在测试入口。
 * `DSH_TEST_GUARD=1` 是 `test/helpers/coordinate-home.mjs` 的同类显式标记，一并认。
 */
export function isTestProcess() {
  return Boolean(envPath('NODE_TEST_CONTEXT')) || envPath('DSH_TEST_GUARD') === '1';
}

/** `dir` 是否落在 `os.tmpdir()` 之下（锚点补分隔符：`C:\tmp-evil` 不算 `C:\tmp` 的子目录）。 */
export function isUnderTempDir(dir) {
  const temp = resolve(tmpdir()).toLowerCase();
  const target = resolve(dir).toLowerCase();
  if (target === temp) return true;
  return target.startsWith(temp.endsWith(sep) ? temp : temp + sep);
}

/**
 * #236：**不抛**的判据 —— 当前这次写是否该被跳过（测试进程写真实落点）。
 *
 * 给「调用点本来就会吞异常」的写路径用（`lib/watcher-remote.js` 的 `logRejection` 在
 * `try { … } catch {}` 里、`appendPanelLog` 是纯日志）：那里抛出去等于没拦，
 * 改成「跳过 + stderr 一行说明」。
 *
 * 判据：测试进程 + 未设 `DSH_COORDINATE_DIR` + 解析落点命中生产根 + **落点不在 `os.tmpdir()` 下**。
 * 最后一条是必需的：`test/ws-auth-child.test.mjs` 那类用例把 `HOME`/`USERPROFILE` 覆到 `mkdtemp`
 * 目录做隔离，`homedir()` 于是指向临时目录 —— 落点「等于生产根」却根本不在生产机上。
 *
 * 已知天花板：把 `HOME`/`DSH_HOME` 覆到**非 tmp 的真实路径**时守卫不拦 —— 那不是生产落点，
 * 拦它只会误伤隔离用例；`HOME` 是本机主目录的那条真写路径仍被拦。
 */
export function isBlockedProductionWrite() {
  if (!isTestProcess()) return false;
  if (envPath('DSH_COORDINATE_DIR')) return false;
  const root = coordinateHome();
  if (!isProductionCoordinateDir(root)) return false;
  return !isUnderTempDir(root);
}

/**
 * #236：测试进程不许把用户级台账写进真实落点（抛版，写侧调用它）。
 *
 * #233 的隔离来自 `npm test` 脚本的 `--import ./test/helpers/coordinate-home.mjs`；裸
 * `node --test test/x.test.mjs` 没有那层 import。marks.json 有 #233 的专用闸，但
 * workspaces.json / projects.json / runtime/*.jsonl 只有这里挡得住。
 *
 * 判据见 `isBlockedProductionWrite`（含「临时落点不算生产」）。它不看路径里是否含 `.dsh`
 * （用户自己的台账目录可能就在 `.dsh` 下）。只读路径**不调用**它，免得测试读配置也被拦。
 */
export function assertNotTestProductionWrite(file = coordinateHome()) {
  if (!isBlockedProductionWrite()) return;
  const root = coordinateHome();
  const why = envPath('NODE_TEST_CONTEXT') ? `NODE_TEST_CONTEXT=${envPath('NODE_TEST_CONTEXT')}` : 'DSH_TEST_GUARD=1';
  const error = new Error(
    `测试进程不许指向生产台账：${file}（解析出的落盘根 ${root}；依据 ${why}，且未设 DSH_COORDINATE_DIR）。`
    + '请设 DSH_COORDINATE_DIR 指向临时目录，或用 test/helpers/coordinate-home.mjs 作为第一个 import。',
  );
  error.code = 'PRODUCTION_WRITE_REFUSED';
  throw error;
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
