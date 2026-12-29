/**
 * constraint-defs-injection —— 内置判据（注入类、闸自守类与读状态 fail-open 类，共 <!-- constraints:count:injection -->5<!-- /constraints:count --> 条，全部 fixed）。
 * #107 从 lib/concerto-constraints.js 原样搬出（纯搬家、零行为变化），doc 块随条目走。
 */
import { MAX_EVIDENCE, readAt } from './constraint-util.js';
import {
  SINK_CALL, MODULE_RECEIVER, EXPR_SANITIZER, GATE_SAFE,
  templatesInArgs, collectNestedBodies, interpolations, assignedVia, baseLinesOf, normLine,
} from './constraint-shell-scan.js';

// #201：这几个函数读的是「现场状态」，读不出时返回 null —— null 的含义是**判不了**，
// 不是「没有变化」。把它当布尔短路（`if (state && …)`）就是把「判不了」静默当成「没问题」，
// 合并闸上曾经因此放行了一份绑在别的 commit 上的 PASS。判据要求：同一个文件里必须有
// 显式的否定分支（`if (!state)` / `state == null`）才算 fail closed。
//
// #377：这条判据按**名字**认探针，改名 = 覆盖静默归零（#367 把 worktreeStateCached 改名
// headShaOf 后，合并闸 `if (!now)` 的 REVIEW_UNVERIFIED 那处一度对这条 FAIL 判据零覆盖）。
// 名单现在与真代码对账：每个名字都必须在 lib/ 里有定义或调用点
// （test/constraints-injection.test.mjs 扫一遍，改名与幽灵名当场红）。
// 两个历史教训：worktreeStateCached 是 #366 起的旧名、已随 #367（db0bd20）删除；gitHeadOf
// 自 #201 起就挂在名单里，但全仓从来没有这个函数 —— 名单不对账就会长期养着死名字。
export const STATE_PROBES = ['worktreeState', 'headShaOf', 'patchIdOf', 'loadIssues', 'readLedger'];
const STATE_PROBE_TEXT = STATE_PROBES.join(' / ');

export const INJECTION_DEFS = [
  {
    id: 'constraint-rules-modified',
    // fixed：项目层不能改写这条的 level。否则「实现者把判据降级」这件事本身又被降级，
    // 自证循环就闭合了——它是这条规则唯一不能交给项目层的东西。
    fixed: true,
    level: 'WARN',
    when: 'diff 里出现 docs/constraints.md 或 .Concerto/memory/rules.json',
    check: '路径匹配',
    action: '规则变更需人工确认：判据规则只从合并目标（主仓）读，副本里改规则不影响本次判定',
    run(ctx) {
      return ctx.diff.files
        .filter((f) => /(^|\/)docs\/constraints\.md$/i.test(f.path) || /(^|\/)\.Concerto\/memory\/rules\.json$/i.test(f.path))
        .map((f) => ({ path: f.path, evidence: '判据规则文件被修改' }));
    },
  },
  {
    id: 'shell-template-injection',
    // fixed：同上。允许项目层把这条降成 WARN 等于把「注入闸」的开关交到实现者手里。
    fixed: true,
    level: 'FAIL',
    when: '新增行把模板插值 ${…} 拼进 shell / 正则 / eval 类 sink（sink 实参列表里任意位置的模板字面量，含嵌套模板的内层插值）',
    check: '只扫 + 行：sink 实参列表里出现模板字面量（含数组元素、非首参、嵌套内层）时，逐个插值表达式判三个出口——表达式自带消毒器 / 同函数作用域内该标识符由消毒器赋值 / 当前 sink 段内或上一行有 `// gate: safe <理由>`；插值花括号未配平算判不了，报人工。搬家豁免：新增行按空白归一化后与本 diff 的 `-` 行某行相同 → 这行是从本 diff 里搬走的（旧位置已删），不是新引入，不判；源文件没删的同一行被复制进新文件不算搬家，照判',
    action: '打回：插值先过白名单（normalizeIssueId / Number / parseInt 等）或加 `// gate: safe 理由` 留痕',
    run(ctx) {
      const hits = [];
      const baseLines = baseLinesOf(ctx);
      const fileCache = new Map();
      const linesOf = (path) => {
        if (!fileCache.has(path)) {
          fileCache.set(path, (readAt(ctx.dir, ctx.head, path) ?? '').split(/\r?\n/));
        }
        return fileCache.get(path);
      };
      for (const a of ctx.diff.addedAt) {
        if (!a.text.includes('`')) continue;
        // 搬家豁免（#90）：这行在本 diff 里被删过 = 既有代码换了位置，不是本单新引入的 sink 用法。
        if (baseLines.has(normLine(a.text))) continue;
        // 先收集本行全部 sink 命中，gate: safe 只豁免「当前 sink 到下一个 sink 之间」
        // 的片段（#80：一行第二个未声明的 sink 不能被第一个的声明顺手带过）。
        const matches = [];
        SINK_CALL.lastIndex = 0;
        for (let m = SINK_CALL.exec(a.text); m; m = SINK_CALL.exec(a.text)) matches.push(m);
        const src = linesOf(a.path);
        for (let k = 0; k < matches.length; k += 1) {
          const m = matches[k];
          const receiver = (m[1] ?? '').replace(/\s+/g, '');
          // `re.exec(` 是正则匹配不是 shell sink；模块名接收者（child_process.exec）才是真 sink
          if (receiver && m[2] === 'exec' && !MODULE_RECEIVER.test(receiver)) continue;
          const segEnd = k + 1 < matches.length ? matches[k + 1].index : a.text.length;
          if (GATE_SAFE.test(a.text.slice(m.index, segEnd)) || GATE_SAFE.test(src[a.line - 2] ?? '')) continue;
          const bodies = [];
          const raw = templatesInArgs(a.text, m.index + m[0].length - 1);
          if (raw == null) continue; // 跨行实参列表 / 跨行模板：判不了，留给人工（已知边界）
          for (const body of raw) {
            if (!collectNestedBodies(body, bodies)) { bodies.length = 0; break; } // 嵌套里也有跨行 → 判不了
          }
          if (!bodies.length) continue;
          const bad = [];
          for (const body of bodies) {
            const exprs = interpolations(body);
            if (exprs == null) {
              // 花括号未配平 = 判不了：算命中要求人工看（#80：静默放过比误报更危险）
              hits.push({ path: a.path, line: a.line, evidence: '模板插值花括号未配平，判据判不了，需人工核查' });
              bad.length = 0;
              break;
            }
            for (const expr of exprs) {
              if (!expr || EXPR_SANITIZER.test(expr)) continue;
              if (/^[A-Za-z_$][\w$]*$/.test(expr) && assignedVia(src, expr, a.line)) continue;
              bad.push(expr);
            }
          }
          if (bad.length) {
            hits.push({
              path: a.path,
              line: a.line,
              evidence: `${m[2]} 的插值 ${bad.map((b) => '${' + b + '}').join(' ')} 未过白名单`,
            });
            break; // 同一行多次命中只报一条
          }
        }
      }
      return hits;
    },
  },
  {
    id: 'state-probe-failopen',
    // fixed：允许项目层降级这条 = 把「读不出就拒」的出口交回实现者，而这正是它堵的洞。
    fixed: true,
    level: 'FAIL',
    when: '新增行把读现场状态的结果当布尔短路（`if (<probe 结果> && …)` / `if (<probe 结果>)`），而同一文件里没有否定分支',
    check: '只扫 + 行：出现的标识符（含 `x.ok` 这类成员形态的根）若由 STATE_PROBES（' + STATE_PROBE_TEXT + '）赋值，且整个 head 文件里没有 `if (!x)` / `x == null` / `!x.ok` 这类 fail-closed 出口 → 命中；同名变量多次赋值时取用法之前最近的一次（后面的赋值不豁免前面的用法）；搬家豁免（本 diff 里被删过的同一行不判）；行内或紧邻上一行 `// gate: safe <理由>` 放行',
    action: '打回：读不出状态要显式拒（UNVERIFIED 类结论），不许用 `x &&` 跳过判据 —— 判不了不等于没问题',
    run(ctx) {
      const ASSIGN = new RegExp(
        `(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*(?:await\\s+)?(?:[\\w$.]+\\.)*(?:${STATE_PROBES.join('|')})\\s*\\(`,
      );
      // #201 审校：`if (nowPatch.ok && …)` / `if (now.sha && …)` 也是把探针结果当布尔短路，
      // 只认裸标识符会把成员形态整段漏掉（真仓 concerto-gates-merge.js 的 `nowPatch.ok` 就是这形状）。
      // 捕获根标识符，属性链只用于跨过名字、不参与判定。
      const USE = /if\s*\(\s*([A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*)*\s*(?:&&|\))/;
      const hits = [];
      const baseLines = baseLinesOf(ctx);
      const fileCache = new Map();
      const fileOf = (path) => {
        if (!fileCache.has(path)) fileCache.set(path, (readAt(ctx.dir, ctx.head, path) ?? '').split(/\r?\n/));
        return fileCache.get(path);
      };
      // 名字 → 赋值行号列表（1-based）。用法取「本行之前最近的一次」赋值：#201 审校实测，
      // 只留文件里最后一次赋值时，同名变量在更后面再赋值一次，前面的 fail-open 用法会被整段跳过
      // （真仓 lib/concerto-store.js 三处 `const data = await loadIssues(...)` 就是这么漏的）。
      const assignsCache = new Map();
      const assignsOf = (path) => {
        if (assignsCache.has(path)) return assignsCache.get(path);
        const map = new Map();
        fileOf(path).forEach((text, i) => {
          const m = ASSIGN.exec(text);
          if (!m) return;
          const list = map.get(m[1]);
          if (list) list.push(i + 1);
          else map.set(m[1], [i + 1]);
        });
        assignsCache.set(path, map);
        return map;
      };
      for (const a of ctx.diff.addedAt) {
        const u = USE.exec(a.text);
        if (!u) continue;
        if (GATE_SAFE.test(a.text) || GATE_SAFE.test(fileOf(a.path)[a.line - 2] ?? '')) continue;
        if (baseLines.has(normLine(a.text))) continue;
        const lines = fileOf(a.path);
        const before = (assignsOf(a.path).get(u[1]) ?? []).filter((n) => n < a.line);
        const assignedAt = before[before.length - 1];
        if (!assignedAt) continue;
        // fail-closed 出口：`if (!x)` / `x == null` / `!x.ok`（对象型探针用 `.ok` 表失败）。
        // 标识符来自上面的 USE 捕获组（只可能是 [A-Za-z_$][\w$]*），不含正则元字符；用拼接而不是
        // 模板插值，免得判据在自己的源码里被 shell-template-injection 判成自指命中。
        const closed = new RegExp(
          'if\\s*\\(\\s*!\\s*' + u[1] + '\\b|\\b' + u[1] + '\\s*===?\\s*null|!\\s*' + u[1] + '\\.ok\\b',
        );
        if (closed.test(lines.join('\n'))) continue;
        hits.push({
          path: a.path,
          line: a.line,
          evidence: `${u[1]} 是读状态的结果，却被当成「没问题」短路，文件里没有 fail-closed 出口：${a.text.trim().slice(0, MAX_EVIDENCE)}`,
        });
      }
      return hits;
    },
  },
  {
    id: 'gate-engine-no-static-import',
    // fixed：这条是「判据引擎必须由子进程现读盘上代码」（#93）的执行边界本身。
    // 允许项目层降级 = 把执行边界交回实现者，自证循环与 #93 的旧洞一起复活。
    fixed: true,
    level: 'FAIL',
    when: '新增行里，合并闸 lib/concerto-gates-merge.js 或放行判定 lib/concerto-gate-policy.js 未经子进程导入了判据引擎 concerto-constraints（含反引号模板字面量形态，目标模块判不了也按引擎导入处理）',
    check: '只扫 + 行、只认这两个文件；`import … from` / 副作用 `import` / `import()` / `require(…)` 四种前缀都算，引号与反引号是同一个字符类（#102：换引号不再有第二个入口）；`import(`…`)` / `require(`…`)` 只要以反引号开头就命中，不解析插值目标（插值拼出的模块名在字面量里没有引擎名，判不了也按引擎导入处理）；行内或紧邻上一行有 `// gate: safe <理由>` 才放行（沿用 shell-template-injection 的同一出口）',
    action: '打回：判据走 lib/constraint-cli.mjs 子进程（引擎必须现读盘上代码，进程内静态 import 拿的是启动时缓存）；确有兜底需要就加 `// gate: safe 理由` 留痕',
    run(ctx) {
      const hits = [];
      // 拼字符串构造，避免判据在自己的源码里匹配到自己的字面量（与 #68 同一做法）。
      const ENGINE = 'concerto-' + 'constraints(?:\\.js)?';
      // #102：动态形态的引号字符类把反引号也收进来，`import` / `require` / `from` 共用同一套前缀，
      // 不给「换引号」留第二个入口。`import(`…`)` / `require(`…`)` 的插值里模块名是运行时拼的，
      // 字面量里没有引擎名，所以只要以反引号开头就命中、不解析插值目标（fail-closed）。
      // `from` 之后按语法只能是字符串字面量（`from \`…\`` 不合法），那一支保持只认引号。
      const STATIC_IMPORT = new RegExp(
        `\\b(?:from|import)\\s*['"][^'"]*${ENGINE}['"]`
        + `|\\b(?:import|require)\\s*\\(\\s*(?:['"\`][^'"\`]*${ENGINE}['"\`]|\`)`,
      );
      const fileCache = new Map();
      const linesOf = (path) => {
        if (!fileCache.has(path)) {
          fileCache.set(path, (readAt(ctx.dir, ctx.head, path) ?? '').split(/\r?\n/));
        }
        return fileCache.get(path);
      };
      for (const a of ctx.diff.addedAt) {
        const path = String(a.path).replace(/\\/g, '/');
        if (!/(?:^|\/)lib\/concerto-(?:gates-merge|gate-policy)\.js$/.test(path)) continue;
        if (!STATIC_IMPORT.test(a.text)) continue;
        if (GATE_SAFE.test(a.text) || GATE_SAFE.test(linesOf(a.path)[a.line - 2] ?? '')) continue;
        hits.push({
          path: a.path,
          line: a.line,
          evidence: `合并闸未经子进程导入判据引擎（反引号形态不解析目标）：${a.text.trim().slice(0, MAX_EVIDENCE)}`,
        });
      }
      return hits;
    },
  },
  {
    id: 'test-double-always-success',
    // fixed：替身「一律成功」决定整闸用例还有没有判别力（#211 审校实测：把替身改回 exit 0 + 空 stdout，
    // 22 条用例仍然全绿）。允许项目层降级这条 = 把「用例证实了什么」交回实现者自己声明，正是它堵的洞。
    fixed: true,
    level: 'FAIL',
    when: 'test/**/*.mjs 新增行把 runCommand 直接赋成函数字面量，而该函数体不看命令串就回固定成功（返回对象字面量、无 `code:` 或只有 `code: 0`、体内没有任何分流/断言/比较）',
    check: '只扫 + 行、只认 test/ 下的 .mjs；匹配前先剥掉行内字符串字面量（用例把替身当样例文本写在引号里时不会自指命中）。右值必须是函数字面量（`(…) =>` / `x =>` / `function (…)`）：标识符、工厂调用（`runCommand: rc` / `runCommand: gate(() => …)` / `runCommand: gitDouble({…})`）一律不判——分流在别处，本判据不看被调函数。从右值起点按括号配平取函数体（配不平或超出 40 行窗口 = 判不了，不判）。三个条件同时成立才命中：①体内有对象字面量出口（块体见 `return {…}`，表达式体见 `{…}`）②体内没有 `code:`，或只有 `code: 0` ③体内没有分流/断言 token（`if (`、`switch (`、三元 `?`、`===`、`==`、`!==`、`!=`、`assert`、`throw`，以及 `.test(`/`.exec(`/`.match(`/`.includes(`/`.startsWith(`/`.endsWith(`/`.some(`/`.find(`/`.indexOf(`）。搬家豁免（本 diff 里被删过的同一行不判）与行内/紧邻上一行 `// gate: safe <理由>` 沿用另外两条的做法。已知上限：把分流藏在工厂里的替身、跨行模板字符串里写的样例文本、以及多行拼出来的 `runCommand` 键（键与右值分行且右值不在窗口内）不判',
    action: '打回：替身要么按命令串作答（见 test/git-double.mjs 的工厂：没准备的命令直接 assert.fail，准备了的还要断言命令串含关键参数），要么在函数体里断言收到的命令串；只被一条用例用到且确实要「一律成功」时加 `// gate: safe <理由>` 留痕',
    run(ctx) {
      // 剥字符串字面量：样例文本写在引号里时不该被审到（同时也是下面括号配平的前提——
      // 字符串里的括号不参与配平）。已知上限：跨行模板字符串里的内容不在此列（见 check）。
      const STRINGS = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g;
      const RUNCMD = /\brunCommand\s*:/;
      // 右值只有这几种才算函数字面量；其余（标识符 / 工厂调用 / 三元）交给别处分流。
      const FUNC_HEAD = /^(?:\s*async\b)?\s*(?:function\b[^{]*|(?:\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>)/;
      // 体内出现任何一个 = 这个替身按命令串作了答，不是「一律成功」。
      const DISPATCH = /\bif\s*\(|\bswitch\s*\(|\?|\bassert\b|\bthrow\b|===|==|!==|!=|\.(?:test|exec|match|includes|startsWith|endsWith|some|find|indexOf)\s*\(/;
      // 从右值起点取函数体：箭头取 `=>` 之后、function 取参数表之后的第一个 `{`，再按括号配平到收尾。
      const takeBody = (tail) => {
        const head = FUNC_HEAD.exec(tail);
        if (!head) return null;
        let i = head[0].length;
        if (head[0].includes('function')) {
          i = tail.indexOf('{', i);
          if (i < 0) return null;
        }
        while (i < tail.length && /\s/.test(tail[i])) i += 1;
        const start = i;
        let depth = 0;
        for (; i < tail.length; i += 1) {
          const ch = tail[i];
          if (ch === '(' || ch === '[' || ch === '{') depth += 1;
          else if (ch === ')' || ch === ']' || ch === '}') {
            depth -= 1;
            if (depth === 0) return tail.slice(start, i + 1);
            if (depth < 0) return null;
          }
        }
        return null; // 窗口内没配平：判不了
      };
      const hits = [];
      const baseLines = baseLinesOf(ctx);
      const fileCache = new Map();
      const strippedOf = (path) => {
        if (!fileCache.has(path)) {
          fileCache.set(path, (readAt(ctx.dir, ctx.head, path) ?? '').split(/\r?\n/).map((t) => t.replace(STRINGS, '""')));
        }
        return fileCache.get(path);
      };
      for (const a of ctx.diff.addedAt) {
        const path = String(a.path).replace(/\\/g, '/');
        if (!/(?:^|\/)test\/.*\.mjs$/.test(path)) continue;
        if (baseLines.has(normLine(a.text))) continue;
        if (GATE_SAFE.test(a.text)) continue;
        const lines = strippedOf(a.path);
        if (!(lines[a.line - 1] ?? '').includes('runCommand')) continue;
        const window = lines.slice(a.line - 1, a.line - 1 + 40).join('\n');
        const key = RUNCMD.exec(window);
        if (!key) continue;
        const body = takeBody(window.slice(key.index + key[0].length));
        if (!body) continue; // 标识符/工厂调用，或窗口内配不平 → 判不了
        // 块体（`{…}`）里 `{` 是语句块，对象字面量只在 `return {…}`；表达式体的括号里那个 `{` 才是对象。
        const hasObject = body.trimStart()[0] === '{' ? /\breturn\s*\{/.test(body) : /\{/.test(body);
        if (!hasObject) continue;
        if (/\bcode\s*:/.test(body) && !/\bcode\s*:\s*0\b/.test(body)) continue;
        if (DISPATCH.test(body)) continue;
        if (GATE_SAFE.test(lines[a.line - 2] ?? '')) continue;
        hits.push({
          path: a.path,
          line: a.line,
          evidence: `runCommand 替身不看命令串就回固定成功（无分流/断言，code 缺省或为 0）：${a.text.trim().slice(0, MAX_EVIDENCE)}`,
        });
      }
      return hits;
    },
  },
];
