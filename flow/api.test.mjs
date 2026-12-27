import assert from 'node:assert/strict';
import { test } from 'node:test';

import { call } from './api.mjs';

test('a refused call carries its HTTP status', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 404 }));
  await assert.rejects(call('t', 'https://example.invalid'), (e) => e.status === 404);
});
