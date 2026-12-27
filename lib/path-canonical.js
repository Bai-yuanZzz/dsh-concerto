/**
 * path-canonical —— 「同一个位置的不同写法」归一（#360）。
 *
 * 事故形态（本机实测）：Windows 上 `C:\Users\<u>\source\repos\dsh-agent-team-autonomy` 是指向
 * `D:\DSH\dsh-agent-team-autonomy` 的 symlink，于是**同一个副本**同时存在 C: 与 D: 两种写法 ——
 * 台账/marks 里是 C: 形态（`resolve`/`__dirname` 出来的），会话 cwd 是 D: 形态（DSH 的 workspace 根）。
 * 四处闸与归属判定各自用「字符串前缀」比较，两种写法一混：
 *   - 工具闸把副本会话的合法写入判成越界（`写入越界：… 只能改自己的副本 C:\…`），
 *   - code_constraints 把副本目录判成未授权（`… 不在授权工作区清单里 …`）。
 *
 * 修法只有一条：比较键一律走**真实路径**。`realpath` 解开 symlink/junction（目标还不存在时退到
 * 最近存在的祖先，把剩下的段原样接回），再正斜杠、去尾斜杠、按平台大小写归一。
 * 比较用 `canonicalKey` / `underCanonical`；要拿「相对某根的第几层」用 `relativeUnder`（保留原大小写，
 * 只用于展示与 glob 匹配，不用于写盘）。
 *
 * 已知上限（有意不做）：不缓存 realpath —— 副本是运行时新建的，进程级缓存在同一进程里会立刻过期。
 * realpath 是 syscall 级开销，闸每次工具调用只跑几条，不值得为它引入失效协议。
 */
import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const WINDOWSISH = /^[A-Za-z]:[\\/]/;
const LOWERCASE_FS = process.platform === 'win32' || process.platform === 'darwin';

/** `\\?\C:\x` / `\\?\UNC\srv\share` → 去掉扩展长度前缀（realpath 解不出来时也要能落回普通写法）。 */
function undecorate(p) {
  return p.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
}

/** 绝对路径（盘符式 / 根式 / UNC）—— 与 session-roles 的 `isAbsolutePath` 同口径。 */
export function isRootedPath(value) {
  const raw = String(value ?? '');
  return WINDOWSISH.test(raw) || raw.startsWith('/') || raw.startsWith('\\\\');
}

/**
 * 真实路径（原生分隔符、保留磁盘上的大小写）。目标还不存在时（新建的副本、新文件）退到
 * 最近存在的祖先，把剩余段原样接回去 —— 否则 `realpath` 一抛，闸就只能放行或拒死两边选一个。
 * 连根都解不出来时返回 `resolve()` 结果（不假装解得出）。
 */
export function realpathNative(value) {
  const abs = undecorate(resolve(String(value ?? '')));
  const rest = [];
  let cursor = abs;
  for (;;) {
    try {
      const real = undecorate(realpathSync.native(cursor));
      return rest.length ? join(real, ...rest.reverse()) : real;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return abs;
      rest.push(basename(cursor));
      cursor = parent;
    }
  }
}

/** 比较键：真实路径 → 正斜杠 → 去尾斜杠 → win/mac 小写。只用于比较，绝不拿它写盘或展示。 */
export function canonicalKey(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const real = realpathNative(raw).replace(/\\/g, '/').replace(/\/+$/, '');
  return LOWERCASE_FS ? real.toLowerCase() : real;
}

/** target 是否落在 root 之内（含 root 自身）。锚点带 `/`：`<root>-evil` 不算命中。 */
export function underCanonical(target, root) {
  const t = canonicalKey(target);
  const r = canonicalKey(root);
  if (!t || !r) return false;
  return t === r || t.startsWith(`${r}/`);
}

/**
 * target 相对 root 的第几层：`''` = 就是 root 自己，`null` = 不在 root 下。
 * 结果用 target 自己的大小写与正斜杠（展示 / glob 匹配用）；比较本身走 `canonicalKey`。
 */
export function relativeUnder(target, root) {
  if (!target || !root) return null;
  const t = realpathNative(target).replace(/\\/g, '/').replace(/\/+$/, '');
  const r = realpathNative(root).replace(/\\/g, '/').replace(/\/+$/, '');
  const [tk, rk] = LOWERCASE_FS ? [t.toLowerCase(), r.toLowerCase()] : [t, r];
  if (tk === rk) return '';
  if (!tk.startsWith(`${rk}/`)) return null;
  return t.slice(r.length + 1);
}

// ---------------------------------------------------------------------------
// 自检：`node lib/path-canonical.js` —— 钉住「同一位置的两种写法」。
// ---------------------------------------------------------------------------
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('lib/path-canonical.js')) {
  const { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const assert = (cond, msg) => { if (!cond) throw new Error(`path-canonical demo FAIL: ${msg}`); };

  const home = mkdtempSync(join(tmpdir(), 'pc-'));
  const real = join(home, 'real');
  mkdirSync(join(real, 'lib'), { recursive: true });
  writeFileSync(join(real, 'lib', 'a.js'), '');

  // 「同一位置的另一种写法」：Windows 用扩展长度前缀（`\\?\D:\x`，永远可写，realpath 会抹平）；
  // POSIX 用真 symlink。不试 junction：本机（DSH 沙箱/AV）建 reparse point 要 30s 后 EPERM。
  const alt = (p) => process.platform === 'win32' ? `\\\\?\\${p.replace(/\//g, '\\')}` : '';
  let link = '';
  if (process.platform !== 'win32') {
    link = join(home, 'link');
    try { symlinkSync(real, link, 'dir'); } catch { link = ''; }
  }

  assert(canonicalKey(real) === canonicalKey(real), '同一条路径自反');
  assert(canonicalKey(join(real, 'lib', '..', 'lib')) === canonicalKey(join(real, 'lib')), '折叠 ..');
  assert(!canonicalKey(''), '空路径不落到 cwd');
  assert(underCanonical(join(real, 'lib', 'a.js'), real), '子文件命中根');
  assert(!underCanonical(join(home, 'real-evil'), real), '前缀相同的兄弟目录不命中');
  assert(relativeUnder(join(real, 'lib', 'a.js'), real) === 'lib/a.js', '相对路径');
  assert(relativeUnder(real, real) === '', '根自己 → 空串');
  assert(relativeUnder(join(home, 'other'), real) === null, '不在根下 → null');
  // 还不存在的目标：退到最近存在的祖先，仍然判得出归属（新建副本/新文件就是这种形状）。
  assert(underCanonical(join(real, 'new', 'deep', 'x.js'), real), '不存在的目标按祖先判归属');
  if (alt(real)) {
    assert(canonicalKey(alt(real)) === canonicalKey(real), '扩展路径与普通写法同键');
    assert(canonicalKey(alt(join(real, 'no-such', 'x.js'))) === canonicalKey(join(real, 'no-such', 'x.js')), '不存在的扩展路径同样同键');
    assert(underCanonical(alt(join(real, 'lib', 'a.js')), real), '扩展写法命中普通根');
    assert(underCanonical(join(real, 'lib', 'a.js'), alt(real)), '普通写法命中扩展根');
  }
  if (link) {
    assert(canonicalKey(link) === canonicalKey(real), 'symlink 与真身同键');
    assert(underCanonical(join(link, 'lib', 'a.js'), real), 'symlink 写法命中真身根');
    assert(underCanonical(join(real, 'lib', 'a.js'), link), '真身写法命中 symlink 根');
    assert(relativeUnder(join(link, 'lib'), real) === 'lib', 'symlink 目标取相对路径');
  }
  console.log('path-canonical: demo OK');
}
