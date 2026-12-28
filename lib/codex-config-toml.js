/**
 * codex-config-toml —— `~/.codex/config.toml` 的最小行级 UPSERT（#386）。
 *
 * 只增/改调用方声明的那几张表的几个键，其余每行（注释、键序、别的 server、CRLF）逐字保留：
 * 整文件 parse→stringify 会重排并丢注释，而这是用户自己手维护的全局配置。
 *
 * 语义：同值 = 零写入（原文原样返回）；值不同 = 冲突（`force` 才覆盖）；表不存在 = 补在
 * 已有子表之前（没有子表就补在文件末尾；TOML 允许子表之后再声明父表，插在前面只是让父子挨着）。
 * 没有「删键」能力 —— 删由人来删，本模块不猜哪些行该消失。
 */

import { pathToFileURL } from 'node:url';

const HEADER = /^\s*\[([^[\]]+)\]\s*(?:#.*)?$/;
// 数组表 `[[a.b]]`：本模块改不了它，但它的路径一样「占住」了这个名字 —— 认不出来就会补一份同名
// 表头，整份 config.toml 变重复定义（Codex 连别的 server 一起读不出）。
const ARRAY_HEADER = /^\s*\[\[\s*([^[\]]+?)\s*\]\]\s*(?:#.*)?$/;
// 键的引号两种都认（`'url'` 是合法 TOML）：只认 `"` 时 `'url'` 认不出，会被判成「缺这个键」再追加一条
// 同名键 —— 同一张表里定义两次，整份 config.toml 变非法（Codex 连别的 server 一起读不出）。
const KEY = /^(\s*)(["']?)([A-Za-z0-9_.-]+)\2\s*=\s*(.*)$/;
// 宽松的赋值行：键可带引号、可带点（点号键），值随便 —— 只用来识别「改写不安全」的写法。
const ASSIGN = /^\s*(['"]?)([^=]+?)\1\s*=\s*(.*)$/;

/** `mcp_servers . "concerto" ` → `mcp_servers.concerto`（引号是语法，不是内容）。 */
function normalizePath(raw) {
  return String(raw ?? '')
    .split('.')
    .map((part) => part.trim().replace(/^["']|["']$/g, '').trim())
    .filter(Boolean)
    .join('.');
}

/** `[mcp_servers."concerto"]` → `mcp_servers.concerto`；非表头返回 null。 */
export function tablePathOf(line) {
  const m = HEADER.exec(String(line));
  return m ? normalizePath(m[1]) : null;
}

/** `[[mcp_servers.concerto]]` → `mcp_servers.concerto`；不是数组表返回 null。 */
export function arrayPathOf(line) {
  const m = ARRAY_HEADER.exec(String(line));
  return m ? normalizePath(m[1]) : null;
}

/** 只比值本身：字符串去引号、裸值去尾注释。`"auto"` 与 `auto` 视为同值。 */
export function normalizeValue(raw) {
  const { value } = splitComment(String(raw ?? ''));
  const text = value.trim();
  if (text.length >= 2 && (text[0] === '"' || text[0] === "'") && text.endsWith(text[0])) {
    return text.slice(1, -1);
  }
  return text;
}

/**
 * 把 `值 # 注释` 拆成值与注释（引号里的 # 不算注释，基本字符串里的 `\"` 不算收尾引号）。
 * 不认转义时切分点落在转义引号上：`"Bearer a\"b"` 被切成值 `"Bearer a\"` + 注释 `b"` ——
 * 同值判定把两个不同的 token 都截成 `Bearer a\`（假 `already configured`，旧 token 留盘），
 * `force` 覆盖则把 `b"` 当注释接回去，写出 `Authorization = "Bearer c" b"` 这种非法 TOML。
 */
function splitComment(raw) {
  const text = String(raw ?? '');
  const first = text.trimStart()[0];
  if (first === '"' || first === "'") {
    const offset = text.indexOf(first);
    let end = offset + 1;
    while (end < text.length) {
      if (first === '"' && text[end] === '\\') { end += 2; continue; }
      if (text[end] === first) break;
      end += 1;
    }
    if (end < text.length) return { value: text.slice(0, end + 1), comment: text.slice(end + 1).trim() };
  }
  const hash = text.indexOf('#');
  if (hash < 0) return { value: text, comment: '' };
  return { value: text.slice(0, hash).trimEnd(), comment: text.slice(hash).trim() };
}

function findKey(lines, range, key) {
  for (let i = range.start + 1; i < range.end; i += 1) {
    // 键在字符串内部不算键：代码视图为空 = 整行都是字符串内容。
    const view = (range.code[i] ?? '').trim();
    if (view === '' || view.startsWith('#')) continue;
    const m = KEY.exec(lines[i]);
    if (m && m[3] === key) return { index: i, value: m[4] };
  }
  return null;
}

/**
 * 单趟定界符扫描：`"""` / `'''` / `"…"` / `'…'` 都能把 `[table]` 变成普通字符。返回
 *  - `code[i]`：第 i 行的「代码视图」（字符串内容抹掉，注释原样留着）—— 找表头/键/赋值/注释只看它；
 *  - `strings`：每段字符串内容（起始行号 + 正文），用来判「字符串内部是否命中了目标表头」。
 *  - `crosses[i]`：该行是否**跨行参与字符串**（行首已在字符串里，或行尾还没收尾）。`"""` 收尾行
 *    若带注释，代码视图只剩 `  # done`，看起来跟普通表尾注释一模一样 —— 拿它当空行/注释跳过，
 *    新键就插进字符串内部（键被吞成字符串内容、表实际一条没写，脚本还打印「已写入」，且每跑一遍
 *    再追加一遍）。这类行一律不算空/注释。
 * 表头、键、赋值、注释四处的判据都吃这一份结果，不再各自正则 —— 只修其中一处等于没修。
 */
function scanStrings(lines) {
  const code = [];
  const strings = [];
  const crosses = [];
  let mode = 'code'; // code | basic | literal | mlb | mll
  let chunk = null;
  const add = (lineNo, ch) => {
    if (!chunk) chunk = { line: lineNo + 1, text: '' };
    chunk.text += ch;
  };
  const flush = () => {
    if (chunk) strings.push(chunk);
    chunk = null;
  };
  for (let lineNo = 0; lineNo < lines.length; lineNo += 1) {
    const line = lines[lineNo];
    const startedInside = mode !== 'code';
    let out = '';
    let i = 0;
    while (i < line.length) {
      const ch = line[i];
      if (mode === 'code') {
        if (ch === '#') {
          out += line.slice(i);
          i = line.length;
          break;
        }
        if (line.startsWith('"""', i)) { mode = 'mlb'; i += 3; continue; }
        if (line.startsWith("'''", i)) { mode = 'mll'; i += 3; continue; }
        if (ch === '"') { mode = 'basic'; i += 1; continue; }
        if (ch === "'") { mode = 'literal'; i += 1; continue; }
        out += ch;
        i += 1;
        continue;
      }
      const delim = mode === 'mlb' ? '"""' : mode === 'mll' ? "'''" : mode === 'basic' ? '"' : "'";
      // 只有基本字符串认反斜杠转义（`\"` 不是收尾引号）。
      if ((mode === 'basic' || mode === 'mlb') && ch === '\\') {
        add(lineNo, ch);
        if (i + 1 < line.length) add(lineNo, line[i + 1]);
        i += 2;
        continue;
      }
      if (line.startsWith(delim, i)) {
        flush();
        mode = 'code';
        i += delim.length;
        continue;
      }
      add(lineNo, ch);
      i += 1;
    }
    // 行号偏移要能对上：多行字符串里补回换行（单行字符串不许跨行，见下）。
    if (mode === 'mlb' || mode === 'mll') add(lineNo, '\n');
    else if (mode === 'basic' || mode === 'literal') {
      // 坏 TOML（引号不配对）：别让它把后面每一行都吞成字符串，那会把整份配置判成「没有表头」。
      flush();
      mode = 'code';
    }
    code.push(out);
    // TOML 坏引号会在这里被归一成 code（不让一行坏写法吞掉后面每一行），那种行不算跨行。
    crosses.push(startedInside || mode !== 'code');
  }
  flush();
  return { code, strings, crosses };
}

/**
 * 表头行：按**原文**认表名（`[ mcp_servers . "concerto" ]` 里的引号是语法，不能抹成空格），
 * 但要确认这行还有「代码」—— 多行字符串内部的行代码视图是空的，那只是描述文字。
 */
function headerPathOf(code, line) {
  if ((code ?? '').trim() === '') return null;
  return tablePathOf(line);
}

function locate(lines, table) {
  const { code, crosses } = scanStrings(lines);
  let start = -1;
  for (let i = 0; i < code.length; i += 1) {
    // 字符串内部的行代码视图为空：那不是表头，也不是表结束符。
    if ((code[i] ?? '').trim() === '') continue;
    if (arrayPathOf(lines[i]) !== null) {
      if (start >= 0) return { start, end: i, code, crosses };
      continue;
    }
    const path = headerPathOf(code[i], lines[i]);
    if (path === null) continue;
    if (start >= 0) return { start, end: i, code, crosses };
    if (path === table) start = i;
  }
  return start >= 0 ? { start, end: code.length, code, crosses } : null;
}

/**
 * 表内追加位置：最后一个非空行之后。但紧贴着下一个表头的连续注释行属于**下一个**表 ——
 * 插入点提到它们之前，否则新键插在注释与它解释的表头之间，那条注释看起来就成了新键的。
 */
function insertPoint(lines, range) {
  let i = range.end - 1;
  while (i > range.start) {
    // 跨行字符串的行（内容行、带注释的 `"""` 收尾行）不是空行也不是注释 —— 越过它就插进字符串里了。
    if (range.crosses[i]) break;
    const blank = lines[i].trim() === '' && (range.code[i] ?? '').trim() === '';
    const comment = /^\s*#/.test(range.code[i] ?? '');
    if (!blank && !comment) break;
    i -= 1;
  }
  return i + 1;
}

/**
 * 新建表的插入位置：已存在**子表**（`[table.xxx]`）时插在它前面。TOML 其实允许之后显式声明父表
 * （v1.0.0「Table」节：defining a super-table afterward is ok），插在前面只是让父子读起来是一块、
 * 不把同名表拆成文件两头两段。旧写法 `[mcp_servers.concerto.http_headers]` 在、父表不在就是这种情形。
 */
function createPoint(lines, table) {
  const { code } = scanStrings(lines);
  const prefix = `${table}.`;
  for (let i = 0; i < code.length; i += 1) {
    const path = headerPathOf(code[i], lines[i]);
    if (path !== null && path.startsWith(prefix)) {
      // 紧贴在子表头上的注释属于子表：插入点提到注释块之前，否则新父表会插在注释与子表之间，
      // 那条注释看起来就成了新父表的注释。
      let at = i;
      while (at > 0 && /^\s*#/.test(lines[at - 1])) at -= 1;
      return at;
    }
  }
  return lines.length;
}

/**
 * 全文里所有「已经占住某个路径」的定义：点号键、内联表、标量、`[[数组表]]`。本模块只认 `[table]`
 * 表头，所以这些写法占住的路径都改不了。**只收集，不判定** —— 判定交给 `pathOccupied` 一个谓词。
 * 逐形态各写一条判据的写法永远漏下一种（上一版漏了 `[[…]]`，于是补了一份同名表头、写出重复定义）。
 */
function occupations(code, lines) {
  const found = [];
  let table = '';
  for (let i = 0; i < lines.length; i += 1) {
    const view = code[i] ?? '';
    const header = headerPathOf(view, lines[i]);
    if (header !== null) {
      table = header;
      continue;
    }
    const array = view.trim() === '' ? null : arrayPathOf(lines[i]);
    if (array !== null) {
      found.push({ path: array, form: '数组表', line: i + 1, text: lines[i], dotted: false });
      table = array;
      continue;
    }
    // 注释行常带 = 号，别把注释当赋值行（否则一条注释就能触发误拒）；字符串内容同理。
    const trimmed = view.trim();
    if (!trimmed || trimmed[0] === '#') continue;
    const m = ASSIGN.exec(lines[i]);
    if (!m) continue;
    const key = m[2].trim();
    const dotted = key.includes('.');
    found.push({
      path: table ? `${table}.${key}` : key,
      form: m[3].trim().startsWith('{') ? '内联表' : dotted ? '点号键' : '把表定义成标量',
      line: i + 1,
      text: lines[i],
      dotted,
    });
  }
  return found;
}

/**
 * 拒写边界（**唯一**判据）：请求的每张表，其路径树是否已被任何「非 `[table]` 表头」的写法占住 ——
 * 自身被定义成点号键/内联表/标量/`[[数组表]]`、字符串里的表头样式，或祖先链上某一层是这些写法
 * （中间不是表，目标表就无从声明），或目标表下的子树被点号键占了（TOML 里之后不能再显式声明那张表）。
 * 命中即拒写，边界外一律放行 —— 目标表里一句合法的 `env = { FOO = "1" }` 不算占住。
 * @returns {null | {form: string, line: number, text: string}}
 */
function pathOccupied(text, tables) {
  const wanted = (tables ?? []).map(String).filter(Boolean);
  if (wanted.length === 0) return null;
  const lines = String(text ?? '').split(/\r?\n/);
  const { code, strings } = scanStrings(lines);

  // 字符串内部出现目标表头样式：本模块分不清「真表头」和「描述文字」，判错一次就是把键写进
  // 字符串里（脚本还打印「已写入」）。与其它写法同一个出口 —— 拒写。
  for (const chunk of strings) {
    const at = chunk.text.split('\n');
    for (let j = 0; j < at.length; j += 1) {
      const path = tablePathOf(at[j]) ?? arrayPathOf(at[j]);
      if (path === null) continue;
      const related = wanted.some((t) => t === path || path.startsWith(`${t}.`) || t.startsWith(`${path}.`));
      if (related) return { form: '字符串内的表头', line: chunk.line + j, text: at[j].trim() };
    }
  }

  for (const occupied of occupations(code, lines)) {
    const related = wanted.some((t) => occupied.path === t
      // 祖先链上某一层被占：`mcp_servers = {…}` / `[[mcp_servers]]` 之后不能再声明 `[mcp_servers.concerto]`。
      || t.startsWith(`${occupied.path}.`)
      // 点号键把目标表下的子树占了：`mcp_servers.concerto.url = …` 已经隐式定义了那张表。
      || (occupied.dotted && occupied.path.startsWith(`${t}.`)));
    if (related) return { form: occupied.form, line: occupied.line, text: occupied.text.trim() };
  }
  return null;
}

// 拒写回执要带上命中行，人才找得到该删哪一行；但那一行往往正是凭据所在（点号键 / 内联表写 token
// 的常见形态就是 `Authorization = "Bearer …"`），原样打进日志等于把 token 明文落盘。
const SECRET_KEY = /authorization|api[-_]?key|secret|password|token/i;
const QUOTED = /(["'])(?:\\.|(?!\1).)*\1/g;

/**
 * 命中行脱敏：凭据类键的值、`Bearer …` 的值换成 `****`，其余值（`url` 之类）原样留着 ——
 * 用户要靠它认出是哪个 server、该删哪一行。
 */
function redactLine(text) {
  const line = String(text ?? '');
  return line.replace(QUOTED, (literal, quote, offset) => {
    const body = literal.slice(1, -1);
    if (/^Bearer\s/i.test(body)) return `${quote}Bearer ****${quote}`;
    const key = /([A-Za-z0-9_.-]+)\s*=\s*$/.exec(line.slice(0, offset));
    return key && SECRET_KEY.test(key[1]) ? `${quote}****${quote}` : literal;
  });
}

/**
 * 内联表第一层的键名（`{ a = 1, b = { c = 2 } }` → `a`、`b`）。按结构扫而不是正则硬切：
 * 键可以带引号，值里的 `=` `,` `{` 都在字符串里，正则切会切错、把值里的文字当成键。
 * @returns {string[]} 不是内联表就是空数组
 */
function inlineKeys(raw) {
  const text = String(raw ?? '');
  const keys = [];
  let depth = 0;
  let quote = '';
  let token = '';
  let state = 'pre'; // pre | key | value
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (state === 'pre') {
      if (ch === '{') {
        depth = 1;
        state = 'key';
        continue;
      }
      if (ch === ' ' || ch === '\t') continue;
      return keys;
    }
    if (state === 'key') {
      if (ch === '"' || ch === "'") {
        const end = text.indexOf(ch, i + 1);
        if (end < 0) return keys;
        token += text.slice(i + 1, end);
        i = end;
        continue;
      }
      if (ch === '=') {
        const key = token.trim();
        if (key) keys.push(key);
        token = '';
        state = 'value';
        continue;
      }
      if (ch === '}') return keys; // `{}` 或坏写法（缺 `=`）
      token += ch;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth += 1;
      continue;
    }
    if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) return keys;
      continue;
    }
    if (ch === ',' && depth === 1) {
      token = '';
      state = 'key';
    }
  }
  return keys;
}

/**
 * `prefixes` 之下（含该表内**内联表**里的键：`http_headers = { Authorization = … }`）的全部键定义。
 * CLI 用两件事：① 换了 token 口径后提示「旧键还在，本工具不删键」；② 明文 token 落在内联表这种
 * 改不了的形态里就拒写 —— 两个判据都要看「表 + 内联子树」，不能只认 `[table]` 表头形态。
 * 内联子键和外层键**同一套前缀口径**：只有外层键本身在 `prefixes` 之下才收它的子键，否则别的
 * server（`[mcp_servers.other]` 内联 `http_headers = { Authorization = … }`）会被认成本表凭据。
 * @returns {{path: string, table: string, key: string, line: number, inline: boolean}[]}
 */
export function keysUnder(text, prefixes) {
  const list = (prefixes ?? []).map(String).filter(Boolean);
  if (list.length === 0) return [];
  const lines = String(text ?? '').split(/\r?\n/);
  const { code } = scanStrings(lines);
  const under = (path) => list.some((t) => path === t || path.startsWith(`${t}.`));
  const out = [];
  let table = '';
  for (let i = 0; i < lines.length; i += 1) {
    const view = code[i] ?? '';
    const header = headerPathOf(view, lines[i]);
    if (header !== null) {
      table = header;
      continue;
    }
    const array = view.trim() === '' ? null : arrayPathOf(lines[i]);
    if (array !== null) {
      table = array;
      continue;
    }
    const trimmed = view.trim();
    if (!trimmed || trimmed[0] === '#') continue;
    const m = ASSIGN.exec(lines[i]);
    if (!m) continue;
    const key = m[2].trim();
    const full = table ? `${table}.${key}` : key;
    if (!under(full)) continue;
    out.push({ path: full, table, key, line: i + 1, inline: false });
    const value = m[3].trim();
    if (!value.startsWith('{')) continue;
    for (const inner of inlineKeys(value)) {
      out.push({ path: `${full}.${inner}`, table: full, key: inner, line: i + 1, inline: true });
    }
  }
  return out;
}

/**
 * 对全文做 UPSERT。
 * @param {string} text 现有 config.toml（不存在时传空串）
 * @param {{table: string, key: string, value: string}[]} entries value 是**已渲染**的 TOML 字面量
 * @param {{force?: boolean}} [opts]
 * @returns {{text: string, changed: boolean, added: object[], updated: object[], conflicts: object[], createdTables: string[]}}
 */
export function applyEntries(text, entries, { force = false } = {}) {
  const source = typeof text === 'string' ? text : '';
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.length ? source.split(/\r?\n/) : [];
  if (lines.length && lines[lines.length - 1] === '') lines.pop();

  const added = [];
  const updated = [];
  const conflicts = [];
  const createdTables = [];

  const groups = new Map();
  for (const entry of entries ?? []) {
    const table = String(entry?.table ?? '');
    const key = String(entry?.key ?? '');
    if (!table || !key) continue;
    if (!groups.has(table)) groups.set(table, []);
    groups.get(table).push({ key, value: String(entry.value) });
  }

  const unsafe = pathOccupied(source, [...groups.keys()]);
  if (unsafe) {
    throw new Error(`检测到${unsafe.form}（第 ${unsafe.line} 行：${redactLine(unsafe.text)}），本工具只支持 [table] + k = v，请手改`);
  }

  for (const [table, pairs] of groups) {
    if (!locate(lines, table)) {
      createdTables.push(table);
      const block = [`[${table}]`, ...pairs.map((pair) => `${pair.key} = ${pair.value}`)];
      for (const pair of pairs) added.push({ table, key: pair.key, value: pair.value });
      const at = createPoint(lines, table);
      if (at < lines.length) {
        // 插在子表前：前后各留一个空行，别和相邻块贴死。
        if (at > 0 && lines[at - 1].trim() !== '') block.unshift('');
        block.push('');
        lines.splice(at, 0, ...block);
      } else {
        if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('');
        lines.push(...block);
      }
      continue;
    }
    for (const pair of pairs) {
      // 每插一个键都要重算范围：表内行号已经变了。
      const range = locate(lines, table);
      const found = findKey(lines, range, pair.key);
      // 这个键的值是多行字符串：整行改写会把值尾巴（`"""` 收尾、正文）留在原地变残句 —— 拒写。
      if (found && range.crosses[found.index]) {
        throw new Error(`[${table}] ${pair.key} 的值跨行（第 ${found.index + 1} 行是多行字符串），本工具只改单行值，请手改`);
      }
      if (!found) {
        lines.splice(insertPoint(lines, range), 0, `${pair.key} = ${pair.value}`);
        added.push({ table, key: pair.key, value: pair.value });
        continue;
      }
      const from = splitComment(found.value).value.trim();
      if (normalizeValue(found.value) === normalizeValue(pair.value)) continue;
      if (!force) {
        conflicts.push({ table, key: pair.key, from, to: pair.value });
        continue;
      }
      const m = KEY.exec(lines[found.index]);
      const { comment } = splitComment(m[4]);
      lines[found.index] = `${m[1]}${m[2]}${pair.key}${m[2]} = ${pair.value}${comment ? ` ${comment}` : ''}`;
      updated.push({ table, key: pair.key, from, to: pair.value });
    }
  }

  const changed = added.length + updated.length > 0;
  return {
    text: changed ? lines.join(eol) + eol : source,
    changed,
    added,
    updated,
    conflicts,
    createdTables,
  };
}

/** 自检：`node lib/codex-config-toml.js` 打印四条用例结果（无框架，失败即非零退出）。 */
function demo() {
  const ok = (name, cond, detail = '') => {
    console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${detail ? ` —— ${detail}` : ''}`);
    if (!cond) process.exitCode = 1;
  };

  const entries = [
    { table: 'mcp_servers.concerto', key: 'url', value: '"http://127.0.0.1:18777/mcp"' },
    { table: 'mcp_servers.concerto', key: 'startup_timeout_sec', value: '30' },
    { table: 'mcp_servers.concerto', key: 'default_tools_approval_mode', value: '"auto"' },
    { table: 'mcp_servers.concerto', key: 'bearer_token_env_var', value: '"CONCERTO_HUB_TOKEN"' },
  ];

  const created = applyEntries('', entries);
  ok('新建表：四个键按顺序落进 [mcp_servers.concerto]', created.added.length === 4 && created.text.includes('[mcp_servers.concerto]'));

  const again = applyEntries(created.text, entries);
  ok('同值幂等：零改动且原文原样返回', !again.changed && again.text === created.text);

  const clash = applyEntries(created.text, [{ table: 'mcp_servers.concerto', key: 'url', value: '"http://other/mcp"' }]);
  const forced = applyEntries(created.text, [{ table: 'mcp_servers.concerto', key: 'url', value: '"http://other/mcp"' }], { force: true });
  ok('值冲突：不给 force 只报冲突，给 force 才覆盖',
    clash.conflicts.length === 1 && !clash.changed && forced.updated.length === 1 && forced.text.includes('http://other/mcp'));

  const other = ['# 注释要留着', '[mcp_servers.fastsh]', "command = 'x'", '', '[mcp_servers.other]', 'url = "y"'].join('\r\n') + '\r\n';
  const appended = applyEntries(other, entries);
  ok('CRLF + 别的 server 原样不动，新表补在末尾',
    appended.text.startsWith('# 注释要留着\r\n[mcp_servers.fastsh]') && appended.text.includes('[mcp_servers.other]\r\nurl = "y"') && !appended.text.includes('\n\n\n'));

  let trapped = false;
  try { applyEntries('note = """\n[mcp_servers.concerto]\n"""\n', entries); } catch { trapped = true; }
  ok('多行字符串里出现目标表头：拒写（不把键写进字符串）', trapped);

  const envInTable = '[mcp_servers.concerto]\nurl = "http://127.0.0.1:18777/mcp"\nenv = { FOO = "1" }\n';
  ok('目标表内的无关内联表照样放行', applyEntries(envInTable, entries).text.includes('env = { FOO = "1" }'));

  let arrayTrapped = false;
  try { applyEntries('[[mcp_servers.concerto]]\nurl = "x"\n', entries); } catch { arrayTrapped = true; }
  ok('数组表 [[mcp_servers.concerto]]：拒写（不再补一份同名表头）', arrayTrapped);

  let ancestorTrapped = false;
  try { applyEntries('mcp_servers = { concerto = { url = "x" } }\n', entries); } catch { ancestorTrapped = true; }
  ok('祖先被内联表占住：拒写', ancestorTrapped);

  // 拒写回执要指出是哪一行，但那一行可能就是明文 token —— 回执进日志，凭据不能跟着进。
  const leak = (text) => {
    try { applyEntries(text, entries); return ''; } catch (error) { return String(error.message); }
  };
  const dotted = leak('mcp_servers.concerto.http_headers.Authorization = "Bearer sk-live-SECRET123"\n');
  const inline = leak('[mcp_servers]\nconcerto = { url = "http://x/mcp", http_headers = { Authorization = "Bearer sk-live-SECRET456" } }\n');
  ok('拒写回执脱敏：两种形态都不把明文 token 打进日志',
    !dotted.includes('SECRET123') && !inline.includes('SECRET456')
      && dotted.includes('mcp_servers.concerto.http_headers') && inline.includes('http://x/mcp'),
    `${dotted} | ${inline}`);
}

// 被 `node --test` 当测试目标跑时不打印自检（元选项只在 execArgv 里，见 lib/coordinate-home.js）。
const underTestRunner = process.execArgv.some((arg) => /^--test/.test(String(arg)));
if (!underTestRunner && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) demo();
