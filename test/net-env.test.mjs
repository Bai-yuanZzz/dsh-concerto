// #374：SSL_CERT_FILE 毒化 git/gh 与 Node fetch —— 净化 env + 显式 CA + GitHub 走 gh api。
// 覆盖三处机制：concerto-net-env（纯函数）、concerto-gh-http（gh api 传输层解析）、runner（真起子进程注入）。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { childEnvWithoutTlsOverrides, gitTlsArgs, gitTlsArgsFromEnv } from '../lib/concerto-net-env.js';
import { ghApiArgv, ghApiFetch, parseGhInclude } from '../lib/concerto-gh-http.js';
import { runCommand } from '../lib/runner.js';

const CERT = 'C:\\Users\\White\\.dsh\\certs\\combined-ca.crt';

test('childEnvWithoutTlsOverrides：大小写不敏感剥离两个键，其余原样，不改入参', () => {
  const input = { SSL_CERT_FILE: 'a', ssl_cert_file: 'b', NODE_EXTRA_CA_CERTS: 'c', PATH: '/bin', HOME: '/h' };
  const snapshot = { ...input };
  const out = childEnvWithoutTlsOverrides(input);
  assert.deepEqual(out, { PATH: '/bin', HOME: '/h' });
  assert.deepEqual(input, snapshot, '入参不应被改');
  assert.notEqual(out, input, '必须是副本');
  assert.deepEqual(childEnvWithoutTlsOverrides({}), {});
});

test('gitTlsArgs：CA 文件存在才插参数，不存在/空路径一律空数组（零行为变化）', () => {
  assert.deepEqual(gitTlsArgs('/ca/cert.pem', { exists: () => true }),
    ['-c', 'http.sslBackend=openssl', '-c', 'http.sslCAInfo=/ca/cert.pem']);
  assert.deepEqual(gitTlsArgs('/ca/cert.pem', { exists: () => false }), []);
  assert.deepEqual(gitTlsArgs('', { exists: () => true }), []);
  assert.deepEqual(gitTlsArgs(undefined, { exists: () => true }), []);
  assert.deepEqual(gitTlsArgs('/ca/cert.pem', { exists: () => { throw new Error('EACCES'); } }), [], 'exists 抛错按不存在处理');
});

test('gitTlsArgsFromEnv：env 里没有 SSL_CERT_FILE → 空数组；有且存在 → 参数', () => {
  assert.deepEqual(gitTlsArgsFromEnv({}), []);
  assert.deepEqual(gitTlsArgsFromEnv({ SSL_CERT_FILE: CERT }, { exists: () => false }), []);
  assert.deepEqual(gitTlsArgsFromEnv({ SSL_CERT_FILE: CERT }, { exists: () => true }),
    ['-c', 'http.sslBackend=openssl', '-c', `http.sslCAInfo=${CERT}`]);
});

test('parseGhInclude：200 带头与体；CRLF 归一；304 空体；没有状态行返回 null', () => {
  const ok = parseGhInclude('HTTP/2.0 200 OK\nContent-Type: application/json\nEtag: W/"abc"\n\n{"a":1}\n');
  assert.equal(ok.status, 200);
  assert.equal(ok.body, '{"a":1}\n');
  assert.equal(ok.headers.get('etag'), 'W/"abc"');
  assert.equal(ok.headers.get('content-type'), 'application/json');

  const crlf = parseGhInclude('HTTP/2.0 404 Not Found\r\nContent-Type: application/json\r\n\r\n{"message":"Not Found"}');
  assert.equal(crlf.status, 404);
  assert.deepEqual(JSON.parse(crlf.body), { message: 'Not Found' });

  const notModified = parseGhInclude('HTTP/2.0 304 Not Modified\nEtag: W/"x"\n\n');
  assert.equal(notModified.status, 304);
  assert.equal(notModified.body, '');

  assert.equal(parseGhInclude('gh: Not Found (HTTP 404)\n'), null);
  assert.equal(parseGhInclude(''), null);
  assert.equal(parseGhInclude(undefined), null);
});

test('ghApiArgv：Authorization 转 GH_TOKEN 不进 -H；method 透传；有 body 才 --input -', () => {
  const { argv, token } = ghApiArgv('https://api.github.com/repos/o/r/issues', {
    method: 'post',
    headers: { Authorization: 'Bearer ghp_x', Accept: 'application/vnd.github+json', 'X-Empty': undefined },
    body: '{"title":"t"}',
  });
  assert.equal(token, 'ghp_x');
  assert.deepEqual(argv, [
    'gh', 'api', '--include', '--method', 'POST',
    '-H', 'Accept: application/vnd.github+json',
    'https://api.github.com/repos/o/r/issues',
    '--input', '-',
  ]);
  assert.equal(argv.some((a) => a.startsWith('Authorization')), false, 'token 不应出现在 argv');

  const plain = ghApiArgv('https://api.github.com/user');
  assert.deepEqual(plain.argv, ['gh', 'api', '--include', '--method', 'GET', 'https://api.github.com/user']);
  assert.equal(plain.token, '');

  const lower = ghApiArgv('https://api.github.com/user', { headers: { authorization: 'token abc' } });
  assert.equal(lower.token, 'abc', 'token 前缀应被剥掉');
});

test('ghApiFetch：fetch 兼容形状（status/ok/headers.get/json/text）', async () => {
  const calls = [];
  const run = async (argv, opts) => {
    calls.push({ argv, opts });
    return {
      code: 0,
      stdout: 'HTTP/2.0 200 OK\nEtag: W/"e1"\n\n{"number":61}',
      stderr: '',
    };
  };
  const res = await ghApiFetch('https://api.github.com/repos/o/r/pulls/61', { headers: { Authorization: 'Bearer t' } }, { run });
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('ETag'), 'W/"e1"', '头名大小写不敏感');
  assert.equal(res.headers.get('x-missing'), null);
  assert.deepEqual(await res.json(), { number: 61 });
  assert.equal(await res.text(), '{"number":61}');
  assert.equal(calls[0].opts.env.GH_TOKEN, 't', 'token 经 env 传给 gh');
});

test('ghApiFetch：404/304 退出码非零但 stdout 有状态行 → 依旧返回响应对象', async () => {
  const notFound = await ghApiFetch('https://api.github.com/x', {}, {
    run: async () => ({ code: 1, stdout: 'HTTP/2.0 404 Not Found\n\n{"message":"Not Found"}', stderr: 'gh: Not Found (HTTP 404)' }),
  });
  assert.equal(notFound.ok, false);
  assert.equal(notFound.status, 404);

  const notModified = await ghApiFetch('https://api.github.com/x', {}, {
    run: async () => ({ code: 1, stdout: 'HTTP/2.0 304 Not Modified\n\n', stderr: 'gh: HTTP 304' }),
  });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.ok, false);
});

test('ghApiFetch：没有状态行（TLS/网络/凭据失败）抛错，调用方按 NETWORK 归类', async () => {
  await assert.rejects(
    ghApiFetch('https://api.github.com/x', {}, {
      run: async () => ({ code: 1, stdout: '', stderr: 'error: unable to verify the first certificate' }),
    }),
    /gh api 失败（1）：error: unable to verify the first certificate/,
  );
});

// 真实 spawn 反证（工作区规则：闸/校验改动要走新进程验证）：runCommand 确实把 `-c http.sslCAInfo`
// 交给了 git 子进程，且 env 里没有 SSL_CERT_FILE 时一个参数都不插。
test('runCommand 真起 git：有 SSL_CERT_FILE 时注入 -c http.sslCAInfo，没有时零改动', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'net-env-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ca = join(dir, 'combined-ca.crt');
    writeFileSync(ca, '# dummy CA bundle\n');
    const isolated = join(dir, 'empty-gitconfig');
    writeFileSync(isolated, '');
    // 隔离本仓 .git/config 里的历史 workaround 与全局配置，只看 runCommand 注入的效果。
    const baseEnv = { GIT_CONFIG_GLOBAL: isolated, GIT_CONFIG_NOSYSTEM: '1', HOME: dir, USERPROFILE: dir };

    const saved = process.env.SSL_CERT_FILE;
    t.after(() => {
      if (saved === undefined) delete process.env.SSL_CERT_FILE;
      else process.env.SSL_CERT_FILE = saved;
    });

    process.env.SSL_CERT_FILE = ca;
    const injected = await runCommand(['git', 'config', '--get', 'http.sslCAInfo'], { cwd: dir, env: baseEnv, timeoutMs: 30000 });
    assert.equal(injected.code, 0, `git 应正常退出：${injected.stderr}`);
    assert.equal(injected.stdout.trim(), ca, '注入的 -c http.sslCAInfo 应生效');

    delete process.env.SSL_CERT_FILE;
    const clean = await runCommand(['git', 'config', '--get', 'http.sslCAInfo'], { cwd: dir, env: baseEnv, timeoutMs: 30000 });
    assert.equal(clean.code, 1, '没设 SSL_CERT_FILE 时不应注入，git config --get 未命中返回 1');
    assert.equal(clean.stdout.trim(), '', '没设 SSL_CERT_FILE 时应零行为变化');
  });
