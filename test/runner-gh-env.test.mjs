// #309：Windows 上插件经 runCommand 起的 gh 会继承 DSH 注入的 SSL_CERT_FILE，
// Go 写的 gh 误把它当系统证书库 → x509 unknown authority。共享入口只对 win32 的 gh 剥离。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envForCommand, runCommand } from '../lib/runner.js';

const CERT = 'C:\\Users\\White\\.dsh\\certs\\combined-ca.crt';

function withSslCert(fn) {
  const saved = process.env.SSL_CERT_FILE;
  process.env.SSL_CERT_FILE = CERT;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.SSL_CERT_FILE;
    else process.env.SSL_CERT_FILE = saved;
  }
}

test('win32 + gh 剥离 SSL_CERT_FILE（argv 与 shell 字符串的首词都识别）', () => withSslCert(() => {
  const commands = [
    ['gh', 'auth', 'status'],
    ['C:\\Program Files\\GitHub CLI\\gh.exe', 'api', 'user'],
    'gh pr list',
    '"C:\\Program Files\\GitHub CLI\\gh.exe" pr view',
  ];
  for (const command of commands) {
    const env = envForCommand(command, { platform: 'win32' });
    assert.equal('SSL_CERT_FILE' in env, false, `应剥离：${JSON.stringify(command)}`);
    assert.equal(env.HOME ?? env.USERPROFILE, process.env.HOME ?? process.env.USERPROFILE, '其它环境变量不应被动');
  }
}));

test('win32 + 非 gh 保留 SSL_CERT_FILE（node/curl 等可能依赖它）', () => withSslCert(() => {
  const commands = [
    ['node', '-e', '1'],
    'node -e "gh"',
    ['ghost', 'x'],
  ];
  for (const command of commands) {
    const env = envForCommand(command, { platform: 'win32' });
    assert.equal(env.SSL_CERT_FILE, CERT, `应保留：${JSON.stringify(command)}`);
  }
}));

// #374：同一条 TLS 覆盖变量还会毒化 git（openssl 后端拿它当信任锚）。
// git 不再继承它 —— 信任面改由 runCommand 注入的 `-c http.sslCAInfo` 显式补回（没有 CA 文件时零变化）。
test('#374 git 全平台剥离 TLS 覆盖变量（argv 与 shell 字符串的首词都识别）', () => withSslCert(() => {
  const commands = [
    ['git', 'status'],
    'git status',
    ['C:\\Program Files\\Git\\bin\\git.exe', 'fetch', 'origin'],
  ];
  for (const platform of ['win32', 'linux', 'darwin']) {
    for (const command of commands) {
      const env = envForCommand(command, { platform, env: undefined });
      assert.equal('SSL_CERT_FILE' in env, false, `应剥离（${platform}）：${JSON.stringify(command)}`);
      if (platform === 'win32') assert.equal(env.USERPROFILE, process.env.USERPROFILE, '其它环境变量不应被动');
    }
  }
}));

test('#374 git 同时剥离 NODE_EXTRA_CA_CERTS；显式传入的 SSL_CERT_FILE 仍尊重调用方', () => withSslCert(() => {
  process.env.NODE_EXTRA_CA_CERTS = CERT;
  try {
    const env = envForCommand(['git', 'fetch'], { platform: 'linux' });
    assert.equal('NODE_EXTRA_CA_CERTS' in env, false);
    const explicit = envForCommand(['git', 'fetch'], { platform: 'linux', env: { SSL_CERT_FILE: 'D:\\caller\\ca.crt' } });
    assert.equal(explicit.SSL_CERT_FILE, 'D:\\caller\\ca.crt');
  } finally {
    delete process.env.NODE_EXTRA_CA_CERTS;
  }
}));

test('显式 env 覆盖生效：win32 gh 下调用方自己传的 SSL_CERT_FILE 尊重调用方', () => withSslCert(() => {
  const env = envForCommand(['gh', 'auth', 'status'], {
    platform: 'win32',
    env: { SSL_CERT_FILE: 'D:\\caller\\ca.crt', GH_TOKEN: 't' },
  });
  assert.equal(env.SSL_CERT_FILE, 'D:\\caller\\ca.crt');
  assert.equal(env.GH_TOKEN, 't');
}));

test('非 win32 即便命令是 gh 也保留 SSL_CERT_FILE', () => withSslCert(() => {
  for (const platform of ['linux', 'darwin']) {
    const env = envForCommand(['gh', 'auth', 'status'], { platform });
    assert.equal(env.SSL_CERT_FILE, CERT, `应保留（${platform}）`);
  }
}));

// 真实 spawn 反证：验证 runCommand 确实把 envForCommand 的结果交给子进程，
// 而不只是纯函数自身正确。只在 Windows 跑（CI 也是 windows-latest）。
test('runCommand 真起子进程：win32 下 gh 收不到 SSL_CERT_FILE，node 仍收到', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'runner-gh-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const probe = join(dir, 'probe.mjs');
  writeFileSync(probe, "process.stdout.write(JSON.stringify({ ssl: process.env.SSL_CERT_FILE ?? null }));\n");
  writeFileSync(join(dir, 'gh.cmd'), `@echo off\r\n"${process.execPath}" "${probe}"\r\n`);

  const savedCert = process.env.SSL_CERT_FILE;
  process.env.SSL_CERT_FILE = CERT;
  t.after(() => {
    if (savedCert === undefined) delete process.env.SSL_CERT_FILE;
    else process.env.SSL_CERT_FILE = savedCert;
  });

  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  const env = { [pathKey]: `${dir};${process.env[pathKey] ?? ''}` };

  const viaGh = await runCommand('gh --version', { cwd: dir, env, timeoutMs: 30000 });
  assert.equal(viaGh.code, 0, `fake gh 应正常退出：${viaGh.stderr}`);
  assert.deepEqual(JSON.parse(viaGh.stdout), { ssl: null }, 'gh 子进程不应收到 SSL_CERT_FILE');

  const viaNode = await runCommand(
    [process.execPath, '-e', "process.stdout.write(JSON.stringify({ ssl: process.env.SSL_CERT_FILE ?? null }))"],
    { timeoutMs: 30000 },
  );
  assert.equal(viaNode.code, 0, `node 探针应正常退出：${viaNode.stderr}`);
  assert.deepEqual(JSON.parse(viaNode.stdout), { ssl: CERT }, 'node 子进程应保留 SSL_CERT_FILE');

  const override = 'D:\\caller\\ca.crt';
  const explicit = await runCommand('gh --version', {
    cwd: dir, env: { ...env, SSL_CERT_FILE: override }, timeoutMs: 30000,
  });
  assert.equal(explicit.code, 0, `fake gh 应正常退出：${explicit.stderr}`);
  assert.deepEqual(JSON.parse(explicit.stdout), { ssl: override }, '调用方显式 SSL_CERT_FILE 应生效');
});
