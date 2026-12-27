// #373 验收探针：故意失败，用来证明「任一分片失败 → 汇总 job `test` 变红」。
// 这个文件只存在于临时分支 probe-red-shard-373，验收后分支即删，绝不合并。
import assert from 'node:assert/strict';
import { test } from 'node:test';

test('red shard probe (#373 acceptance): 本用例必然失败', () => {
  assert.fail('故意失败：验证 matrix 某一片红时汇总 test 也红（#373 验收探针）');
});
