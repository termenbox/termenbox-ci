import test from 'node:test';
import assert from 'node:assert/strict';
import { prices } from './prices.mjs';

const entry = (i, o, extra = {}) => ({ mode: 'chat', input_cost_per_token: i, output_cost_per_token: o, cache_read_input_token_cost: 0, cache_creation_input_token_cost: 0, ...extra });
const BASE = Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`m${n}`, entry(1e-6, 2e-6)]));
const text = (o) => (typeof o === 'string' || o === false || o === null ? o : JSON.stringify(o));

function run(head, { base = BASE, anchor = base, changed = ['prices.json'] } = {}) {
  const trees = { a: anchor, b: base, h: head };
  const read = (sha, path) => (path === 'prices.json' ? text(trees[sha] ?? null) : null);
  return prices({ changed, base: 'b', head: 'h', anchor: 'a', read });
}
const withModel = (e) => ({ ...BASE, m0: e });

test('a small move and a few new models pass', () => {
  assert.deepEqual(run({ ...withModel(entry(1.2e-6, 2e-6)), n: entry(1e-6, 1e-6) }), { result: 'pass', why: [] });
});

const gives = (result) => (name, head, want, over) => test(name, () => {
  const r = run(head, over);
  assert.equal(r.result, result);
  assert.match(r.why.join('\n'), want);
});
const blocks = gives('fail');
const holds = gives('hold');
holds('jump up', withModel(entry(2.1e-6, 2e-6)), /m0 input_cost_per_token: jump/);
holds('jump down', withModel(entry(1e-6, 0.9e-6)), /m0 output_cost_per_token: jump/);
holds('a price becomes zero', withModel(entry(0, 2e-6)), /jump/);
holds('a zero cache price becomes non-zero', withModel(entry(1e-6, 2e-6, { cache_read_input_token_cost: 1e-7 })), /jump/);
holds('drift in small steps', withModel(entry(5e-6, 2e-6)), /drift/, { base: withModel(entry(3e-6, 2e-6)), anchor: BASE });
blocks('a new model above the ceiling', { ...BASE, n: entry(1, 1e-6) }, /ceiling/);
holds('dropped model', Object.fromEntries(Object.entries(BASE).slice(1)), /m0: dropped/);
holds('too many new models', { ...BASE, x: entry(1e-6, 1e-6), y: entry(1e-6, 1e-6), z: entry(1e-6, 1e-6) }, /new models/);
holds('a price change for a model the anchor does not have', withModel(entry(1.1e-6, 2e-6)), /m0 input_cost_per_token: not in the anchor/, { anchor: Object.fromEntries(Object.entries(BASE).slice(1)) });
test('an unchanged model the anchor does not have passes', () => {
  assert.equal(run(BASE, { anchor: Object.fromEntries(Object.entries(BASE).slice(1)) }).result, 'pass');
});
blocks('a broken price outranks a move', { ...withModel(entry(2.1e-6, 2e-6)), m1: entry(-1, 2e-6) }, /not a price/);
blocks('duplicate key', JSON.stringify(BASE).replace('{', `{"m1":${JSON.stringify(entry(9, 9))},`), /duplicate key/);
blocks('duplicate key spelled with an escape', JSON.stringify(BASE).replace('"mode"', '"\\u006dode":"chat","mode"'), /duplicate key/);
blocks('negative value', withModel(entry(-1e-6, 2e-6)), /m0 input_cost_per_token: not a price/);
blocks('infinite value', JSON.stringify(BASE).replace('0.000001', '1e999'), /not a price/);
blocks('string value', withModel(entry('0.000001', 2e-6)), /not a price/);
blocks('unknown field', withModel(entry(1e-6, 2e-6, { extra: 1 })), /m0: wrong fields/);
blocks('wrong mode', withModel(entry(1e-6, 2e-6, { mode: 'x' })), /m0: wrong fields/);
blocks('extra file', BASE, /only prices\.json/, { changed: ['prices.json', 'x.sh'] });
blocks('another file alone', BASE, /only prices\.json/, { changed: ['README.md'] });
blocks('table removed', false, /removed/);
blocks('head does not parse', '{', /does not parse/);
blocks('head is not a table', '[]', /not a table/);

test('what cannot be read never passes', () => {
  for (const r of [
    run(null), run(BASE, { base: null, anchor: BASE }), run(BASE, { base: '{', anchor: BASE }), run(BASE, { anchor: null }),
    run(BASE, { anchor: false }), run(BASE, { base: '[]', anchor: BASE }), run(BASE, { base: { m0: 1 }, anchor: BASE }),
    run(BASE, { changed: null }), run(BASE, { changed: [] }),
    prices({ changed: ['prices.json'], base: 'b', head: 'h', read: () => { throw new Error('x'); } }),
  ]) assert.equal(r.result, 'unreadable');
});
