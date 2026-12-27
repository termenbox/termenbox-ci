import assert from 'node:assert/strict';
import test from 'node:test';
import { clear, effects, judge, verdict } from './verdict.mjs';

const files = { h1: 'a\nbad()\nc', h2: 'a\nbad()\nc\nd', h3: 'a\ngood()\nc', base: 'a\nold()\nc' };
const read = (sha, p) => (p === 'x.js' ? files[sha] ?? null : null);
const f = (more = {}) => ({ id: 'f1', severity: 'important', file: 'x.js', line: 2, failure: 'throws', ...more });
const seats = [{ seat: 'finder', ok: true, covered: ['x.js'] }, { seat: 'referee', ok: true }];
const run = (open, findings, answers, head = 'h1') => judge({ open, findings, answers: answers ?? [], head, base: 'base', read });
const v = (open, more = {}) => verdict({ open, wanted: [], models: true, seats, changed: ['x.js'], asked: [], malformed: false, ...more }).verdict;
const cite = { file: 'x.js', line: 2 };

test('one rule each, in order', () => {
  const sec = run([], [f({ security: true })], []).open;
  const confirmed = run([], [f()], [{ id: 'f1', mark: 'confirmed', cite }]).open;
  const unsure = run([], [f()], [{ id: 'f1', mark: 'unsure' }]).open;
  const failed = [{ seat: 'finder', ok: false }];
  assert.equal(v(sec, { seats: failed, gates: { g: 'fail' } }), 'hold'); // security outranks all
  assert.equal(v([], { gates: { g: 'fail' }, seats: failed }), 'block');
  assert.equal(v(null), 'no-verdict');
  assert.equal(v(null, { gates: { g: 'fail' } }), 'block');
  assert.equal(v([], { unreadable: true }), 'no-verdict');
  assert.equal(v([], { wanted: undefined }), 'no-verdict');
  assert.equal(v([], { changed: [] }), 'no-verdict');
  assert.equal(v(unsure, { items: [{ item: 'a', state: 'unmet' }] }), 'hold');
  assert.equal(v([], { wanted: ['g'] }), 'no-verdict');
  assert.equal(v(confirmed, { seats: failed }), 'no-verdict');
  assert.equal(v([], { seats: [seats[0]] }), 'no-verdict');
  assert.equal(v([], { changed: ['x.js', 'y.js'] }), 'no-verdict');
  assert.equal(v([], { passes: 2 }), 'no-verdict');
  assert.equal(v(confirmed), 'block');
  assert.equal(v([], { items: [{ item: 'a', state: 'unmet' }] }), 'hold');
  assert.equal(v(unsure), 'hold');
  assert.equal(v([], { items: [{ item: 'a', state: 'met' }] }), 'hold'); // met without evidence
  assert.equal(v([]), 'pass');
});

test('no answer, a bad citation or an unplaced finding never passes', () => {
  assert.equal(v(run([], [f()], []).open), 'hold');
  assert.equal(v(run([], [f()], [{ id: 'f1', mark: 'refuted' }]).open), 'hold');
  assert.equal(v(run([], [f()], [{ id: 'f1', mark: 'refuted', cite: { file: 'x.js', line: 99 } }]).open), 'hold');
  assert.equal(v(run([], [f({ line: 99 })], [{ id: 'f1', mark: 'confirmed', cite }]).open), 'hold');
  assert.equal(v(run([], [f({ severity: 'huge' })], []).open), 'hold');
  assert.deepEqual(run([], [f({ severity: 'nit', line: 99 })], []), { open: [], nits: [], closed: [], unreadable: false, malformed: false });
  for (const mark of ['refuted', 'fixed']) assert.equal(v(run([], [f({ line: 99 })], [{ id: 'f1', mark, cite }], 'h3').open), 'hold');
  const invented = { id: 'm', severity: 'important', missing: 'x', intent: 'invented' };
  assert.equal(run([], [invented], []).open[0].valid, false);
  assert.equal(judge({ open: [], findings: [{ ...invented, intent: 'must x' }], answers: [], head: 'h1', base: 'base', read, intentText: 'it must x' }).open[0].valid, true);
  // bad input loses no finding
  const lost = run(null, [f({ security: true })], null);
  assert.deepEqual([lost.unreadable, lost.open[0].security], [true, true]);
  assert.equal(v(lost.open, { unreadable: true }), 'hold');
  assert.equal(run([], [null, f(), f({ line: 3 })], undefined).open.length, 3);
  assert.equal(run([], [f({ severity: 'nit' })], [{ id: 'f1', mark: 'confirmed', security: true, cite }]).open.length, 1);
});

test('a finding stays open until refuted, fixed on a later head, or cleared', () => {
  assert.equal(run([], [f()], [{ id: 'f1', mark: 'refuted', cite }]).open.length, 0);
  const open = run([], [f()], [{ id: 'f1', mark: 'confirmed', cite }]).open;
  const stays = (head, mark, o = open) => v(run(o, [], [{ id: 'f1', mark, cite }], head).open);
  assert.equal(v(run(open, [], [], 'h2').open), 'block'); // a later head that drops it
  assert.equal(stays('h1', 'fixed'), 'block'); // a retry fixes nothing
  assert.equal(stays('h2', 'fixed'), 'block'); // the code is still there
  assert.equal(stays('h2', 'refuted'), 'block'); // confirmed is not refuted later
  assert.equal(stays('h3', 'fixed'), 'pass');
  const gone = run([], [f({ base: true })], [{ id: 'f1', mark: 'confirmed', cite }]).open; // old() was removed
  assert.equal(stays('h3', 'fixed', gone), 'block');
  assert.equal(run(open, [f({ line: 3 })], [], 'h2').open.length, 2);
  // a removed file fixes, an unreadable one and a head-less citation do not
  const at = (value) => judge({ open, answers: [{ id: 'f1', mark: 'fixed', cite: { file: 'y.js', line: 1 } }], head: 'h9', base: 'base', read: (sha, p) => (p === 'y.js' ? 'z' : sha === 'h9' ? value : read(sha, p)) }).open.length;
  assert.deepEqual([at(false), at(null)], [0, 1]);
  assert.equal(run(open, [], [{ id: 'f1', mark: 'fixed', cite: { ...cite, base: true } }], 'h3').open.length, 1);
  // another copy of the line going away is not a fix
  const two = { r1: 'bad()\nx\ny\nbad()', r2: 'bad()\nx\ny' };
  const rd = (sha) => two[sha];
  const first = judge({ open: [], findings: [f({ line: 1 })], answers: [], head: 'r1', read: rd }).open;
  assert.equal(judge({ open: first, answers: [{ id: 'f1', mark: 'fixed', cite: { file: 'x.js', line: 1 } }], head: 'r2', read: rd }).open.length, 1);
  assert.equal(run(open, [f({ severity: 'nit' })], [], 'h2').open[0].mark, 'confirmed');
  const sec = run([], [f({ security: true })], []).open;
  assert.equal(stays('h3', 'fixed', sec), 'hold');
  assert.equal(stays('h1', 'refuted', sec), 'hold');
  const cleared = clear(sec, { head: 'h1', attestation: 'word-1' });
  assert.equal(v(cleared.open), 'pass');
  assert.equal(cleared.closed[0].how, 'owner');
  assert.throws(() => clear(null, { head: 'h1', attestation: 'w' }));
});

test('open findings count on a head no model reviews', () => {
  const open = run([], [f()], [{ id: 'f1', mark: 'confirmed', cite }]).open;
  assert.equal(verdict({ open, wanted: [], models: false, skipped: 'docs-only' }).verdict, 'block');
  assert.equal(verdict({ open: [], wanted: [], models: false, skipped: 'docs-only' }).verdict, 'pass');
  assert.equal(verdict({ open: [], wanted: [], models: false }).verdict, 'no-verdict');
  assert.equal(verdict({ open: [], wanted: ['price'], gates: { price: 'pass' }, models: false }).verdict, 'pass');
});

test('effects per verdict', () => {
  const of = (x, more = {}) => effects({ verdict: x }, { open: [], advisory: false, ...more });
  assert.deepEqual(of('pass').records, [{ verdict: 'PASS', findings: [] }]);
  assert.equal(of('pass', { passes: 2 }).records.length, 2);
  assert.equal(of('pass', { nits: [{ id: 'n' }] }).records[0].verdict, 'NOTES');
  assert.equal(of('pass', { models: false }).records.length, 0);
  assert.equal(of('block', { gates: { g: 'fail' } }).records[0].findings[0].severity, 'important');
  assert.equal(of('hold').records[0].verdict, 'HOLD');
  assert.deepEqual([of('no-verdict').records.length, of('no-verdict').ledger, of('no-verdict', { gaveUp: true }).ledger], [0, null, 'NONE']);
  const adv = effects({ verdict: 'hold' }, { open: [{ id: 's', security: true }] });
  assert.deepEqual([adv.records.length, adv.securityCard, adv.ledger], [0, true, 'HOLD']);
});

test('a finder or referee answer that is not a list, or a short item list, never passes', () => {
  for (const findings of [undefined, {}, 'none']) {
    const out = judge({ open: [], findings, answers: [], head: 'h1', base: 'base', read });
    assert.equal(v(out.open, { malformed: out.malformed }), 'no-verdict');
  }
  assert.equal(run([], [], []).malformed, false);
  assert.equal(v([], { asked: undefined }), 'no-verdict');
  assert.equal(v([], { items: [], asked: ['a'] }), 'hold');
  assert.equal(v([], { items: [{ item: 'a', state: 'met', evidence: 'x.js:2' }], asked: ['a', 'b'] }), 'hold');
  assert.equal(v([], { items: [{ item: 'a', state: 'met', evidence: 'x.js:2' }], asked: ['a'] }), 'pass');
  assert.equal(v([], { passes: null }), 'no-verdict');
});

test('a blank or comment line next to the cited line is not a fix', () => {
  const tree = { r1: 'a\nbad()\nc', r2: 'a\n\n// note\nbad()\n# note\nc', r3: 'a\nif (ok)\nbad()\nc' };
  const rd = (sha) => tree[sha];
  const open = judge({ open: [], findings: [f()], answers: [], head: 'r1', read: rd }).open;
  const after = (head, line) => judge({ open, findings: [], answers: [{ id: 'f1', mark: 'fixed', cite: { file: 'x.js', line } }], head, read: rd }).open.length;
  assert.equal(after('r2', 4), 1);
  assert.equal(after('r3', 3), 0); // a guard is a change
});

test('a malformed stored entry makes the store unreadable', () => {
  const good = run([], [f()], []).open[0];
  for (const bad of [{ id: 'z' }, 'z', null, good]) {
    const out = run([good, bad], [], []);
    assert.equal(out.unreadable, true);
    assert.equal(v(out.open, { unreadable: out.unreadable }), 'no-verdict');
  }
});

test('two answers for one id decide nothing', () => {
  const answers = [{ id: 'f1', mark: 'confirmed', cite }, { id: 'f1', mark: 'refuted', cite }];
  assert.equal(v(run([], [f()], answers).open), 'hold');
});

test('unchanged code never counts as changed, whatever the cited line is', () => {
  for (const line of ['// TODO', '', '# Heading', '* 2', '/* x */ run()', 'bad()']) {
    const rd = () => `a\n\n${line}\n\n// note\nc`;
    for (const base of [false, true]) {
      const open = judge({ open: [], findings: [f({ line: 3, base })], answers: [], head: 'r1', base: 'b', read: rd }).open;
      const out = judge({ open, findings: [], answers: [{ id: 'f1', mark: 'fixed', cite: { file: 'x.js', line: 3 } }], head: 'r2', base: 'b', read: rd });
      assert.equal(out.open.length, 1, `${line} base=${base}`);
    }
  }
});

test('code that starts like a comment is still code', () => {
  const rd = (sha) => `bad()\n${sha === 'r1' ? '/* x */ run(1)' : '/* x */ run(2)'}`;
  const open = judge({ open: [], findings: [f({ line: 1 })], answers: [], head: 'r1', read: rd }).open;
  assert.equal(judge({ open, findings: [], answers: [{ id: 'f1', mark: 'fixed', cite: { file: 'x.js', line: 1 } }], head: 'r2', read: rd }).open.length, 0);
});

test('a missing referee answer list, a half entry and a dropped security mark fail closed', () => {
  assert.equal(judge({ open: [], findings: [], head: 'h1', base: 'base', read }).malformed, true);
  assert.equal(v([], { malformed: undefined }), 'no-verdict');
  assert.equal(run([{ id: 'z', severity: 'important', security: false, valid: true }], [], []).unreadable, true);
  const out = run([], [f()], [{ id: 'f1', mark: 'confirmed', security: true, cite }, { id: 'f1', mark: 'refuted', cite }]);
  assert.equal(out.open[0].security, true);
});

test('a null beside an answer without an id throws nothing', () => {
  assert.equal(run([], [f()], [{}, null]).open.length, 1);
});

test('a finding about removed code closes only on the owner\'s word', () => {
  const rd = (sha) => ({ b: 'if (!ok)\nreturn;', r1: 'x', r2: 'x\nif (!ok)\nreturn;' })[sha];
  const open = judge({ open: [], findings: [f({ base: true, line: 1 })], answers: [], head: 'r1', base: 'b', read: rd }).open;
  const out = judge({ open, findings: [], answers: [{ id: 'f1', mark: 'fixed', cite: { file: 'x.js', line: 2 } }], head: 'r2', base: 'b', read: rd });
  assert.equal(out.open.length, 1);
  assert.equal(clear(out.open, { head: 'r2', attestation: 'word-1' }).open.length, 0);
});

test('the same words about removed code are a different finding', () => {
  const open = run([], [f()], []).open;
  assert.equal(run(open, [f({ base: true })], []).open.length, 2);
});

test('a gate that holds never passes', () => {
  const gates = { g: 'hold' };
  const of = (open, more = {}) => verdict({ open, wanted: ['g'], gates, models: true, seats, changed: ['x.js'], asked: [], malformed: false, ...more });
  assert.deepEqual(of([]), { verdict: 'hold', why: 'gate' });
  assert.deepEqual(of([], { models: false }), { verdict: 'hold', why: 'gate' });
  assert.deepEqual(of(run([], [f({ security: true })], []).open), { verdict: 'hold', why: 'security' });
  assert.deepEqual(of([], { gates: { g: 'hold', h: 'fail' } }), { verdict: 'block', why: 'gate' });
  assert.equal(of([], { unreadable: true }).verdict, 'no-verdict');
  assert.equal(of([], { gates: { g: 'hold', h: 'unreadable' } }).why, 'gate-missing');
  assert.equal(of([], { wanted: ['g', 'h'] }).why, 'gate-missing');
  assert.equal(of(run([], [f()], [{ id: 'f1', mark: 'confirmed', cite }]).open).verdict, 'block');
  const out = effects({ verdict: 'hold' }, { open: [], gates, advisory: false });
  assert.deepEqual(out, { records: [{ verdict: 'HOLD', findings: [{ severity: 'important', security: false, gate: 'g' }] }], securityCard: false, ledger: 'HOLD' });
});

test('an unmet item only the referee reports holds; raised by the finder and confirmed it blocks', () => {
  const items = [{ item: 'a', state: 'unmet' }];
  assert.equal(v([], { items, asked: ['a'] }), 'hold');
  const missing = { id: 'm', severity: 'important', missing: 'a', intent: 'must a' };
  const open = judge({ open: [], findings: [missing], answers: [{ id: 'm', mark: 'confirmed', cite }], head: 'h1', base: 'base', read, intentText: 'it must a' }).open;
  assert.equal(v(open, { items, asked: ['a'] }), 'block');
  assert.equal(effects({ verdict: 'hold' }, { open: [], items, advisory: false }).records[0].findings[0].item, 'a');
});
