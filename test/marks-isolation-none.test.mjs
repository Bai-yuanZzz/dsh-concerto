/**
 * #246：`--test-isolation=none`（全仓一个进程、一份落盘根）下不许有跨用例的落点污染。
 *
 * 病根不在「谁把 marks.json 建成了目录」这一处，而在**共享进程下没有任何东西占住那个位置**：
 * `test/marks-warn-dropped.test.mjs` 过去在模块顶层对共享根 `mkdirSync(<根>/marks.json)`，
 * 之后每条读 marks 的用例都是 `EISDIR`（主干 812/812 全红）。
 *
 * 三道闸：
 *   1. 夹具侧：要造「marks.json 是目录」的用例自带 `mkdtempSync` 根（本文件把过去的两条真凶
 *      + 一条读 marks 的用例放进同一个进程跑，回归「串味」）；
 *   2. 落点侧：`test/helpers/coordinate-home.mjs` 启动时把共享根的 marks.json 占成空表文件 ——
 *      谁再对它 `mkdirSync` 当场 `EEXIST`，红的是他自己；
 *   3. 启动侧：导入前 `DSH_COORDINATE_DIR/marks.json` 已是目录 → 报 `测试污染`（每进程一次）。
 *
 * 子进程都显式清掉 `DSH_COORDINATE_DIR`/`DSH_TEST_GUARD`，让 helper 走「无继承」的正常路径。
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const HELPER_URL = pathToFileURL(join(repoRoot, 'test', 'helpers', 'coordinate-home.mjs')).href;

/** 子进程 env：去掉本进程的隔离变量，别把共享根的落点继承下去。 */
function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.DSH_COORDINATE_DIR;
  delete env.DSH_TEST_GUARD;
  for (const [key, value] of Object.entries(extra)) env[key] = value;
  return env;
}

test('#246 真凶两文件 + 读 marks 的文件在同一进程（--test-isolation=none）跑完仍绿', () => {
  const child = spawnSync(process.execPath, [
    '--test-isolation=none',
    '--test',
    'test/marks-warn-dropped.test.mjs',
    'test/marks-read-failure.test.mjs',
    'test/marks-ttl-boundary.test.mjs',
  ], { cwd: repoRoot, encoding: 'utf8', env: cleanEnv() });

  assert.equal(child.status, 0, `同进程跑完必须绿（EISDIR = 有夹具占了共享根的 marks.json）：`
    + `\n${(child.stderr || '').slice(-1500)}`);
  assert.doesNotMatch(child.stderr || '', /EISDIR/, '不许出现 EISDIR');
});

test('#246 名额预留：共享根上的 marks.json 已被占成文件，谁再 mkdirSync 当场 EEXIST', () => {
  // 反证原件：这就是过去真凶用例的那一行（对共享根 mkdirSync marks.json）。
  const probe = `import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
const helper = await import(${JSON.stringify(HELPER_URL)});
mkdirSync(join(helper.COORDINATE_DIR, 'marks.json'), { recursive: true });
console.log('NO-THROW');
`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: repoRoot, encoding: 'utf8', env: cleanEnv(),
  });

  assert.notEqual(child.status, 0, '占位被抢走时必须失败');
  assert.match(`${child.stderr}${child.stdout}`, /EEXIST/, `必须是 EEXIST（红在夹具自己那一行）：${child.stderr}`);
  assert.doesNotMatch(`${child.stdout}`, /NO-THROW/);
});

test('#246 继承来的共享根若已污染（marks.json 是目录）→ 立刻报测试污染，且只报一次', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-w246-polluted-'));
  try {
    mkdirSync(join(dir, 'marks.json'));
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(HELPER_URL)});`], {
      cwd: repoRoot, encoding: 'utf8', env: cleanEnv({ DSH_COORDINATE_DIR: dir }),
    });
    const text = `${child.stderr}${child.stdout}`;
    assert.notEqual(child.status, 0, '污染的根必须拒绝继续');
    assert.match(text, /TEST_COORDINATE_POLLUTED|测试污染/, `要指名是测试污染：${text}`);
    assert.equal((text.match(/测试污染/g) ?? []).length, 1, `每进程只报一次：${text}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
