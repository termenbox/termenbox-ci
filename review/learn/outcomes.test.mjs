import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';

import { main as post } from '../post.mjs';
import { save, WRONG } from '../records.mjs';
import { clear } from '../verdict.mjs';
import { main, outcomes } from './outcomes.mjs';

const root = mkdtempSync(join(tmpdir(), 'review-learn-'));
after(() => rmSync(root, { recursive: true, force: true }));

// a stand-in for the flow code of the source: the same exports, nothing is a stop
const FLOW = {
  '.github/process.json': JSON.stringify({ owner_login: 'owner', agent_app: 'agent[bot]' }),
  'scripts/check-security-surface.mjs': '',
  'scripts/flow.mjs': 'export const CONFIG = {}, baseContext = () => ({}), changesBetween = () => [], diffContext = (b) => b, classify = () => ({});\n',
};

const dir = join(root, 'repo');
mkdirSync(dir);
const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
const commit = (message, files) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git('add', '-A');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
};
git('init', '-q');
const sha = { root: commit('chore: start', FLOW) };
sha[1] = commit('feat: one (#1)', { 'a.js': '1\n' });
sha[2] = commit('feat: two (#2)', { 'b.js': '1\n' });
sha[3] = commit('feat: three (#3)', { 'c.js': '1\n' });
sha[4] = commit('fix: again (#4)\n\nRe-fixes: #1, #2', { 'a.js': '2\n' });
sha[5] = commit('Revert "feat: three (#3)" (#5)', { 'c.js': '0\n' });
sha[6] = commit('docs: six (#6)', { 'd.md': '1\n' });
commit('fix: six (#7)\n\nRe-fixes: #6', { 'd.md': '2\n' });

/** A stand-in for the private review repo; it takes what the harness writes and hands it back. */
function review() {
  const issues = [];
  const writes = [];
  const api = (method, path, body) => {
    assert.ok(path.startsWith('repos/termenbox/termenbox-security/'), 'nothing leaves the review repo');
    const url = new URL(path, 'https://x/');
    const [, number, sub] = /\/issues(?:\/(\d+))?(?:\/(comments|labels))?/.exec(url.pathname) ?? [];
    const issue = issues[Number(number) - 1];
    if (method === 'GET') {
      if (url.searchParams.get('page') !== '1') return [];
      if (sub === 'comments') return issue.texts.map((t) => ({ body: t }));
      const label = url.searchParams.get('labels');
      return issues.filter((i) => i.labels.some((l) => l.name === label)).map((i) => ({ ...i, comments: i.texts.length }));
    }
    writes.push(method);
    if (!number && path.endsWith('/issues')) {
      return { number: issues.push({ number: issues.length + 1, title: body.title, body: body.body, labels: body.labels.map((name) => ({ name })), texts: [] }) };
    }
    if (sub === 'comments') issue.texts.push(body.body);
    else if (sub === 'labels' && method === 'POST') issue.labels.push(...body.labels.map((name) => ({ name })));
    else if (method === 'DELETE') issue.labels = issue.labels.filter((l) => !path.endsWith(`/${l.name}`));
    else if (issue && body.body !== undefined) issue.body = body.body;
    return {};
  };
  /** One run's record, written the way the posting job writes it; returns its issue. */
  const record = (pr, verdict, more = {}) => {
    save(api, { v: 1, pr, base: sha.root, head: String(pr).repeat(40), verdict, closed: [], incomplete: [], ...more });
    return issues.at(-1);
  };
  return { issues, writes, api, record };
}

const run = (r) => outcomes({ api: r.api, source: dir, ref: 'HEAD' });
const HEAD = (pr) => String(pr).repeat(40);

test('a re-fix or revert of a passed change is a faulty candidate', () => {
  const r = review();
  r.record(1, 'pass');
  r.record(3, 'pass');
  const { cases } = run(r);
  assert.deepEqual(cases, [
    { label: 'faulty', base: sha.root, head: sha[1], confirmed: false, source: { kind: 're-fix', pr: 1, by: [{ pr: 4, sha: sha[4] }], record: 1 } },
    { label: 'faulty', base: sha[2], head: sha[3], confirmed: false, source: { kind: 'revert', pr: 3, by: [{ pr: 5, sha: sha[5] }], record: 2 } },
  ]);
});

test('a later fix of a change that was not passed, or has no record, is no missed fault', () => {
  const r = review();
  r.record(1, 'pass');
  r.record(1, 'block'); // the last run of the change is what counts
  const { cases, left } = run(r);
  assert.deepEqual(cases, []);
  assert.equal(left['not-passed'], 1);
  assert.equal(left['no-record'], 2);
});

test('the wrong mark gives a clean candidate for a block or hold and a faulty one for a pass', () => {
  const r = review();
  for (const [pr, verdict] of [[20, 'block'], [7, 'hold'], [8, 'pass'], [9, 'block']]) {
    const issue = r.record(pr, verdict);
    if (pr !== 9) issue.labels.push({ name: WRONG });
  }
  const { cases } = run(r);
  assert.deepEqual(cases.map((c) => [c.label, c.head, c.confirmed, c.source]), [
    ['clean', HEAD(20), false, { kind: 'review-wrong', pr: 20, record: 1 }],
    ['clean', HEAD(7), false, { kind: 'review-wrong', pr: 7, record: 2 }],
    ['faulty', HEAD(8), false, { kind: 'review-wrong', pr: 8, record: 3 }],
  ]);
});

test('a finding the referee refuted on a passed head is a clean candidate, a fixed one is not', () => {
  const r = review();
  r.record(20, 'pass', { closed: [{ id: 'a', how: 'refuted', head: HEAD(20) }] });
  r.record(7, 'pass', { closed: [{ id: 'a', how: 'fixed', head: HEAD(7) }] });
  r.record(8, 'block', { closed: [{ id: 'a', how: 'refuted', head: HEAD(8) }] });
  assert.deepEqual(run(r).cases, [{ label: 'clean', base: sha.root, head: HEAD(20), confirmed: false, source: { kind: 'refuted', pr: 20, record: 1 } }]);
});

test('a change a later fix names is never proposed as clean', () => {
  const r = review();
  r.record(1, 'block').labels.push({ name: WRONG });
  r.record(2, 'pass', { closed: [{ id: 'a', how: 'refuted', head: HEAD(2) }] });
  assert.deepEqual(run(r).cases.map((c) => [c.label, c.source.kind, c.source.pr]), [['faulty', 're-fix', 2]]);
});

test('a change a later fix names is not clean though no case is made of it', () => {
  const r = review();
  r.record(6, 'block').labels.push({ name: WRONG });
  assert.deepEqual(run(r).cases, []);
});

test('a head no model looked at is no missed fault', () => {
  const r = review();
  r.record(1, 'pass', { finder: { skipped: 'hard-stop' } });
  r.record(8, 'pass', { finder: { skipped: 'docs-only' } }).labels.push({ name: WRONG });
  const { cases, left } = run(r);
  assert.deepEqual(cases, []);
  assert.equal(left['no-model'], 1);
});

test('a carried record counts as the review it carries', () => {
  const carried = { finder: { skipped: 'carried' } };
  const r = review();
  // the case points at the record of the review that looked at the change
  r.record(1, 'pass');
  r.record(1, 'pass', { head: 'c'.repeat(40), finder: { skipped: 'carried', from: HEAD(1) } });
  r.record(3, 'pass', carried);
  r.record(8, 'pass', carried).labels.push({ name: WRONG });
  const { cases, left } = run(r);
  assert.deepEqual(cases.map((c) => [c.label, c.source.kind, c.source.pr]), [['faulty', 're-fix', 1], ['faulty', 'revert', 3], ['faulty', 'review-wrong', 8]]);
  assert.equal(left['no-model'], 0);
  assert.equal(cases[0].source.record, 1);
});

test('an owner override in the findings store is a wrong-block candidate', () => {
  const r = review();
  const out = mkdtempSync(join(root, 'job-'));
  const seats = (seat) => [{ seat, ok: true }];
  const finding = { severity: 'important', security: false, file: 'a.js', line: 1, failure: 'x' };
  writeFileSync(join(out, 'finder.json'), JSON.stringify({ pr: 20, base: sha.root, head: sha[1], changed: ['a.js'], passes: 1, seats: seats('finder'), findings: [finding] }));
  writeFileSync(join(out, 'referee.json'), JSON.stringify({ head: sha[1], storeRead: true, seats: seats('referee'), answers: [], items: [] }));
  assert.equal(post({ REVIEW_PR: '20', REVIEW_OUT: out, REVIEW_GIT_DIR: join(dir, '.git'), RUNNER_TEMP: out }, { api: r.api, say: () => {} }), 0);
  const [store] = r.issues;
  const state = JSON.parse(store.body.slice(store.body.indexOf('```json\n') + 8, store.body.lastIndexOf('\n```')));
  assert.equal(state.open.length, 1);
  const cleared = clear(state.open, { head: sha[1], attestation: 'merge 20' });
  r.api('PATCH', 'repos/termenbox/termenbox-security/issues/1', { body: `\`\`\`json\n${JSON.stringify({ ...state, ...cleared })}\n\`\`\`` });
  r.record(20, 'block', { head: sha[1] });
  assert.deepEqual(run(r).cases, [{ label: 'clean', base: sha.root, head: sha[1], confirmed: false, source: { kind: 'override', pr: 20, record: 2 } }]);
});

test('a record of several parts is read whole, past other comments; a damaged or partial one is counted', () => {
  const r = review();
  const long = r.record(20, 'block', { why: 'y'.repeat(130_000) });
  assert.equal(long.texts.length, 2);
  long.texts.push('the owner says why it was wrong');
  long.labels.push({ name: WRONG });
  r.record(7, 'block').body = '```json\n{\n```';
  r.record(8, 'block').labels.push({ name: 'review-record-partial' }, { name: WRONG });
  const { cases, left } = run(r);
  assert.deepEqual(cases.map((c) => c.source.pr), [20]);
  assert.equal(left.unreadable, 2);
});

test('the command writes the candidates to the named file, prints counts and only reads the review repo', () => {
  const r = review();
  r.record(1, 'pass');
  r.writes.length = 0;
  const out = join(root, 'cases.json');
  const said = [];
  assert.equal(main(['--source', dir, '--ref', 'HEAD', '--out', out], { api: r.api, say: (l) => said.push(l) }), 0);
  assert.deepEqual(said, ['faulty 1, clean 0, left out: no-record 2, not-passed 0, no-model 0, unreadable 0']);
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).cases.length, 1);
  assert.deepEqual(r.writes, []);
  assert.equal(main(['--out', out], { api: r.api, say: (l) => said.push(l) }), 1);
  assert.equal(said.at(-1), 'outcomes: failed');
});
