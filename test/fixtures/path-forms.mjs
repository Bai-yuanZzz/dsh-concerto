// #403 P2：给「路径比较归一了没有」留一条能在旧实现上变红的实测面。
//
// 形状扫（lib/constraint-defs-core.js 的 path-cmp-unnormalized）只看代码长什么样，抓不到
// 「路径藏在对象里经两层函数传递」。这条夹具看它在真文件系统上跑出来对不对：同一个目录的
// 几种写法（Windows 8.3 短名 `RUNNER~1` / 长名、`..` 绕一圈的异体串、反斜杠 vs 正斜杠）喂进
// 同一个函数，结论必须完全一致。
//
// 用法：`assertPathAgnostic((dir) => 你的判定(dir))`。把比较改回 `line.includes(dir)` 这种
// 未归一写法，它在第二个形态上立刻断言失败 —— 那正是 #397 的 CI 红、开发机绿。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';

/**
 * 8.3 短名（Windows 独有）。卷上关掉短名时拿不到，返回空串。
 * 用 `for %I in (.) do %~sI` + `cwd`：不把路径拼进命令串，省掉引号与空格的坑。
 */
function shortName(dir) {
  if (process.platform !== 'win32') return '';
  try {
    const out = execFileSync('cmd', ['/d', '/c', 'for %I in (.) do @echo %~sI'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const short = String(out).trim().split(/\r?\n/).pop() ?? '';
    return short && existsSync(short) && short.toLowerCase() !== dir.toLowerCase() ? short : '';
  } catch {
    return '';
  }
}

/**
 * 同一目录的几种写法：串不同、指向同一处。至少两种（拿不到短名时也能证明）。
 * 返回的第一项是真实路径（primary），后面的都是它的异体串。
 * @param {string} dir 真实路径
 * @returns {{ name: string, dir: string }[]}
 */
export function pathForms(dir) {
  const forms = [{ name: '真实路径', dir }];
  // 故意不 join（join 会把 `..` 吃掉）：留下 `..` 才是「异体串」。
  const dotDot = dir + sep + '..' + sep + basename(dir);
  if (existsSync(dotDot)) forms.push({ name: '.. 绕一圈', dir: dotDot });
  if (sep === '\\') forms.push({ name: '正斜杠写法', dir: dir.replace(/\\/g, '/') });
  const short = shortName(dir);
  if (short) forms.push({ name: '8.3 短名', dir: short });
  return forms;
}

/**
 * 同一个目录的不同写法喂给 fn，结论必须完全一致。
 * @template T
 * @param {(dir: string, primary: string) => T} fn 接收目录写法（第二参数恒为真实路径，方便造期望值）
 * @param {string} [label] 失败时用来说清是哪条判定的
 * @returns {{ forms: string[], value: T }}
 */
export function assertPathAgnostic(fn, label = '路径判定') {
  assert.equal(typeof fn, 'function', 'assertPathAgnostic 需要一个函数');
  const root = mkdtempSync(join(tmpdir(), 'dsh-path-forms-'));
  const dir = join(root, 'work', 'proj');
  mkdirSync(dir, { recursive: true });
  try {
    const forms = pathForms(dir);
    assert.ok(forms.length >= 2, '夹具只凑出一种写法：证明不了「无视写法」');
    const [head, ...rest] = forms.map((f) => ({ ...f, value: fn(f.dir, dir) }));
    for (const f of rest) {
      assert.deepEqual(
        f.value,
        head.value,
        `${label}：${head.name}与${f.name}结论不同（${head.dir} / ${f.dir}）—— 路径比较没归一`,
      );
    }
    return { forms: forms.map((f) => f.name), value: head.value };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
