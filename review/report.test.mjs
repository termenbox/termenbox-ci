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

test('saved reads give the same report where there is no key', () => {
  const api = store([{}, { verdict: 'block' }]);
  const reads = join(root, 'reads.json');
  const out = join(root, 'replayed.json');
  const methods = [];
  const spy = (m, p, b) => { methods.push(m); return api(m, p, b); };
  assert.equal(main(['--save-reads', reads], { api: spy, say: () => {} }), 0);
  assert.deepEqual([...new Set(methods)], ['GET']);
  const no = () => { throw new Error('no key here'); };
  const found = ({ api: replayed }) => ({ cases: [{ label: replayed === no ? 'clean' : 'faulty' }], left: {} });
  assert.equal(main(['--out', out, '--week', WEEK, '--reads', reads, '--source', 'x'], { api: no, say: () => {}, found }), 0);
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), report({ api, week: WEEK, source: 'x', found }));
});

test('saving the reads takes no source checkout, and a read that was not saved fails', () => {
  const reads = join(root, 'none.json');
  assert.equal(main(['--save-reads', reads, '--source', 'x'], { api: store([]), say: () => {} }), 1);
  writeFileSync(reads, '{}');
  assert.equal(main(['--out', join(root, 'o.json'), '--week', WEEK, '--reads', reads], { api: store([{}]), say: () => {} }), 1);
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

// An allow list: whatever else reaches this job (another checkout, a clone, a script) must be named here first.
function keyJobFaults(text) {
  const job = text.slice(text.indexOf('\n  review-lines:'), text.indexOf('\n  digest:'));
  const uses = [...job.matchAll(/uses: (\S+)/g)].map((m) => m[1].split('@')[0].replace('termenbox/termenbox-ci/.github/actions/', ''));
  const runs = [...job.matchAll(/^( +)(?:- )?run: (\|\n(?:\1 .*\n|\n)+|.*\n)/gm)].flatMap((m) => m[2].replace(/^\|\n/, '').trim().split('\n').map((l) => l.trim()).filter(Boolean));
  const faults = [];
  if (uses.join() !== 'setup-quiet,actions/checkout,actions/setup-node,app-token,actions/upload-artifact,finish') faults.push('uses');
  if (/repository: (?!termenbox\/termenbox-security\n)|\n +ref:/.test(job)) faults.push('checkout');
  const allowed = [
    'node harness/review/report.mjs --save-reads "$RUNNER_TEMP/reads.json"',
    'bash harness/review/hand.sh seal "$RUNNER_TEMP/reads.json" "$RUNNER_TEMP/sealed" digest',
  ];
  if (runs.join('\n') !== allowed.join('\n')) faults.push('run');
  return faults;
}

test('the digest job that holds the review repo key runs only this repo, step by step', () => {
  const text = readFileSync(new URL('../.github/workflows/dev-digest.yaml', import.meta.url), 'utf8');
  assert.deepEqual(keyJobFaults(text), []);
  const at = '      - uses: actions/setup-node';
  const broken = (from, to) => keyJobFaults(text.slice(0, text.indexOf('\n  review-lines:')) + text.slice(text.indexOf('\n  review-lines:')).replace(from, to));
  assert.deepEqual(broken(at, `      - uses: actions/checkout@abc\n        with:\n          repository: termenbox/termenbox-source\n${at}`), ['uses', 'checkout']);
  assert.deepEqual(broken('          path: harness\n', '          path: harness\n          repository: termenbox/termenbox-source\n'), ['checkout']);
  assert.deepEqual(broken(at, `      - run: git clone x source && node source/scripts/x.mjs\n${at}`), ['run']);
  assert.deepEqual(broken(at, `      - uses: ./source/action\n${at}`), ['uses']);
  assert.deepEqual(broken('"$RUNNER_TEMP/sealed" digest\n', '"$RUNNER_TEMP/sealed" digest\n          git clone x source\n'), ['run']);
  assert.deepEqual(broken('reads.json"\n', 'reads.json" --source source\n'), ['run']);
  assert.deepEqual(broken('"$RUNNER_TEMP/sealed" digest\n', '"$RUNNER_TEMP/sealed" digest\n\n          git clone x source\n'), ['run']);
});

// Every step of the digest job in order, with the secrets it is handed: source scripts run from "Write the lines" on.
function digestSteps(text) {
  const job = text.slice(text.indexOf('\n  digest:'));
  return job.split(/^ {6}- /m).slice(1).map((step) => {
    const label = /^(?:[\s\S]*?\n {8})?name: (.+)$/m.exec(step)?.[1] ?? /uses: (\S+?)@/.exec(step)?.[1].split('/').at(-1);
    const secrets = [...new Set([...step.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]))].sort();
    return [label, ...secrets].join(' ');
  });
}

test('the digest job computes the lines with no review repo key, and no step gains a secret', () => {
  const text = readFileSync(new URL('../.github/workflows/dev-digest.yaml', import.meta.url), 'utf8');
  const reporter = 'REPORTER_APP_ID REPORTER_APP_KEY';
  assert.deepEqual(digestSteps(text), [
    'setup-quiet',
    `checkout-private ${reporter}`,
    'setup-node',
    `Token to read pull requests of the source repo ${reporter}`,
    'Fetch the release tags (the checkout takes none)',
    'checkout',
    'download-artifact',
    'Open the reads of the review repo DIGEST_OPEN_KEY',
    'Write the lines about the reviewer',
    'Remove the reads of the review repo',
    'Read the digest numbers',
    'Install the PDF renderer',
    'Render the PDF',
    'Send it to Telegram TELEGRAM_BOT_TOKEN TELEGRAM_CHAT_ID',
    `finish ${reporter} TELEGRAM_BOT_TOKEN TELEGRAM_CHAT_ID`,
  ]);
  const job = text.slice(text.indexOf('\n  digest:'));
  // the digest job runs source scripts: the key that opens the sealed logs stays out of it
  assert.doesNotMatch(job, /LOG_OPEN_KEY/);
  assert.doesNotMatch(job, /environment:|^ {4}env:/m);
  // harness/ is this repo only when its checkout ran; otherwise the key is handed to no script of that path
  assert.match(job, /\n {8}id: harness\n {8}if: needs\.review-lines\.result == 'success'\n/);
  assert.match(job, /name: Open the reads of the review repo\n {8}if: steps\.harness\.outcome == 'success'\n/);
  assert.match(job, /name: Remove the reads of the review repo\n {8}if: always\(\)\n {8}run: rm -rf "\$RUNNER_TEMP\/reads\.json" "\$RUNNER_TEMP\/sealed"\n/);
  assert.match(job, /reads\.json "\$RUNNER_TEMP\/reads\.json" digest \|\| rm -f "\$RUNNER_TEMP\/reads\.json"\n {10}rm -rf "\$RUNNER_TEMP\/sealed"\n/);
});

test('without a source checkout the report never looks for outcomes', () => {
  let looked = 0;
  report({ api: () => [], week: '2026-12-21', found: () => { looked += 1; return { cases: [] }; } });
  assert.equal(looked, 0);
});
