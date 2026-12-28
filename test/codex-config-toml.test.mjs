import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyEntries } from '../lib/codex-config-toml.js';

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
