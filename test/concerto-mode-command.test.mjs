// #307：/concerto-mode 斜杠命令（工作区级协作模式开关）与 watcher 的双命令注册/清理。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { registerModeCommand } from '../lib/watcher-command.js';
import { createWatcher } from '../lib/watcher.js';
import { loadPrMode } from '../lib/concerto-store.js';

function makeWorkspace(root, name) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 临时目录 + 当前会话工作区；本文件所有落盘都在这棵临时树下。 */
function fixture(fn) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-mode-cmd-'));
    const cur = makeWorkspace(root, 'current');
    try { await fn({ root, cur }); } finally { rmSync(root, { recursive: true, force: true }); }
  };
}

/** 隔离授权清单落点，避免污染同进程其它用例/真实用户 workspaces.json。 */
async function withCoordHome(fn) {
  const root = mkdtempSync(join(tmpdir(), 'cs-mode-coord-'));
  const coord = join(root, 'coordinate');
  mkdirSync(coord, { recursive: true });
  const old = process.env.DSH_COORDINATE_DIR;
  process.env.DSH_COORDINATE_DIR = coord;
  try {
    return await fn({ root, coord });
  } finally {
    if (old === undefined) delete process.env.DSH_COORDINATE_DIR;
    else process.env.DSH_COORDINATE_DIR = old;
    rmSync(root, { recursive: true, force: true });
  }
}

function registeredCommand(sessionCwd) {
  let def;
  const dispose = registerModeCommand({
    ctx: { commands: { register: (d) => { def = d; return () => {}; } } },
    sessionCwd,
  });
  assert.equal(typeof dispose, 'function', '注册返回 disposer');
  return def;
}

test('/concerto-mode：命令定义、默认工作区 on → status → off', fixture(async ({ cur }) => {
  const def = registeredCommand(() => cur);
  assert.equal(def.definitionId, 'concerto-mode');
  assert.equal(def.name, 'concerto-mode');
  assert.equal(def.recordInput, false);
  assert.match(def.description, /协作模式（PR 模式）开关/);
  assert.equal(def.input.hint, 'on [工作区] | off [工作区] | status [工作区]');

  assert.equal(await loadPrMode(cur), false, '初始关闭');
  const on = await def.handler({ agent: {}, rawInput: 'on' });
  assert.equal(on.kind, 'success', JSON.stringify(on));
  assert.ok(on.text.includes(resolve(cur)), '回执含绝对路径');
  assert.match(on.text, /code_merge 过闸后 push 分支并建 PR/);
  assert.equal(await loadPrMode(cur), true);

  const status = await def.handler({ agent: {}, rawInput: 'status' });
  assert.equal(status.kind, 'success', JSON.stringify(status));
  assert.ok(status.text.includes(resolve(cur)));
  assert.match(status.text, /已开启/);

  const off = await def.handler({ agent: {}, rawInput: 'off' });
  assert.equal(off.kind, 'success', JSON.stringify(off));
  assert.ok(off.text.includes(resolve(cur)));
  assert.match(off.text, /本地合并/);
  assert.equal(await loadPrMode(cur), false);

  const statusOff = await def.handler({ agent: {}, rawInput: 'status' });
  assert.match(statusOff.text, /已关闭/);
}));

test('/concerto-mode：指定第二工作区（绝对路径与带空格相对路径）只改目标，不改当前会话工作区', fixture(async ({ root, cur }) => {
  const other = makeWorkspace(root, 'other ws');
  const def = registeredCommand(() => cur);

  // 当前工作区先打开：若命令忽略工作区参数，下面 off <other> 会把当前工作区误关（反证）
  assert.equal((await def.handler({ agent: {}, rawInput: 'on' })).kind, 'success');
  assert.equal(await loadPrMode(cur), true);

  const abs = await def.handler({ agent: {}, rawInput: `on "${other}"` });
  assert.equal(abs.kind, 'success', JSON.stringify(abs));
  assert.ok(abs.text.includes(resolve(other)), '回执给目标工作区的绝对路径');
  assert.equal(await loadPrMode(other), true, '绝对路径目标被打开');
  assert.equal(await loadPrMode(cur), true, '当前会话工作区不受影响');

  const rel = await def.handler({ agent: {}, rawInput: 'off "../other ws"' });
  assert.equal(rel.kind, 'success', JSON.stringify(rel));
  assert.ok(rel.text.includes(resolve(other)), '相对路径也归一成目标绝对路径');
  assert.equal(await loadPrMode(other), false, '相对路径目标被关闭');
  assert.equal(await loadPrMode(cur), true, '当前会话工作区仍为开（忽略工作区参数会在这里变红）');

  const status = await def.handler({ agent: {}, rawInput: 'status "../other ws"' });
  assert.equal(status.kind, 'success', JSON.stringify(status));
  assert.ok(status.text.includes(resolve(other)));
  assert.match(status.text, /已关闭/);
}));

test('/concerto-mode：不存在目录 / 文件 / 未授权目录返回 error 且不落盘', withCoordHome(async ({ root, coord }) => {
  const cur = makeWorkspace(root, 'cur');
  const other = makeWorkspace(root, 'other');
  const plain = join(root, 'plain.txt');
  writeFileSync(plain, 'x');
  writeFileSync(join(coord, 'workspaces.json'), JSON.stringify([resolve(cur)]));
  const def = registeredCommand(() => cur);

  const missing = join(root, 'missing');
  const r1 = await def.handler({ agent: {}, rawInput: `on "${missing}"` });
  assert.equal(r1.kind, 'error', JSON.stringify(r1));
  assert.match(r1.text, /不存在/);
  assert.equal(existsSync(missing), false, '不创建不存在的目录');

  const r2 = await def.handler({ agent: {}, rawInput: `off "${plain}"` });
  assert.equal(r2.kind, 'error', JSON.stringify(r2));
  assert.match(r2.text, /不是目录/);

  const r3 = await def.handler({ agent: {}, rawInput: `on "${other}"` });
  assert.equal(r3.kind, 'error', JSON.stringify(r3));
  assert.match(r3.text, /授权/);
  assert.equal(existsSync(join(other, '.Concerto')), false, '未授权目录不落盘');
  assert.equal(await loadPrMode(other), false);

  const r4 = await def.handler({ agent: {}, rawInput: `status "${other}"` });
  assert.equal(r4.kind, 'error', JSON.stringify(r4), 'status 同受授权清单约束');
  assert.equal(existsSync(join(other, '.Concerto')), false);
}));

test('/concerto-mode：无参按 status；未知子命令给 usage', fixture(async ({ cur }) => {
  const def = registeredCommand(() => cur);
  const r = await def.handler({ agent: {}, rawInput: '   ' });
  assert.equal(r.kind, 'success', JSON.stringify(r));
  assert.ok(r.text.includes(resolve(cur)));
  assert.match(r.text, /已关闭/);
  assert.equal(existsSync(join(cur, '.Concerto')), false, 'status 只读不落盘');

  const bad = await def.handler({ agent: {}, rawInput: 'enable' });
  assert.equal(bad.kind, 'error', JSON.stringify(bad));
  assert.match(bad.text, /用法/);
  assert.match(bad.text, /on \[工作区\] \| off \[工作区\] \| status \[工作区\]/);
  assert.equal(existsSync(join(cur, '.Concerto')), false, '错误路径不落盘');
}));

test('createWatcher 同时注册两个命令，共用一个清理 effect 并调用两个 disposer', fixture(async ({ cur }) => {
  const registered = [];
  const effects = [];
  const disposed = [];
  const ctx = {
    commands: {
      register: (def) => {
        registered.push(def);
        return () => { disposed.push(def.name); };
      },
    },
    effect: (fn) => { effects.push(fn); },
  };
  createWatcher({ ctx, config: {}, sessionCwd: () => cur, CONCERTO_CHILDREN: new Map() });
  assert.deepEqual(registered.map((d) => d.name), ['concerto-watch', 'concerto-mode']);
  assert.equal(effects.length, 1, '两个命令共用同一个清理 effect');
  const cleanup = effects[0]();
  assert.equal(typeof cleanup, 'function');
  cleanup();
  assert.deepEqual(disposed.sort(), ['concerto-mode', 'concerto-watch']);
}));

test('无 commands 的宿主不注册命令、不挂清理 effect', () => {
  let effectCalled = 0;
  const watcher = createWatcher({ ctx: { effect: () => { effectCalled += 1; } }, config: {} });
  assert.ok(watcher, 'createWatcher 仍返回 watcher 对象');
  assert.equal(effectCalled, 0);
  assert.equal(registerModeCommand({ ctx: {}, sessionCwd: () => '' }), undefined);
});
