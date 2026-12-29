import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

import { save } from './records.mjs';
import { main, report, share } from './report.mjs';

const root = mkdtempSync(join(tmpdir(), 'report-test-'));
after(() => rmSync(root, { recursive: true, force: true }));

/** The review repo as far as `save` writes it and the report reads it. */
function store(runs) {
  const issues = [];
  let at;
  const api = (method, path, body) => {
    if (method === 'GET') return path.includes('labels=review-record&') && path.endsWith('&page=1') ? issues : [];
    if (path.endsWith('/issues')) {
      issues.push({ number: issues.length + 1, body: body.body, labels: body.labels.map((name) => ({ name })), comments: 0, created_at: at });
      return { number: issues.length };
    }
    return {};
  };
  for (const { when = '2026-12-22T10:00:00Z', wrong, ...run } of runs) {
    at = when;
    save(api, { pr: 1, base: 'b', head: 'h', usd: 0.5, ms: 60_000, verdict: 'pass', ...run });
    if (wrong) issues.at(-1).labels.push({ name: 'review-wrong' });
  }
  return api;
}

const WEEK = '2026-12-21';

test('a rate under 20 cases is printed as counts', () => {
  assert.equal(share(3, 19), '3 of 19');
  assert.equal(share(5, 20), '25% (5 of 20)');
  assert.equal(share(0, 0), '0 of 0');
  assert.equal(share(20 / 3, 10), '6.7 of 10');
});

test('the week of live runs, in counts', () => {
  const api = store([
    { verdict: 'block' },
    { verdict: 'block', wrong: true, ms: 120_000 },
    { verdict: 'hold' },
    { verdict: 'no-verdict' },
    { verdict: undefined },
    {},
    { when: '2026-12-28T00:00:00Z', verdict: 'hold' },
    { when: '2026-12-20T23:59:59Z', verdict: 'hold' },
  ]);
  const { week, lines } = report({ api, week: WEEK });
  assert.equal(week, '2026-12-21..2026-12-27');
  assert.deepEqual(lines, [
    'latest replay: not read',
    'live runs: 6',
    'blocks not marked wrong: 1 of 2',
    'held: 1 of 6',
    'no verdict: 2 of 6',
    'time per run: median 60s, longest 120s (6 runs)',
    'cost: $3.00 (6 runs)',
    'passed, then re-fixed or reverted (unconfirmed, all runs so far): not read',
  ]);
});

test('the latest replay: rates from 20 cases, counts below', () => {
  const tally = (n, rate) => ({ blocked: { n, rate } });
  const replay = { part: 'held', summary: { referee: { faulty: tally(20, 0.75), clean: tally(10, 0.1) } } };
  const { lines } = report({ api: store([]), week: WEEK, replay });
  assert.equal(lines[0], 'latest replay (part held): faulty cases stopped 75% (15 of 20); clean cases stopped 1 of 10');
  assert.deepEqual(lines.slice(1, 3), ['live runs: 0', 'blocks not marked wrong: 0 of 0']);
});

test('a passed change that the source later shows faulty is counted', () => {
  const api = store([{}, {}]);
  const found = () => ({ cases: [{ label: 'faulty' }, { label: 'clean' }], left: {} });
  const { lines } = report({ api, week: WEEK, source: 'x', found });
  assert.equal(lines.at(-1), 'passed, then re-fixed or reverted (unconfirmed, all runs so far): 1 of 2');
});

test('the lines go to the file and only a word to the log', () => {
  const out = join(root, 'out.json');
  const replay = join(root, 'replay.json');
  writeFileSync(replay, '{');
  const said = [];
  assert.equal(main(['--out', out, '--week', WEEK, '--replay', replay], { api: store([{}]), say: (l) => said.push(l) }), 0);
  const got = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(got.lines[0], 'latest replay: not read');
  assert.equal(got.lines[1], 'live runs: 1');
  assert.equal(main(['--week', WEEK], { api: store([]), say: (l) => said.push(l) }), 1);
  assert.deepEqual(said, ['report: done', 'report: failed']);
});

test('the digest job that holds the review repo key takes no source checkout and runs none of its scripts', () => {
  const text = readFileSync(new URL('../.github/workflows/dev-digest.yaml', import.meta.url), 'utf8');
  const job = text.slice(text.indexOf('\n  review-lines:'), text.indexOf('\n  digest:'));
  assert.ok(job.includes('review/report.mjs'));
  assert.doesNotMatch(job, /checkout-private|--source/);
});
