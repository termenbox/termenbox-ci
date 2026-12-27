import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { MODEL, allowed, ask, startReview } from './anthropic.mjs';
import { verdict } from './verdict.mjs';

const provider = { policy: 'private-ok', termsRead: '2026-12-26', source: 'https://example.com/terms' };
const fake = (finalMessage) => ({ messages: { stream: () => ({ finalMessage }) } });
const call = (finalMessage, more = {}) => ask({ client: fake(finalMessage), provider, dataClass: 'private', messages: [], schema: {}, ...more });
const reply = (text, stop_reason = 'end_turn') => async () => ({ stop_reason, content: [{ type: 'text', text }] });

test('a provider without a dated policy that allows the data is refused', async () => {
  for (const p of [undefined, {}, { ...provider, termsRead: undefined }, { ...provider, source: '' }, { ...provider, policy: 'forbidden' }]) {
    assert.equal(allowed(p, 'public'), false);
  }
  assert.equal(allowed({ ...provider, policy: 'public-only' }, 'private'), false);
  assert.equal(allowed(provider, undefined), false);
  assert.deepEqual(await call(reply('{}'), { provider: {} }), { ok: false, why: 'policy' });
});

test('timeout, rate limit, bad JSON and a cut or refused reply are failures', async () => {
  const fail = (e) => async () => { throw e; };
  assert.equal((await call(fail(new Error('timed out')))).why, 'unavailable');
  assert.equal((await call(fail({ status: 429 }))).why, 'rate-limit');
  assert.equal((await call(fail({ status: 529 }))).why, 'http-529');
  assert.equal((await call(reply('{"a":'))).why, 'bad-json');
  assert.equal((await call(reply('{}', 'max_tokens'))).why, 'stop-max_tokens');
  assert.equal((await call(reply('', 'refusal'))).why, 'stop-refusal');
  assert.deepEqual((await call(reply('{"a":1}'))).value, { a: 1 });
  // a failed call is a failed seat, and a failed seat never passes
  const bad = await call(reply('{'));
  assert.equal(bad.ok, false);
  assert.equal(verdict({ open: [], wanted: [], changed: ['x'], seats: [{ seat: 'finder', ok: bad.ok, covered: ['x'] }, { seat: 'referee', ok: true }] }).verdict, 'no-verdict');
});

test('a stream that never ends is cut by the deadline', async () => {
  const client = { messages: { stream: (_, { signal }) => ({ finalMessage: () => new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason))) }) } };
  const hold = setTimeout(() => {}, 5000); // AbortSignal.timeout does not keep the process alive by itself
  assert.equal((await ask({ client, provider, dataClass: 'private', messages: [], schema: {}, timeoutMs: 20 })).why, 'unavailable');
  clearTimeout(hold);
});

test('the daily cap counts reviews started in the last 24 hours', () => {
  const now = 100 * 86_400_000;
  assert.equal(startReview([], now).state, 'start');
  assert.equal(startReview(Array(20).fill(now - 1), now).state, 'capped');
  assert.equal(startReview(Array(20).fill(now - 86_400_001), now).state, 'start');
  assert.equal(startReview(null, now).state, 'refused');
  assert.equal(startReview([now], undefined).state, 'refused'); // no clock, no forgetting
  assert.equal(startReview(Array(20).fill(now - 1), now).starts.length, 20); // a capped head is not counted
});

test('the recorded data policy allows private source', () => {
  assert.equal(allowed(JSON.parse(readFileSync(new URL('./provider.json', import.meta.url))), 'private'), true);
});

test('the request names the model, the schema and the cache', async () => {
  let sent;
  const client = { messages: { stream: (body) => ((sent = body), { finalMessage: reply('{}') }) } };
  await ask({ client, provider, dataClass: 'private', messages: [], schema: { type: 'object' } });
  assert.deepEqual([sent.model, sent.cache_control, sent.output_config.format.schema], [MODEL, { type: 'ephemeral' }, { type: 'object' }]);
});

test('tool calls are run and answered until the model stops, and usage is summed', async () => {
  const usage = { input_tokens: 2 };
  const turns = [
    { stop_reason: 'tool_use', usage, content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'tool_use', id: 'a', name: 'search', input: { text: 'x' } }] },
    { stop_reason: 'end_turn', usage, content: [{ type: 'text', text: '{"n":1}' }] },
  ];
  const seen = [];
  const client = { messages: { stream: (request) => (seen.push(request), { finalMessage: async () => turns[seen.length - 1] }) } };
  const base = { client, provider: { policy: 'private-ok', termsRead: '2026-01-01', source: 's' }, dataClass: 'private', messages: [{ role: 'user', content: 'q' }], tools: [], run: () => ({ content: '', is_error: false }) };
  assert.deepEqual(await ask(base), { ok: true, value: { n: 1 }, usage: { input_tokens: 4 } });
  assert.deepEqual(seen[1].messages[1].content, turns[0].content);
  assert.deepEqual(seen[1].messages[2].content, [{ type: 'tool_result', tool_use_id: 'a', content: '[nothing found]', is_error: false }]);
  seen.length = 0;
  assert.equal((await ask({ ...base, maxTurns: 1 })).why, 'stop-tool_use');
});
