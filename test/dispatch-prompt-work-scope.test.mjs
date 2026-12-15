import './helpers/coordinate-home.mjs';
// #240：派单任务书里让 worker 写台账的命令行必须带 `work=<主仓>`。
// worker 的 cwd 是副本，而台账只落主工作树（#166 的 `assertLedgerAtRoot`）—— 省掉 work= 的
// 每条进度上报都会被 LEDGER_NOT_AT_ROOT 拒。任务书教人跑一条必被拒的命令 = 机制配错。
// 断言对生成的字符串直接做，不起子进程（这条判据只看模板）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { forgeOutgoing } from '../lib/concerto-dispatch-prepare.js';

test('worker 任务书里每条 code_op set 都带 work=<主仓>', async () => {
  const dir = 'C:\\src\\main-repo';
  const out = await forgeOutgoing({ dir, issue: { id: '240' }, prompt: '实现', parent: { id: 'p-240' }, role: 'worker' });
  assert.equal(typeof out.outgoing, 'string', `派单阶段应成功：${JSON.stringify(out)}`);
  const lines = out.outgoing.split('\n').filter((line) => line.includes('code_op set'));
  assert.equal(lines.length, 3, `三个里程碑一条不少：${JSON.stringify(lines)}`);
  for (const line of lines) {
    assert.ok(line.includes(`work="${dir}"`), `让 worker 写台账的命令必须带 work=：${line}`);
  }
});
