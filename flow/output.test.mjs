import assert from 'node:assert/strict';
import { test } from 'node:test';

import { line } from './output.mjs';

test('only ints, shas and listed words leave a job', () => {
  assert.equal(line('open_prs', 3), 'open_prs=3\n');
  assert.equal(line('head', 'a'.repeat(40)), `head=${'a'.repeat(40)}\n`);
  for (const [k, v] of [['open_prs', -1], ['open_prs', 1.5], ['open_prs', 'src/x.js'], ['open_prs', '3\nx=1'], ['bad key', 1], ['head', 'abc']]) {
    assert.throws(() => line(k, v), /closed/, `${k} ${v}`);
  }
});
