import test from 'node:test';
import assert from 'node:assert/strict';
import { normalise, parseLitellm, parseOpenrouter, crossCheck, emit, diff, guard } from './price-mirror.mjs';

// The same cases as `price_table_normalises_the_spelling_of_each_agent` in the source repo.
test('normalise equals the server\'s rules', () => {
  for (const [raw, want] of [
    ['claude-sonnet-5-5', 'claude-sonnet-5-5'], ['claude-sonnet-5.5', 'claude-sonnet-5-5'], ['anthropic/claude-sonnet-5.5', 'claude-sonnet-5-5'],
    ['Anthropic/Claude-Sonnet-5.5:batch', 'claude-sonnet-5-5'], ['anthropic.claude-sonnet-4-5-20250929-v1:0', 'claude-sonnet-4-5'],
    ['us.anthropic.claude-sonnet-5-5', 'claude-sonnet-5-5'], ['claude-haiku-4-5-20251001', 'claude-haiku-4-5'], ['claude-sonnet-4-5@20250929', 'claude-sonnet-4-5'],
    ['claude-3-5-sonnet-latest', 'claude-3-5-sonnet'], ['gpt-5.1-codex', 'gpt-5-1-codex'], ['openai/gpt-4.1', 'gpt-4-1'], ['o3-2025-04-16', 'o3'],
    ['gemini-2.5-pro', 'gemini-2-5-pro'], ['', ''],
  ]) assert.equal(normalise(raw), want, raw);
});

const lit = (id, i, o, extra = {}) => [id, { mode: 'chat', input_cost_per_token: i / 1e6, output_cost_per_token: o / 1e6, ...extra }];
const or = (id, i, o) => ({ id, pricing: { prompt: String(i / 1e6), completion: String(o / 1e6) } });

test('parseLitellm skips copies, embeddings, and unpriced entries; bare id wins', () => {
  const m = parseLitellm(Object.fromEntries([lit('claude-x', 3, 15, { cache_read_input_token_cost: 0.3e-6 }), lit('anthropic.claude-x-v1:0', 9, 9), lit('embed', 1, 0, { mode: 'embedding' }), ['sample_spec', {}], ['nope', { mode: 'chat' }]]));
  assert.deepEqual([...m.keys()], ['claude-x']);
  assert.deepEqual(m.get('claude-x'), { input: 3, output: 15, cache_read: 0.3, cache_write: 0 });
});
test('parseOpenrouter reads string prices, skips variants and routers', () => {
  const m = parseOpenrouter({ data: [or('anthropic/claude-x', 3, 15), { id: 'anthropic/claude-x:free', pricing: { prompt: '0', completion: '0' } }, { id: 'router', pricing: { prompt: '-1', completion: '-1' } }] });
  assert.deepEqual([...m.keys()], ['claude-x']);
});
test('crossCheck drops a model whose lists are more than 10x apart, keeps single-source and agreeing ones', () => {
  const a = new Map([['a', { input: 3, output: 15, cache_read: 0, cache_write: 0 }], ['b', { input: 3, output: 15, cache_read: 0, cache_write: 0 }], ['c', { input: 1, output: 2, cache_read: 0, cache_write: 0 }]]);
  const b = new Map([['a', { input: 3.5, output: 14, cache_read: 0, cache_write: 0 }], ['b', { input: 0.2, output: 15, cache_read: 0, cache_write: 0 }], ['d', { input: 1, output: 1, cache_read: 0, cache_write: 0 }]]);
  const { table, dropped } = crossCheck(a, b);
  assert.deepEqual([...table.keys()].sort(), ['a', 'c', 'd']);
  assert.equal(table.get('a').input, 3);
  assert.deepEqual(dropped.map((d) => d.id), ['b']);
});
test('emit round-trips through parseLitellm, and is the same bytes twice', () => {
  const t = new Map([['m1', { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 }], ['m0', { input: 1, output: 2, cache_read: 0, cache_write: 0 }]]);
  const text = emit(t);
  assert.equal(text, emit(new Map([...t].reverse())));
  assert.deepEqual(parseLitellm(JSON.parse(text)), new Map([...t].sort()));
});
test('diff names changed, added, removed and dropped', () => {
  const prev = JSON.parse(emit(new Map([['keep', { input: 1, output: 2, cache_read: 0, cache_write: 0 }], ['chg', { input: 1, output: 2, cache_read: 0, cache_write: 0 }], ['gone', { input: 1, output: 2, cache_read: 0, cache_write: 0 }]])));
  const now = new Map([['keep', { input: 1, output: 2, cache_read: 0, cache_write: 0 }], ['chg', { input: 2, output: 2, cache_read: 0, cache_write: 0 }], ['new', { input: 1, output: 1, cache_read: 0, cache_write: 0 }]]);
  const d = diff(prev, now, [{ id: 'bad', litellm: { input: 1, output: 1 }, openrouter: { input: 50, output: 1 } }]);
  for (const s of ['### Changed (1)', 'chg: in 1 -> 2', '### Added (1)', '- new', '### Removed (1)', '- gone', 'Dropped by the cross-check', 'bad:']) assert.ok(d.includes(s), s);
  assert.match(diff(prev, new Map(Object.entries(JSON.parse(JSON.stringify({})))), []), /Removed/);
  assert.match(diff(undefined, new Map(), []), /No change/);
});
test('guard refuses a tiny or shrunken table', () => {
  const big = (n) => new Map(Array.from({ length: n }, (_, i) => [`m${i}`, { input: 1, output: 2, cache_read: 0, cache_write: 0 }]));
  assert.throws(() => guard(big(5), undefined), /only 5/);
  assert.doesNotThrow(() => guard(big(20), undefined));
  assert.throws(() => guard(big(15), JSON.parse(emit(big(20)))), /not publishing/);
});
