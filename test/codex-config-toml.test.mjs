import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyEntries } from '../lib/codex-config-toml.js';
import { definesKey } from '../scripts/concerto-codex-config.mjs';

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
  assert.ok(!readFileSync(file, 'utf8').includes('Authorization'), '--dry 写了盘');

  const badMode = run('--approval-mode', 'never');
  assert.equal(badMode.status, 1, '非法 --approval-mode 应被拒');
});

test('父表缺失、旧写法子表在：新表插在子表之前（TOML 不许子表之后再声明父表）', () => {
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

test('旧键探测：键名里的正则元字符不当通配、也不抛异常（a.b*c / a(b）', () => {
  // 曾经把 key 插进 `new RegExp(\`^\\s*"?'?${key}…\`)`：`.` `*` 成了元字符，`(` 直接抛 SyntaxError。
  assert.equal(definesKey('a.b*c = 1', 'a.b*c'), true);
  assert.equal(definesKey('"a.b*c" = 1', 'a.b*c'), true);
  assert.equal(definesKey('axbc = 1', 'a.b*c'), false, '`.` 被当成通配');
  assert.equal(definesKey('a.b = 1', 'a.b*c'), false, '`*` 被当成「零个或多个」');
  assert.equal(definesKey("'a.b*c'=1", 'a.b*c'), true);

  assert.equal(definesKey('a(b = 1', 'a(b'), true);
  assert.doesNotThrow(() => definesKey('whatever = 1', 'a(b'));

  // 真实两个键名的形态不变
  assert.equal(definesKey('Authorization = "Bearer x"', 'Authorization'), true);
  assert.equal(definesKey('AuthorizationExtra = 1', 'Authorization'), false);
  assert.equal(definesKey('bearer_token_env_var = "CONCERTO_HUB_TOKEN"', 'bearer_token_env_var'), true);
  assert.equal(definesKey("'bearer_token_env_var' = 'X'", 'bearer_token_env_var'), true);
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
