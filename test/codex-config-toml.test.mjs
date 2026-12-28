import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyEntries, keysUnder } from '../lib/codex-config-toml.js';

const SCRIPT = fileURLToPath(new URL('../scripts/concerto-codex-config.mjs', import.meta.url));

const ENTRIES = [
  { table: 'mcp_servers.concerto', key: 'url', value: '"http://127.0.0.1:18777/mcp"' },
  { table: 'mcp_servers.concerto', key: 'startup_timeout_sec', value: '30' },
  { table: 'mcp_servers.concerto', key: 'default_tools_approval_mode', value: '"auto"' },
  { table: 'mcp_servers.concerto', key: 'bearer_token_env_var', value: '"CONCERTO_HUB_TOKEN"' },
];

test('新建表：空文件按调用方键序写出 [mcp_servers.concerto]', () => {
  const plan = applyEntries('', ENTRIES);
  assert.equal(plan.changed, true);
  assert.deepEqual(plan.createdTables, ['mcp_servers.concerto']);
  assert.equal(
    plan.text,
    '[mcp_servers.concerto]\n'
      + 'url = "http://127.0.0.1:18777/mcp"\n'
      + 'startup_timeout_sec = 30\n'
      + 'default_tools_approval_mode = "auto"\n'
      + 'bearer_token_env_var = "CONCERTO_HUB_TOKEN"\n',
  );
});

test('幂等：同值零写入，原文逐字返回（注释 / 别的 server / CRLF 都不动）', () => {
  const source = ['# 手写注释', '[mcp_servers.fastsh]', "command = 'x'", '', '[mcp_servers.other]', 'url = "y"'].join('\r\n') + '\r\n';
  const first = applyEntries(source, ENTRIES);
  assert.equal(first.changed, true);
  assert.ok(first.text.startsWith("# 手写注释\r\n[mcp_servers.fastsh]\r\ncommand = 'x'\r\n"), 'CRLF 段被改写');
  assert.ok(first.text.includes('[mcp_servers.other]\r\nurl = "y"\r\n'), '别的 server 被动过');
  assert.ok(!/[^\r]\n/.test(first.text), 'CRLF 文件里混进了裸 LF');

  const second = applyEntries(first.text, ENTRIES);
  assert.equal(second.changed, false);
  assert.equal(second.text, first.text, '同值重跑改了字节');
});

test('值冲突：不给 force 只报冲突不动文件；给 force 覆盖且保留行尾注释', () => {
  const source = '[mcp_servers.concerto]\n'
    + 'url = "http://old/mcp"  # 旧地址\n'
    + 'startup_timeout_sec = 30\n'
    + 'default_tools_approval_mode = "auto"\n'
    + 'bearer_token_env_var = "CONCERTO_HUB_TOKEN"\n';
  const blocked = applyEntries(source, ENTRIES);
  assert.equal(blocked.changed, false);
  assert.equal(blocked.text, source);
  assert.deepEqual(blocked.conflicts.map((c) => c.key), ['url']);
  assert.equal(blocked.conflicts[0].from, '"http://old/mcp"');

  const forced = applyEntries(source, ENTRIES, { force: true });
  assert.equal(forced.changed, true);
  assert.match(forced.text, /url = "http:\/\/127\.0\.0\.1:18777\/mcp" +# 旧地址/, forced.text);
  assert.equal(forced.conflicts.length, 0);
});

test('表头变体（引号 / 空格）认作同一张表，不重复建表', () => {
  const source = '[ mcp_servers . "concerto" ]\nurl = "http://127.0.0.1:18777/mcp"\n';
  const plan = applyEntries(source, ENTRIES);
  assert.deepEqual(plan.createdTables, []);
  assert.equal(plan.text.split('mcp_servers').length - 1, 1, '重复建了表');
  assert.ok(plan.text.includes('startup_timeout_sec = 30'));
});

test('CLI（真实进程）：写盘 → already configured → 冲突拒写 → --force 覆盖 → token 脱敏', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-config-'));
  const file = join(dir, 'config.toml');
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, '--file', file, ...args], { encoding: 'utf8' });

  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /已写入/);
  const written = readFileSync(file, 'utf8');
  assert.match(written, /\[mcp_servers\.concerto\]\nurl = "http:\/\/127\.0\.0\.1:18777\/mcp"/);
  assert.match(written, /bearer_token_env_var = "CONCERTO_HUB_TOKEN"/);

  const second = run();
  assert.equal(second.status, 0);
  assert.match(second.stdout, /already configured/);
  assert.equal(readFileSync(file, 'utf8'), written, 'already configured 却写了盘');
  // 建议命令要能真跑：`--approvals-reviewer` 在 codex-cli 0.180.0-alpha.5.1 上不存在（报 unexpected argument）。
  assert.match(second.stdout, /--approve-for-me/, 'next-steps 的建议命令没带真实存在的旗标');
  assert.ok(!second.stdout.includes('--approvals-reviewer'), `next-steps 又出现不存在的旗标：${second.stdout}`);

  const blocked = run('--url', 'http://127.0.0.1:19999/mcp');
  assert.equal(blocked.status, 1);
  assert.match(blocked.stdout, /--force/);
  assert.equal(readFileSync(file, 'utf8'), written, '冲突时仍写了盘');

  const forced = run('--url', 'http://127.0.0.1:19999/mcp', '--force');
  assert.equal(forced.status, 0, forced.stderr);
  assert.match(readFileSync(file, 'utf8'), /19999/);

  const dry = run('--url', 'http://127.0.0.1:19999/mcp', '--token', 'sk-secret-value', '--dry');
  assert.equal(dry.status, 0);
  assert.ok(!dry.stdout.includes('sk-secret-value'), `token 明文进了日志：${dry.stdout}`);
  assert.match(dry.stdout, /Bearer \*\*\*\*/);

  // token 里带 `"`：脱敏只吃到下一个双引号时，尾段会明文进日志。
  const quoteToken = run('--url', 'http://127.0.0.1:19999/mcp', '--token', 'a"b c', '--dry');
  assert.equal(quoteToken.status, 0, quoteToken.stderr);
  assert.ok(!quoteToken.stdout.includes('b c'), `token 尾段明文进日志：${quoteToken.stdout}`);
  assert.match(quoteToken.stdout, /Bearer \*\*\*\*/);
  assert.ok(!readFileSync(file, 'utf8').includes('Authorization'), '--dry 写了盘');

  const badMode = run('--approval-mode', 'never');
  assert.equal(badMode.status, 1, '非法 --approval-mode 应被拒');
});

test('父表缺失、旧写法子表在：新表插在子表之前（TOML 允许之后显式声明父表，插在前面只是让父子挨着）', () => {
  const source = '[mcp_servers.concerto.http_headers]\nAuthorization = "Bearer old"\n';
  const plan = applyEntries(source, ENTRIES);
  assert.equal(plan.changed, true);
  const parent = plan.text.indexOf('[mcp_servers.concerto]\n');
  const child = plan.text.indexOf('[mcp_servers.concerto.http_headers]');
  assert.ok(parent >= 0 && parent < child, `父表不在子表之前：\n${plan.text}`);
  assert.ok(plan.text.startsWith('[mcp_servers.concerto]\n'), `父表没落在最前：\n${plan.text}`);
  assert.match(plan.text, /\n\n\[mcp_servers\.concerto\.http_headers\]/, '父表块与子表头之间没有空行');
  assert.ok(plan.text.endsWith('Authorization = "Bearer old"\n'), '旧子表内容被动过');
});

test('CLI（真实进程）：旗标缺值当场非零退出，既不写盘也不回落全局配置', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-config-'));
  const file = join(dir, 'config.toml');

  // --token 末尾缺值：曾经写出字面 `Bearer undefined` 且 exit 0（日志里还被 mask() 打成 Bearer ****）。
  const noToken = spawnSync(process.execPath, [SCRIPT, '--file', file, '--token'], { encoding: 'utf8' });
  assert.equal(noToken.status, 1, `--token 缺值应当非零退出，实际 ${noToken.status}：${noToken.stdout}`);
  assert.match(noToken.stderr, /--token 缺少取值/);
  assert.equal(existsSync(file), false, '--token 缺值仍写了盘');

  // --file 末尾缺值：曾经静默回落到 $CODEX_HOME/config.toml，等于偷偷改用户的全局配置。
  const noFile = spawnSync(process.execPath, [SCRIPT, '--dry', '--file'], { encoding: 'utf8', cwd: dir });
  assert.equal(noFile.status, 1, `--file 缺值应当非零退出，实际 ${noFile.status}`);
  assert.match(noFile.stderr, /--file 缺少取值/);
  assert.equal(existsSync(join(dir, 'config.toml')), false, '--file 缺值回落到了默认路径');
});

test('旧键探测：键名里的正则元字符不当通配、也不抛异常（a.b*c / a(b），内联子树里的键也算', () => {
  // 曾经把 key 插进 `new RegExp(\`^\\s*"?'?${key}…\`)`：`.` `*` 成了元字符，`(` 直接抛 SyntaxError。
  const keysOf = (text) => keysUnder(text, ['t']).map((entry) => entry.key);
  assert.deepEqual(keysOf('[t]\na.b*c = 1\n'), ['a.b*c']);
  assert.deepEqual(keysOf('[t]\n"a.b*c" = 1\n'), ['a.b*c']);
  assert.deepEqual(keysOf('[t]\naxbc = 1\n'), ['axbc'], '`.` 被当成通配');
  assert.deepEqual(keysOf('[t]\na.b = 1\n'), ['a.b'], '`*` 被当成「零个或多个」');
  assert.deepEqual(keysOf("[t]\n'a.b*c'=1\n"), ['a.b*c']);
  assert.deepEqual(keysOf('[t]\na(b = 1\n'), ['a(b']);
  assert.doesNotThrow(() => keysOf('[t]\nwhatever = 1\n'));

  // 真实两个键名的形态不变
  assert.deepEqual(keysOf('[t]\nAuthorization = "Bearer x"\n'), ['Authorization']);
  assert.deepEqual(keysOf('[t]\nAuthorizationExtra = 1\n'), ['AuthorizationExtra']);
  assert.deepEqual(keysOf("[t]\n'bearer_token_env_var' = 'X'\n"), ['bearer_token_env_var']);

  // 父表内联写 http_headers：键在「内联子树」里，路径要对上那张子表（换口径提示靠这个）。
  const inline = keysUnder('[mcp_servers.concerto]\nhttp_headers = { Authorization = "Bearer x" }\n', ['mcp_servers.concerto']);
  assert.deepEqual(inline.map((entry) => [entry.path, entry.inline]), [
    ['mcp_servers.concerto.http_headers', false],
    ['mcp_servers.concerto.http_headers.Authorization', true],
  ]);

  // 范围之外的表不返回（`[t2]` 不是 `[t]` 的子树）。
  assert.deepEqual(keysUnder('[t2]\nAuthorization = "x"\n', ['t']), []);
});

test('单引号键（合法 TOML）算已有键：不追加同义键，--force 原地改写且保留引号风格', () => {
  const source = '[mcp_servers.concerto]\n' + "'url' = \"http://127.0.0.1:18777/mcp\"\n";
  const plan = applyEntries(source, ENTRIES);
  assert.deepEqual(plan.createdTables, []);
  assert.equal((plan.text.match(/^\s*'?url'?\s*=/gm) || []).length, 1, `url 定义了两次（非法 TOML）：\n${plan.text}`);
  assert.ok(plan.text.includes('startup_timeout_sec = 30'));

  const forced = applyEntries(source, [{ table: 'mcp_servers.concerto', key: 'url', value: '"http://127.0.0.1:19999/mcp"' }], { force: true });
  assert.equal((forced.text.match(/^\s*'?url'?\s*=/gm) || []).length, 1, `--force 覆盖又加了一条：\n${forced.text}`);
  assert.match(forced.text, /^'url' = "http:\/\/127\.0\.0\.1:19999\/mcp"$/m);
});

test('紧贴在子表头上的注释跟着子表走：新父表插在注释之前，注释不过继给它', () => {
  const source = '# 旧的手配写法，准备弃用\n[mcp_servers.concerto.http_headers]\nAuthorization = "Bearer old"\n';
  const plan = applyEntries(source, ENTRIES);
  assert.ok(plan.text.startsWith('[mcp_servers.concerto]\n'), `注释被过继给新父表：\n${plan.text}`);
  assert.ok(
    plan.text.includes('\n# 旧的手配写法，准备弃用\n[mcp_servers.concerto.http_headers]\n'),
    `注释不再紧贴原子表：\n${plan.text}`,
  );
});

test('认不出但合法的写法一律拒写：点号键 / 内联表 / 把表写成标量（否则会追加重复定义）', () => {
  const dot = 'mcp_servers.concerto.url = "http://127.0.0.1:18777/mcp"\n';
  assert.throws(() => applyEntries(dot, ENTRIES), /检测到点号键/);

  const inline = '[mcp_servers]\nconcerto = { url = "http://127.0.0.1:18777/mcp" }\n';
  assert.throws(() => applyEntries(inline, ENTRIES), /检测到内联表/);

  const scalar = '[mcp_servers]\nconcerto = 1\n';
  assert.throws(() => applyEntries(scalar, ENTRIES), /把表定义成标量/);

  // 注释里出现点号路径不能触发误拒（注释行常带 = 号）。
  const commented = '[mcp_servers.concerto]\n# mcp_servers.concerto.url = "旧地址"\nurl = "http://127.0.0.1:18777/mcp"\n';
  assert.doesNotThrow(() => applyEntries(commented, ENTRIES));

  // 边界不能过宽：与本次要写的表无关的同类写法照旧放行。
  const unrelated = '[mcp_servers.fastsh]\ncommand = \'x\'\nenv = { A = "1" }\n';
  assert.equal(applyEntries(unrelated, ENTRIES).createdTables.length, 1, '无关的内联表被误拒');
});

test('拒写回执带命中行与行号，但不带明文 token（点号键 / 内联表两种形态）', () => {
  const seeds = [
    'mcp_servers.concerto.http_headers.Authorization = "Bearer sk-live-SECRET123"\n',
    '[mcp_servers]\nconcerto = { url = "http://127.0.0.1:18777/mcp", http_headers = { Authorization = "Bearer sk-live-SECRET456" } }\n',
  ];
  const refused = seeds.map((seed) => {
    try { applyEntries(seed, ENTRIES); return ''; } catch (error) { return String(error.message); }
  });
  refused.forEach((message, i) => {
    assert.ok(message, `应当拒写：${seeds[i]}`);
    assert.ok(!message.includes('sk-live-SECRET'), `回执把明文 token 打进日志：${message}`);
    assert.match(message, /Bearer \*\*\*\*/, message);
    assert.match(message, /第 \d+ 行/, '回执没给行号，人找不到该删哪行');
  });
  // 不整行打码：认得出是哪个 server、该删哪一行，用户才敢动手。
  assert.match(refused[1], /http:\/\/127\.0\.0\.1:18777\/mcp/, '把整行都打码了，认不出该删哪行');
});

test('CLI（真实进程）：单引号键文件写得进且只留一份；点号键 / 内联表拒写且文件字节不变', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-config-'));
  const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

  const quoted = join(dir, 'quoted.toml');
  writeFileSync(quoted, '[mcp_servers.concerto]\n' + "'url' = \"http://127.0.0.1:18777/mcp\"\n");
  const ok = spawnSync(process.execPath, [SCRIPT, '--file', quoted], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  const written = readFileSync(quoted, 'utf8');
  assert.equal((written.match(/^\s*'?url'?\s*=/gm) || []).length, 1, `url 写了两次：\n${written}`);
  assert.match(written, /^'url' = "http:\/\/127\.0\.0\.1:18777\/mcp"$/m, '改了引号风格');
  assert.match(written, /startup_timeout_sec = 30/);

  for (const [name, seed, form] of [
    ['dot', 'mcp_servers.concerto.url = "http://127.0.0.1:18777/mcp"\n', /检测到点号键/],
    ['inline', '[mcp_servers]\nconcerto = { url = "http://127.0.0.1:18777/mcp" }\n', /检测到内联表/],
    // 命中行常常就是凭据所在：回执进日志，明文 token 不能跟着进。
    ['dot-token', 'mcp_servers.concerto.http_headers.Authorization = "Bearer sk-live-SECRET123"\n', /检测到点号键/],
    ['inline-token', '[mcp_servers]\nconcerto = { url = "http://127.0.0.1:18777/mcp", http_headers = { Authorization = "Bearer sk-live-SECRET456" } }\n', /检测到内联表/],
  ]) {
    const file = join(dir, `${name}.toml`);
    writeFileSync(file, seed);
    const before = sha(file);
    const refused = spawnSync(process.execPath, [SCRIPT, '--file', file], { encoding: 'utf8' });
    assert.notEqual(refused.status, 0, `${name} 形态应当拒写：${refused.stdout}`);
    assert.match(refused.stderr, form, refused.stderr);
    assert.match(refused.stderr, /本工具只支持 \[table\] \+ k = v/, refused.stderr);
    assert.ok(!refused.stderr.includes('sk-live-'), `${name} 把明文 token 打进 stderr：${refused.stderr}`);
    assert.equal(sha(file), before, `${name} 形态被改写了`);
  }
});

test('CLI（真实进程）：换 token 口径时提示旧键仍在（不静默留下两处并存）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-config-'));
  const file = join(dir, 'config.toml');
  const seeded = spawnSync(process.execPath, [SCRIPT, '--file', file], { encoding: 'utf8' });
  assert.equal(seeded.status, 0, seeded.stderr);

  const switched = spawnSync(process.execPath, [SCRIPT, '--file', file, '--token', 'sk-literal', '--force'], { encoding: 'utf8' });
  assert.equal(switched.status, 0, switched.stderr);
  assert.match(switched.stdout, /提示：\[mcp_servers\.concerto\] 里仍有 bearer_token_env_var/, switched.stdout);
  assert.match(readFileSync(file, 'utf8'), /Authorization = "Bearer sk-literal"/);
});

test('CLI（真实进程）：多行字符串里的目标表头是陷阱 —— 拒写、字节不变、stderr 说「字符串内」', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-config-'));
  const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

  for (const [name, seed] of [
    ['basic', 'note = """\n[mcp_servers.concerto]\n"""\n'],
    ['literal', "note = '''\n[mcp_servers.concerto]\n'''\n"],
  ]) {
    const file = join(dir, `${name}.toml`);
    writeFileSync(file, seed);
    const before = sha(file);
    const refused = spawnSync(process.execPath, [SCRIPT, '--file', file], { encoding: 'utf8' });
    assert.notEqual(refused.status, 0, `${name} 陷阱被当真表头，键写进了字符串：${refused.stdout}`);
    assert.match(refused.stderr, /字符串内/, refused.stderr);
    assert.equal(sha(file), before, `${name} 陷阱文件被改写`);
  }
});

test('多行字符串不吞后续表头：真实表照样认得出，键落在表里、字符串原样', () => {
  const source = '[mcp_servers.other]\nnote = """\n随便\n"""\n\n[mcp_servers.concerto]\nurl = "http://127.0.0.1:18777/mcp"\n';
  const plan = applyEntries(source, ENTRIES);
  assert.deepEqual(plan.createdTables, []);
  assert.equal((plan.text.match(/^\[mcp_servers\.concerto\]$/gm) || []).length, 1, `重复建表：\n${plan.text}`);
  assert.ok(plan.text.includes('note = """\n随便\n"""'), '字符串内容被动过');
  assert.ok(plan.text.includes('startup_timeout_sec = 30'));
  assert.ok(!plan.text.includes('"""\nstartup_timeout_sec'), '键写进了字符串里');
});

test('多行字符串的收尾行带注释不算表尾注释：键插在字符串之后，且第二遍幂等', () => {
  // `"""  # done` 的代码视图只剩 `  # done`，与普通表尾注释一模一样：曾经被跳过，两个键插进
  // `abc` 与 `"""` 之间 —— 键被吞成字符串内容、表实际一条都没写上，脚本还打印「已写入」，
  // 且每跑一遍再追加一遍。
  const source = '[mcp_servers.concerto]\nnote = """\nabc\n"""  # done\n';
  const plan = applyEntries(source, ENTRIES);
  assert.deepEqual(plan.createdTables, []);
  assert.ok(
    plan.text.includes('"""  # done\nurl = "http://127.0.0.1:18777/mcp"'),
    `键写进了字符串里：\n${plan.text}`,
  );
  assert.equal((plan.text.match(/^url = /gm) || []).length, 1, `多写了一遍键：\n${plan.text}`);
  const again = applyEntries(plan.text, ENTRIES);
  assert.equal(again.changed, false, `第二遍又追加了一遍（幂等破裂）：\n${again.text}`);
});

test('基本字符串里的 \\" 不算收尾引号：不假 already configured、force 不写出非法 TOML', () => {
  const seed = '[mcp_servers.concerto.http_headers]\nAuthorization = "Bearer a\\"b"\n';
  const entry = (token) => [{
    table: 'mcp_servers.concerto.http_headers',
    key: 'Authorization',
    value: JSON.stringify(`Bearer ${token}`),
  }];
  assert.equal(applyEntries(seed, entry('a"b')).changed, false, '同值应当零写入');

  const other = applyEntries(seed, entry('a"c'));
  assert.equal(other.changed, false);
  assert.equal(other.conflicts.length, 1, '两个不同 token 都被截成 `Bearer a\\`，判成同值');

  const forced = applyEntries(seed, entry('c'), { force: true });
  assert.equal(
    forced.text,
    '[mcp_servers.concerto.http_headers]\nAuthorization = "Bearer c"\n',
    `覆盖后把旧值尾段当注释接了回去：\n${forced.text}`,
  );
});

test('键的值本身是多行字符串：拒写（整行改写会把 `"""` 收尾留在原地）', () => {
  assert.throws(
    () => applyEntries('[mcp_servers.concerto]\nurl = """\nmulti\n"""\n', ENTRIES, { force: true }),
    /值跨行/,
  );
});

test('目标表内的无关内联表放行，点号键仍拒写（子树被占住）', () => {
  const envInTable = '[mcp_servers.concerto]\nurl = "http://127.0.0.1:18777/mcp"\nenv = { FOO = "1" }\n';
  const plan = applyEntries(envInTable, ENTRIES);
  assert.deepEqual(plan.createdTables, []);
  assert.ok(plan.text.includes('env = { FOO = "1" }'), '无关内联表被改/被删');
  assert.ok(plan.text.includes('startup_timeout_sec = 30'));

  assert.throws(
    () => applyEntries('mcp_servers.concerto.url = "http://127.0.0.1:18777/mcp"\n', ENTRIES),
    /检测到点号键/,
    '点号键占住了请求路径，必须拒写',
  );
});

test('表尾紧贴下一个表头的注释归下一个表：新键插在注释之前', () => {
  const source = '[mcp_servers.concerto]\n'
    + 'url = "http://127.0.0.1:18777/mcp"\n'
    + '# 下面这个 server 是新的\n'
    + '[mcp_servers.fastsh]\ncommand = "x"\n';
  const plan = applyEntries(source, [{ table: 'mcp_servers.concerto', key: 'startup_timeout_sec', value: '30' }]);
  assert.ok(
    plan.text.includes('url = "http://127.0.0.1:18777/mcp"\nstartup_timeout_sec = 30\n# 下面这个 server 是新的\n[mcp_servers.fastsh]'),
    `注释被新键抢走了：\n${plan.text}`,
  );
});

test('CLI（真实进程）：脱敏只抹 token 本体，冲突行里引号成对', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-config-'));
  const file = join(dir, 'token.toml');
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, '--file', file, ...args], { encoding: 'utf8' });

  const seeded = run('--token', 'sk-old');
  assert.equal(seeded.status, 0, seeded.stderr);
  const clash = run('--token', 'sk-new');
  assert.equal(clash.status, 1);
  assert.match(clash.stdout, /现有 "Bearer \*{4}" ≠ 期望 "Bearer \*{4}"/, clash.stdout);
  assert.ok(!clash.stdout.includes('sk-old') && !clash.stdout.includes('sk-new'), `token 明文进日志：${clash.stdout}`);
});

test('CLI（真实进程）：[[数组表]] 占住目标路径 —— 拒写、字节不变（不再补一份同名表头）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-config-'));
  const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

  for (const [name, seed] of [
    ['array-exact', '[[mcp_servers.concerto]]\nurl = "http://127.0.0.1:18777/mcp"\n'],
    ['array-ancestor', '[[mcp_servers]]\nconcerto = { url = "x" }\n'],
  ]) {
    const file = join(dir, `${name}.toml`);
    writeFileSync(file, seed);
    const before = sha(file);
    // 曾经把 `[[…]]` 当「表结束符」跳过、也不认成占位写法：于是再补一份 `[mcp_servers.concerto]`，
    // 整份 config.toml 变重复定义（Codex 连别的 server 一起读不出），脚本还照样打印「已写入」。
    const refused = spawnSync(process.execPath, [SCRIPT, '--file', file], { encoding: 'utf8' });
    assert.notEqual(refused.status, 0, `${name} 形态应当拒写：${refused.stdout}`);
    assert.match(refused.stderr, /数组表/, refused.stderr);
    assert.equal(sha(file), before, `${name} 形态被改写了（写出重复定义）`);

    const again = spawnSync(process.execPath, [SCRIPT, '--file', file], { encoding: 'utf8' });
    assert.notEqual(again.status, 0, `${name} 第二遍静默通过`);
  }
});

test('CLI（真实进程）：父表内联 http_headers 的明文 Authorization —— 拒写、字节不变（不静默 exit 0）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-config-'));
  const file = join(dir, 'inline-token.toml');
  const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
  writeFileSync(file, '[mcp_servers.concerto]\n'
    + 'url = "http://127.0.0.1:18777/mcp"\n'
    + 'http_headers = { Authorization = "Bearer sk-inline-literal" }\n');
  const before = sha(file);

  // env 口径（默认）：本工具改不了内联表。放行的话明文凭据静默留盘，第二遍只剩 `already configured`
  // 再也不提醒 —— 所以拒写，让人手工删掉那行。
  const env = spawnSync(process.execPath, [SCRIPT, '--file', file], { encoding: 'utf8' });
  assert.notEqual(env.status, 0, `内联明文 token 被静默放行：${env.stdout}`);
  assert.match(env.stderr, /内联表写法/, env.stderr);
  assert.match(env.stderr, /mcp_servers\.concerto\.http_headers/, env.stderr);
  assert.equal(sha(file), before, '内联明文 token 的文件被改写');

  // --token 口径要写那张表：写下去就是「内联表 + 同名表头」重复定义，同样拒写。
  const literal = spawnSync(process.execPath, [SCRIPT, '--file', file, '--token', 'sk-new'], { encoding: 'utf8' });
  assert.notEqual(literal.status, 0, `--token 口径把内联表覆盖成重复定义：${literal.stdout}`);
  assert.equal(sha(file), before, '--token 口径改写了内联表的文件');
});

test('CLI（真实进程）：无 Bearer 前缀的凭据也不明文进日志（Authorization = "sk-raw"）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-config-'));
  const file = join(dir, 'raw-token.toml');
  const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
  writeFileSync(file, '[mcp_servers.concerto.http_headers]\nAuthorization = "sk-raw-no-bearer"\n');
  const before = sha(file);

  const clash = spawnSync(process.execPath, [SCRIPT, '--file', file, '--token', 'sk-new-bearer'], { encoding: 'utf8' });
  assert.equal(clash.status, 1, clash.stdout);
  assert.match(clash.stdout, /现有 "\*{4}" ≠ 期望 "Bearer \*{4}"/, clash.stdout);
  assert.ok(!clash.stdout.includes('sk-raw-no-bearer'), `旧凭据明文进日志：${clash.stdout}`);
  assert.ok(!clash.stdout.includes('sk-new-bearer'), `新凭据明文进日志：${clash.stdout}`);
  assert.equal(sha(file), before, '冲突时仍写了盘');
});

test('keysUnder 内联子键与外层键同一前缀口径：别的 server 的内联 Authorization 不算本表凭据', () => {
  const seed = '[mcp_servers.other]\n'
    + 'http_headers = { Authorization = "Bearer zzz" }\n'
    + 'env = { bearer_token_env_var = "OTHER_TOKEN" }\n'
    + '[mcp_servers.concerto]\n'
    + 'http_headers = { Authorization = "Bearer mine" }\n';
  const mine = keysUnder(seed, ['mcp_servers.concerto']).map((entry) => entry.path);
  assert.deepEqual(mine, [
    'mcp_servers.concerto.http_headers',
    'mcp_servers.concerto.http_headers.Authorization',
  ], `前缀之外的 server 被算进本表：${mine.join(' / ')}`);
});

test('CLI（真实进程）：别的 server 的内联 Authorization 不是本表的事 —— --dry 放行、零写入、不叫人搬凭据', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-config-'));
  const file = join(dir, 'other-server.toml');
  const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
  const seed = '[mcp_servers.other]\n'
    + 'url = "https://example.invalid/mcp"\n'
    + 'http_headers = { Authorization = "Bearer zzz-other" }\n'
    + 'env = { bearer_token_env_var = "OTHER_HUB_TOKEN" }\n';
  writeFileSync(file, seed);
  const before = sha(file);

  // 曾经内联子键无条件收：别的 server 的明文 token 被当成本表凭据 → exit 1，整条命令对这类配置
  // 不可用，报错还建议「改成 [mcp_servers.concerto.http_headers] 表」（照做等于把别人的 token 搬进来）。
  const dry = spawnSync(process.execPath, [SCRIPT, '--file', file, '--dry'], { encoding: 'utf8' });
  assert.equal(dry.status, 0, `别的 server 的内联 token 把命令打挂了：${dry.stderr}`);
  assert.equal(sha(file), before, '--dry 写了盘');
  assert.ok(!/手删|改成 \[mcp_servers/.test(dry.stderr), `仍在建议搬别人家的凭据：${dry.stderr}`);

  // 真写：只加 concerto 表，别人的 server 逐字不动。
  const real = spawnSync(process.execPath, [SCRIPT, '--file', file], { encoding: 'utf8' });
  assert.equal(real.status, 0, real.stderr);
  const written = readFileSync(file, 'utf8');
  assert.ok(written.startsWith(seed), `别的 server 被动过：\n${written}`);
  assert.match(written, /\[mcp_servers\.concerto\]/);
});

test('CLI（真实进程）：--token 明文口径的 next-steps 不叫人去设没被读的环境变量', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-config-'));
  const file = join(dir, 'literal.toml');
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, '--file', file, ...args], { encoding: 'utf8' });

  const env = run();
  assert.equal(env.status, 0, env.stderr);
  assert.match(env.stdout, /--client <CONCERTO_HUB_TOKEN 的值>:codex/, 'env 口径的提示被改坏了');

  const literal = run('--token', 'sk-literal', '--force');
  assert.equal(literal.status, 0, literal.stderr);
  assert.match(readFileSync(file, 'utf8'), /Authorization = "Bearer sk-literal"/);
  assert.ok(
    !literal.stdout.includes('--client <CONCERTO_HUB_TOKEN 的值>'),
    `明文口径仍提示环境变量（连上就 401）：${literal.stdout}`,
  );
  assert.match(literal.stdout, /--client <本次 --token 的同一个值>:codex/, literal.stdout);
  assert.ok(!literal.stdout.includes('sk-literal'), `token 明文进日志：${literal.stdout}`);
});
