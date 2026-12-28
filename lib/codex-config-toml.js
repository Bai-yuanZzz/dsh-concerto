/**
 * codex-config-toml —— `~/.codex/config.toml` 的最小行级 UPSERT（#386）。
 *
 * 只增/改调用方声明的那几张表的几个键，其余每行（注释、键序、别的 server、CRLF）逐字保留：
 * 整文件 parse→stringify 会重排并丢注释，而这是用户自己手维护的全局配置。
 *
 * 语义：同值 = 零写入（原文原样返回）；值不同 = 冲突（`force` 才覆盖）；表不存在 = 补在
 * 已有子表之前（没有子表就补在文件末尾 —— TOML 不许在子表之后再显式声明父表）。
 * 没有「删键」能力 —— 删由人来删，本模块不猜哪些行该消失。
 */

import { pathToFileURL } from 'node:url';

const HEADER = /^\s*\[([^[\]]+)\]\s*(?:#.*)?$/;
const ARRAY_HEADER = /^\s*\[\[/;
// 键的引号两种都认（`'url'` 是合法 TOML）：只认 `"` 时 `'url'` 认不出，会被判成「缺这个键」再追加一条
// 同名键 —— 同一张表里定义两次，整份 config.toml 变非法（Codex 连别的 server 一起读不出）。
const KEY = /^(\s*)(["']?)([A-Za-z0-9_.-]+)\2\s*=\s*(.*)$/;
// 宽松的赋值行：键可带引号、可带点（点号键），值随便 —— 只用来识别「改写不安全」的写法。
const ASSIGN = /^\s*(['"]?)([^=]+?)\1\s*=\s*(.*)$/;

/** `[mcp_servers."concerto"]` → `mcp_servers.concerto`；非表头返回 null。 */
export function tablePathOf(line) {
  const m = HEADER.exec(String(line));
  if (!m) return null;
  return m[1]
    .split('.')
    .map((part) => part.trim().replace(/^["']|["']$/g, '').trim())
    .filter(Boolean)
    .join('.');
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

/** 把 `值 # 注释` 拆成值与注释（引号里的 # 不算注释）。 */
function splitComment(raw) {
  const text = String(raw ?? '');
  const first = text.trimStart()[0];
  if (first === '"' || first === "'") {
    const offset = text.indexOf(first);
    const end = text.indexOf(first, offset + 1);
    if (end > 0) return { value: text.slice(0, end + 1), comment: text.slice(end + 1).trim() };
  }
  const hash = text.indexOf('#');
  if (hash < 0) return { value: text, comment: '' };
  return { value: text.slice(0, hash).trimEnd(), comment: text.slice(hash).trim() };
}

function findKey(lines, range, key) {
  for (let i = range.start + 1; i < range.end; i += 1) {
    const m = KEY.exec(lines[i]);
    if (m && m[3] === key) return { index: i, value: m[4] };
  }
  return null;
}

function locate(lines, table) {
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (ARRAY_HEADER.test(line)) {
      if (start >= 0) return { start, end: i };
      continue;
    }
    const path = tablePathOf(line);
    if (path === null) continue;
    if (start >= 0) return { start, end: i };
    if (path === table) start = i;
  }
  return start >= 0 ? { start, end: lines.length } : null;
}

/** 表内追加位置：最后一个非空行之后（表尾注释仍归本表）。 */
function insertPoint(lines, range) {
  for (let i = range.end - 1; i > range.start; i -= 1) {
    if (lines[i].trim() !== '') return i + 1;
  }
  return range.start + 1;
}

/**
 * 新建表的插入位置：已存在**子表**（`[table.xxx]`）时必须插在它前面 —— 子表已经隐式定义了父表，
 * 之后再显式声明父表是非法 TOML。旧写法 `[mcp_servers.concerto.http_headers]` 在、父表不在就是这种情形。
 */
function createPoint(lines, table) {
  const prefix = `${table}.`;
  for (let i = 0; i < lines.length; i += 1) {
    const path = tablePathOf(lines[i]);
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
 * 找出行级编辑器改不安全的合法 TOML：点号键 `mcp_servers.concerto.url = …`、内联表
 * `[mcp_servers] concerto = { … }`、以及把本次要写的表定义成标量。它们的共同点是被改的路径已经
 * 被另一种写法占住，而本模块只认 `[table]` 表头 —— 认不出就会再新建一份同义表，写出重复定义
 * （用户整份 config.toml 变非法，Codex 侧所有 server 一起失效）。边界外一律拒写，不靠「没找到表头
 * 就新建一份」兜。与本次要写的表无关的同类写法（别的 server 的 `env = { … }`）照旧放行。
 * @returns {null | {form: string, line: number, text: string}}
 */
function unsafeForm(text, tables) {
  const wanted = (tables ?? []).map(String).filter(Boolean);
  if (wanted.length === 0) return null;
  const lines = String(text ?? '').split(/\r?\n/);
  let table = '';
  for (let i = 0; i < lines.length; i += 1) {
    const headerPath = tablePathOf(lines[i]);
    if (headerPath !== null) {
      table = headerPath;
      continue;
    }
    // 注释行常带 = 号，别把注释当赋值行（否则一条注释就能触发误拒）。
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed[0] === "#") continue;
    const m = ASSIGN.exec(lines[i]);
    if (!m) continue;
    const key = m[2].trim();
    const full = table ? `${table}.${key}` : key;
    const inline = m[3].trim().startsWith('{');
    const dotted = key.includes('.');
    if (!inline && !dotted && !wanted.includes(full)) continue;
    const related = wanted.some((t) => t === full || full.startsWith(`${t}.`) || t.startsWith(`${full}.`));
    if (!related) continue;
    return {
      form: inline ? '内联表' : dotted ? '点号键' : '把表定义成标量',
      line: i + 1,
      text: lines[i].trim(),
    };
  }
  return null;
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

  const unsafe = unsafeForm(source, [...groups.keys()]);
  if (unsafe) {
    throw new Error(`检测到${unsafe.form}（第 ${unsafe.line} 行：${unsafe.text}），本工具只支持 [table] + k = v，请手改`);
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
}

// 被 `node --test` 当测试目标跑时不打印自检（元选项只在 execArgv 里，见 lib/coordinate-home.js）。
const underTestRunner = process.execArgv.some((arg) => /^--test/.test(String(arg)));
if (!underTestRunner && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) demo();
