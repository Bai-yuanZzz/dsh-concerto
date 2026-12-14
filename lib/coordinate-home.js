/**
 * #233：用户级台账落盘根只有这一份解析（`DSH_COORDINATE_DIR` / `<DSH_HOME>/coordinate` / `~/.dsh/coordinate`）。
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
import { homedir, userInfo } from 'node:os';
import { join, resolve, sep } from 'node:path';

function envPath(name, env = process.env) {
  return String(env[name] ?? '').trim();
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
export function coordinateHome(env = process.env) {
  return envPath('DSH_COORDINATE_DIR', env) || join(envPath('DSH_HOME', env) || join(homedir(), '.dsh'), 'coordinate');
}

/**
 * 当前进程是不是测试运行器里的测试文件进程（#236）。
 *
 * 三条信号，缺一条就在某种跑法下静默失效：
 *   ① `NODE_TEST_CONTEXT` 非空 —— 默认隔离下每个测试文件子进程都有（本机实测 `child-v8`），父进程没有；
 *   ② `DSH_TEST_GUARD=1` —— `test/helpers/coordinate-home.mjs` 的同类显式标记；
 *   ③ 命令行带 `--test` / `--test-*` —— `--test-isolation=none` 下 ①② 都是 `undefined`
 *      （Node v24.22.1 实测），只剩元选项可认。
 *
 * ③ 读的是 `process.execArgv` 而不是 `process.argv`：实测 `node --test-isolation=none --test x.test.mjs`
 * 的 `argv` 只有 `[node.exe, x.test.mjs]`，元选项留在 `execArgv` 里
 * （`['--test-isolation=none', '--test']`）。两个都看，兼容把选项写在 argv 的启动方式。
 *
 * 三个入参都可注入（缺省取真实进程），用例因此不必起子进程来断言这条口径。
 */
export function isTestProcess({ argv = process.argv, execArgv = process.execArgv, env = process.env } = {}) {
  if (envPath('NODE_TEST_CONTEXT', env)) return true;
  if (envPath('DSH_TEST_GUARD', env) === '1') return true;
  return [...argv, ...execArgv].some((arg) => TEST_RUNNER_FLAG.test(String(arg)));
}

/** 测试运行器的元选项：`--test`、`--test-isolation=…`、`--test-reporter=…`（不含 `--testing`）。 */
const TEST_RUNNER_FLAG = /^--test($|-)/;

/**
 * 真实用户家目录（#236 守卫的基准）。
 *
 * `os.homedir()` 每次调用都读 env（本机实测覆写 `HOME` 后立刻跟着变），不能拿来认「生产」——
 * 否则把 `HOME` 指到任意假目录就被当成生产根，隔离用例全被误伤（二审实测的一条中危）。
 * `os.userInfo().homedir` 同一实测下不受 `HOME`/`USERPROFILE` 覆写影响。
 */
export function realUserHome() {
  try {
    return userInfo().homedir;
  } catch {
    return homedir(); // 极端环境（无 passwd 条目 / 容器）退化：宁可多拦，不可漏拦
  }
}

/** 真实用户的 `~/.dsh/coordinate` —— 守卫认的「生产」，落点落在它之内才拦。 */
export function realUserCoordinateDir(realHome = realUserHome()) {
  return join(realHome, '.dsh', 'coordinate');
}

/**
 * #236：**不抛**的判据 —— 当前这次写是否该被跳过（测试进程写真实落点）。
 *
 * 给「调用点本来就会吞异常」的写路径用（`lib/watcher-remote.js` 的 `logRejection` 在
 * `try { … } catch {}` 里、`appendPanelLog` 是纯日志）：那里抛出去等于没拦，
 * 改成「跳过 + stderr 一行说明」。
 *
 * 判据：未显式设 `DSH_COORDINATE_DIR` + 测试进程 + 目标文件（`file`，缺省 `coordinateHome()`）
 * **落在**真实用户 `~/.dsh/coordinate` 之内（#239：`file` 缺席时与旧口径等价，显式传 `file` 时按
 * 实际落点判 —— 过去一律按 `coordinateHome()` 判，传临时文件也被拒，是判错了对象）。
 *
 * 为什么按「真实家目录」而不是「命中 `productionCoordinateDirs()`」：后者经 `homedir()` 求值，
 * `HOME` 一覆写就跟着动，把 `HOME` 指到任意假目录都被当成生产根 —— 隔离用例全被误伤（二审实测）。
 * `realUserCoordinateDir()` 用 `os.userInfo()`，假 `HOME` 的落点天然不落在生产根之内，所以**不需要**
 * tmp 特判（早先那版末行的「是否在 tmp 下」在等值口径下恒真，已删）。
 *
 * 天花板（写死，别再往下加特判）：`DSH_COORDINATE_DIR` 显式指定一律放行 —— 那是调用方自己的隔离开关，
 * #233 的 `assertNotProductionWrite` 仍会拒绝把它指到生产；`DSH_HOME` 指到真实 `~/.dsh` 时落点仍等于
 * 真实家目录，照拦（宿主注入 `DSH_HOME` 的 shell 里裸跑因此仍被拒），指到别处则不拦。
 */
export function isBlockedProductionWrite({ realHome = realUserHome(), env = process.env, argv, execArgv, file } = {}) {
  if (envPath('DSH_COORDINATE_DIR', env)) return false;
  if (!isTestProcess({ argv, execArgv, env })) return false;
  return isInsideDir(file ?? coordinateHome(env), realUserCoordinateDir(realHome));
}

/**
 * #236：测试进程不许把用户级台账写进真实落点（抛版，写侧调用它）。
 *
 * #233 的隔离来自 `npm test` 脚本的 `--import ./test/helpers/coordinate-home.mjs`；裸
 * `node --test test/x.test.mjs` 没有那层 import。marks.json 有 #233 的专用闸，但
 * workspaces.json / projects.json / runtime/*.jsonl 只有这里挡得住。
 *
 * 判据见 `isBlockedProductionWrite`。它不看路径里是否含 `.dsh`（用户自己的台账目录可能就在
 * `.dsh` 下）。只读路径**不调用**它，免得测试读配置也被拦。
 *
 * `file` 缺省 `coordinateHome()`：调用点不传目标文件时退回「按落盘根判」（#236 旧口径）。
 * 传了目标文件就按**实际落点**判，错误文案点名真正被拒的那个文件（#239）。
 */
export function assertNotTestProductionWrite(file = coordinateHome(), opts = {}) {
  if (!isBlockedProductionWrite({ ...opts, file })) return;
  const env = opts.env ?? process.env;
  const signals = [];
  if (envPath('NODE_TEST_CONTEXT', env)) signals.push(`NODE_TEST_CONTEXT=${envPath('NODE_TEST_CONTEXT', env)}`);
  if (envPath('DSH_TEST_GUARD', env) === '1') signals.push('DSH_TEST_GUARD=1');
  const why = signals.length ? signals.join(' / ') : '命令行带 --test*';
  const error = new Error(
    `测试进程不许写真实台账：${file}（真实台账根 ${realUserCoordinateDir(opts.realHome ?? realUserHome())}；依据 ${why}，且未设 DSH_COORDINATE_DIR）。`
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

/** `file` 归一（resolve 吃掉 `a/../b`、尾分隔符）后是否落在 `dir` 之内（含 `dir` 本身）。 */
function isInsideDir(file, dir) {
  const target = resolve(String(file));
  const base = resolve(String(dir));
  const lower = (s) => (process.platform === 'win32' || process.platform === 'darwin' ? s.toLowerCase() : s);
  const t = lower(target);
  const b = lower(base);
  return t === b || t.startsWith(b.endsWith(sep) ? b : b + sep);
}
