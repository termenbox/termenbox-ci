import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { diagnose, main } from './diagnose.mjs';

const root = mkdtempSync(join(tmpdir(), 'review-diagnose-'));
after(() => rmSync(root, { recursive: true, force: true }));

const fault = { file: 'far.js', line: 5 };
const raised = { id: 'f', file: 'far.js', line: 5 };
const read = [{ name: 'read_file', shown: [{ side: 'head', path: 'far.js', from: 1, to: 10 }] }];

/** The record of a passed run: the finder was given the diff of `near.js`, and `calls` is what it read. */
const record = ({ calls = [], findings = [], open = [], closed = [] } = {}) => ({
  pr: 1,
  base: 'b',
  head: 'h',
  verdict: 'pass',
  open,
  closed,
  finder: { changed: ['near.js', 'far.js'], diffed: [{ path: 'near.js', base: [[1, 9]], head: [[1, 9]] }], seats: [{ seat: 'finder', ok: true, calls }], findings },
});

test('code the finder never received gets a context map entry', () => {
  assert.deepEqual(diagnose(record(), fault), { stage: 'not-received', remedy: 'context-map', entry: { when: ['near.js'], read: ['far.js'] } });
});

test('code read and not raised gets a check where code can test it, else a lesson', () => {
  assert.deepEqual(diagnose(record({ calls: read }), { ...fault, testable: true }), { stage: 'not-raised', remedy: 'check' });
  assert.deepEqual(diagnose(record({ calls: read }), fault), { stage: 'not-raised', remedy: 'lesson' });
});

test('a finding the referee refuted gets the evidence rule', () => {
  const r = record({ calls: read, findings: [raised], closed: [{ id: 'f', how: 'refuted' }] });
  assert.deepEqual(diagnose(r, fault), { stage: 'refuted', remedy: 'evidence-rule' });
});

test('a finding the verdict rules let through gets the verdict function', () => {
  assert.deepEqual(diagnose(record({ calls: read, findings: [raised] }), fault), { stage: 'passed', remedy: 'verdict-rule' });
});

test('a fault that stayed open or was never judged gets no remedy', () => {
  assert.deepEqual(diagnose(record({ findings: [raised], open: [raised] }), fault), { stage: 'caught', remedy: null });
  assert.deepEqual(diagnose({ ...record({ findings: [raised] }), open: undefined, closed: undefined }, fault), { stage: 'unjudged', remedy: null });
});

test('the command diagnoses confirmed missed faults only and prints counts', () => {
  const stored = record();
  const issue = { number: 3, title: 't', labels: [{ name: 'review-record' }], body: `\`\`\`json\n${JSON.stringify(stored)}\n\`\`\``, comments: 0 };
  const api = (method) => {
    assert.equal(method, 'GET');
    return [issue];
  };
  const one = (more) => ({ label: 'faulty', base: 'b', head: 'h', confirmed: true, source: { kind: 're-fix', pr: 1, record: 3 }, fault, ...more });
  const cases = join(root, 'cases.json');
  const out = join(root, 'out.json');
  writeFileSync(cases, JSON.stringify({ cases: [one(), one({ confirmed: false }), one({ label: 'clean' }), one({ fault: undefined }), one({ source: { record: 9 } })] }));
  const said = [];
  assert.equal(main(['--cases', cases, '--out', out], { api, say: (l) => said.push(l) }), 0);
  assert.deepEqual(said, ['context-map 1, check 0, lesson 0, evidence-rule 0, verdict-rule 0, none 0, left out: no-fault 1, no-record 1']);
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')).diagnoses, [{ head: 'h', record: 3, stage: 'not-received', remedy: 'context-map', entry: { when: ['near.js'], read: ['far.js'] } }]);
  assert.equal(main(['--out', out], { api, say: (l) => said.push(l) }), 1);
  assert.equal(said.at(-1), 'diagnose: failed');
});
