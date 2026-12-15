/**
 * constraint-shell-scan —— shell-template-injection 的判定零件（#107 从
 * lib/concerto-constraints.js 原样搬出，纯搬家、零行为变化）。
 *
 * 边界（写死在注释里，别假装覆盖了）：
 *   - 认 sink 实参列表里任意位置的模板字面量（第几个参数、是否在数组里都算；典型是
 *     spawn(命令, [选项, 模板]) 这种 shell 包装写法）。判据的目标是「模板里插了未消毒的
 *     变量」，不是「这个变量最终会被 shell 怎么解析」，所以不解析引号嵌套。
 *   - 字符串拼接实参不在范围（正则判不准，误报率高）。
 *   - 只认下面 8 个 sink 名；别名 / 包装（`const run = runCommand` 后调 `run(...)`）不在范围。
 *   - 跨行实参列表与跨行模板（反引号没在同一行闭合）判不了，直接放过 —— 宁可漏报。
 *   - 不解析 AST。正则启发式，漏报是已知边界；误报会让人把整条闸关掉，所以一律往「放过」偏。
 */

export const SHELL_SINKS = 'runCommand|execFileSync|execFile|execSync|exec|spawnSync|spawn|eval|RegExp';
// 注意：这里用字符串拼接而不是模板字面量，否则这条闸会把自己判死（自指）。
// 只匹配到 `(` 为止，实参列表交给 templatesInArgs 扫（模板可能不在第一个参数）。
export const SINK_CALL = new RegExp('(?:^|[^\\w$])([\\w$.]+\\s*\\.\\s*)?(' + SHELL_SINKS + ')\\s*\\(', 'g');
// 接收者是模块名时仍是真 sink（child_process.exec / shelljs 的 shell.exec）；
// 是别的变量（re.exec / db.exec）就放过。
export const MODULE_RECEIVER = /^(?:child_process|node:child_process|cp|process|util|dns|vm|sh|shell|shelljs)\s*\.\s*$/;
// 插值表达式自带的消毒器（出口 1）
export const EXPR_SANITIZER = /normalizeIssueId|escapeShell|escapeRegExp|escapeHtml|encodeURIComponent|JSON\.stringify|parseInt|Number\b|\.replace\(/;
// 出口 3：显式声明，理由不能为空
export const GATE_SAFE = /\/\/\s*gate:\s*safe\s+\S/;

/**
 * 取出反引号模板的正文；同一行没闭合就返回 null（跨行模板不在范围）。
 * 嵌套感知（#80）：`${x ? `--a=${x}` : ''}` 里内层反引号不闭合外层 —— 扫描时跟踪 ${…}
 * 插值，插值内部的嵌套模板整段跳过后再继续找外层闭合点。不这样做外层正文会被内层
 * 开头截断，插值抽不出来，真注入静默过闸。
 */
function templateBody(line, from) {
  let i = from;
  while (i < line.length) {
    const c = line[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '`') return line.slice(from, i); // 最外层闭合点
    if (c === '$' && line[i + 1] === '{') {
      // 进入插值：配平花括号，中途遇嵌套反引号把内层整段跳过
      let depth = 1;
      i += 2;
      while (i < line.length && depth > 0) {
        const ch = line[i];
        if (ch === '\\') { i += 2; continue; }
        if (ch === '{') depth += 1;
        else if (ch === '}') { depth -= 1; i += 1; continue; }
        else if (ch === '`') {
          const inner = templateBody(line, i + 1);
          if (inner == null) return null; // 内层也跨行 → 整体判不了
          i += 1 + inner.length + 1; // 跳过内层完整模板
          continue;
        }
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return null;
}

/**
 * 把模板正文连同其中嵌套的内层模板正文全部收进 out（#80：内层插值同样要过三出口，
 * 不能只靠外层表达式的文本碰巧盖住）。返回 false 表示有嵌套模板跨行 → 判不了。
 */
function collectNestedBodies(body, out) {
  out.push(body);
  for (let i = 0; i < body.length; i += 1) {
    // 转义反引号 `\`` 不是嵌套模板起点（#82）：跳过转义符，否则内层「找不到闭合」→
    // 返回 false → 整行判不了 → 真注入静默过闸。与 templateBody / templatesInArgs 同一写法。
    if (body[i] === '\\') { i += 1; continue; }
    if (body[i] !== '`') continue;
    const inner = templateBody(body, i + 1);
    if (inner == null) return false;
    i += 1 + inner.length; // 跳到内层闭合反引号（for 循环再 +1）
    if (!collectNestedBodies(inner, out)) return false;
  }
  return true;
}

/**
 * 取出一次 sink 调用实参列表里**所有**模板字面量的正文（#77：模板不一定在第一个参数，
 * spawn(命令, [选项, 模板]) 是第二参、还嵌在数组里）。
 *
 * 只按括号配平扫描，跳过字符串字面量；不做引号嵌套语义解析 —— 判据的目标是「模板里插了
 * 未消毒的变量」，不是「shell 最终怎么解析它」。
 * 碰到跨行模板就整体返回 null：同一行判不了，交给人工（已知边界）。
 */
function templatesInArgs(line, openIdx) {
  const out = [];
  let depth = 0;
  for (let i = openIdx; i < line.length; i += 1) {
    const c = line[i];
    if (c === '\\') { i += 1; continue; }
    if (c === "'" || c === '"') {
      for (i += 1; i < line.length; i += 1) {
        if (line[i] === '\\') { i += 1; continue; }
        if (line[i] === c) break;
      }
      continue;
    }
    if (c === '`') {
      const body = templateBody(line, i + 1);
      if (body == null) return null; // 跨行模板：判不了，放过
      out.push(body);
      i += 1 + body.length; // 跳到闭合反引号
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') {
      depth -= 1;
      if (depth === 0) return out;
    }
  }
  return out;
}

/** 抽出 `${…}` 里的表达式（按花括号配平，支持 `${a ? {b:1} : c}` 这类）。 */
/** 返回 null = 花括号未配平、判不了（#80：静默 break 等于放过，必须上抛让上层报人工）。 */
function interpolations(body) {
  const out = [];
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] !== '$' || body[i + 1] !== '{') continue;
    let depth = 1;
    let j = i + 2;
    for (; j < body.length && depth > 0; j += 1) {
      if (body[j] === '{') depth += 1;
      else if (body[j] === '}') depth -= 1;
    }
    if (depth !== 0) return null;
    out.push(body.slice(i + 2, j - 1).trim());
    i = j - 1;
  }
  return out;
}

// 函数起点：`function f(` / `async function f(` / `const f = (…` / `const f = async (…`
// ponytail: 启发式，不做 AST。作用域按「最近的函数起点」近似，找不到就只看前 40 行。
const FUNC_START = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b|^\s*(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>)/;
const SCOPE_FALLBACK_LINES = 40;

/**
 * 出口 2：同一函数作用域内、调用行之前，该标识符由消毒器赋值过（#67 的 `const from = normalizeIssueId(args.from)`）。
 *
 * 为什么不能全文件 `lines.some()`：那样同文件任意位置（调用之后 / 另一个函数里 / 从不执行的死代码）
 * 出现一行 `const from = normalizeIssueId(x)` 就永久豁免 `from`，等于给实现者留一行死代码当开关。
 */
function assignedVia(lines, name, callLine) {
  const re = new RegExp(
    '(?:const|let|var)\\s+' + name.replace(/\$/g, '\\$') + '\\s*=\\s*[^;\\n]*(?:normalizeIssueId|escapeShell|escapeRegExp|encodeURIComponent|parseInt|Number)\\s*\\(',
  );
  const callIdx = callLine - 1; // addedAt 的 line 是 1-based，lines 是 0-based
  let start = Math.max(0, callIdx - SCOPE_FALLBACK_LINES);
  for (let i = callIdx - 1; i >= 0; i -= 1) {
    if (FUNC_START.test(lines[i])) { start = i; break; }
  }
  return lines.slice(start, callIdx).some((line) => re.test(line));
}

/**
 * 搬家豁免（#90）：把本 diff 里被删掉的 `-` 行（trim 后按文本比对）收成 Set，用来判「这一行
 * 是不是本单新引入的 sink 用法」。单一来源，不读基线：搬家 = 同一文本本轮既被删又被加。
 *
 * 为什么要「本轮被删」而不是「基线里出现过」：审校实测，按基线全文豁免时，只要对源文件做
 * 任意一次无关改动，它所有裸插值行都能被原样复制进新文件且不被拦——那不是搬家，是复制。
 * 真搬家必然在同一 diff 里留下对应 `-` 行：
 *   - 拆分/搬动：旧行从源文件删除（- 行），出现在新文件（+ 行）→ 豁免；
 *   - 纯重命名（无内容改动）：不产生任何 + 行，本就无需豁免；
 *   - 重命名 + 拆出片段：被拆走的行有 - 行，未变部分不产生 + 行。
 * 源文件没删的同一行被复制进新文件 → 不在 - 行集合里，照判 FAIL。
 *
 * 已知边界（写死在这里，别假装覆盖了）：
 *   - 跨 diff 的旧债搬家（源文件在更早的提交里已删除）不豁免；真有此形状由人工 `// gate: safe` 留痕。
 *   - 行文本改一个字符（变量名/参数）就不再算搬家，按新行判；缩进/排版空白变化不影响（#110：
 *     归一化比对，函数从模块级搬进别的缩进层级也算搬家）。
 */
const normLine = (line) => line.replace(/\s+/g, ' ').trim();

function baseLinesOf(ctx) {
  if (ctx.baseLines) return ctx.baseLines;
  const set = new Set();
  for (const t of ctx.diff.removed) set.add(normLine(t));
  ctx.baseLines = set;
  return set;
}

export { collectNestedBodies, interpolations, templatesInArgs, assignedVia, baseLinesOf, normLine };
