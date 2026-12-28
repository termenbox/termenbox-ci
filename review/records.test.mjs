import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

import { main as post } from './post.mjs';
import { assemble, build, cost, hunks, main, place, save } from './records.mjs';
import { main as stage } from './run.mjs';

const root = mkdtempSync(join(tmpdir(), 'records-test-'));
after(() => rmSync(root, { recursive: true, force: true }));
const KEY = 'sk-test-0123456789abcdef';
const SHAPED = 'sk-ant-abcdefgh12345678';

const repo = join(root, 'repo');
mkdirSync(repo);
const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
const commit = (files) => {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, name), text);
  git('add', '-A');
  git('commit', '-qm', 'c');
  return git('rev-parse', 'HEAD');
};
const lines = (n, at = {}) => Array.from({ length: n }, (_, i) => at[i + 1] ?? `line ${i + 1}`).join('\n');
git('init', '-q');
// a stand-in for the flow code of the source's base: nothing is a stop
mkdirSync(join(repo, '.github'));
mkdirSync(join(repo, 'scripts'));
const flow = {
  '.github/process.json': JSON.stringify({ owner_login: 'owner', agent_app: 'agent[bot]' }),
  'scripts/check-security-surface.mjs': '',
  'scripts/flow.mjs': 'export const CONFIG = {}, baseContext = () => ({}), changesBetween = () => [], diffContext = (b) => b, classify = () => ({});\n',
};
const base = commit({ ...flow, 'changed.js': lines(60), 'read.js': lines(60), 'unseen.js': lines(60) });
const head = commit({ 'changed.js': lines(60, { 5: `const k = '${SHAPED}';` }) });

/** A finder that reads lines 1 to 20 of `read.js` and raises `finding`; a referee that marks each finding `mark`. */
function model(finding, mark, { look = { name: 'read_file', input: { side: 'head', path: './read.js', from: 1, to: 20 } }, reply, fail } = {}) {
  return {
    messages: {
      stream(request) {
        const finder = !!request.output_config.format.schema.properties.findings;
        const usage = { input_tokens: 1000, output_tokens: 100 };
        const call = { stop_reason: 'tool_use', usage, content: [{ type: 'tool_use', id: 't1', ...look }] };
        const given = finder ? [] : JSON.parse(request.messages[0].content).findings;
        const value = finder ? { findings: finding ? [finding] : [] } : { answers: given.map((f) => ({ id: f.id, mark, cite: { file: f.file, line: f.line } })), items: [] };
        const done = { stop_reason: 'end_turn', usage, content: [{ type: 'text', text: (finder ? reply : undefined) ?? JSON.stringify(value) }] };
        return {
          finalMessage: async () => {
            if (request.messages.length === 1) return call;
            if (finder && fail) throw Object.assign(new Error('x'), { status: 500 });
            return done;
          },
        };
      },
    },
  };
}

/** The three jobs over one change, and the record read back from the review repo. */
async function review(finding, mark, how) {
  const dir = mkdtempSync(join(root, 'job-'));
  const out = join(dir, 'out');
  const pr = { number: 7, state: 'open', draft: false, user: { login: 'agent[bot]' }, base: { sha: base, ref: 'develop' }, head: { sha: head, ref: 'x', repo: { full_name: 'termenbox/termenbox-source' } } };
  writeFileSync(join(dir, 'pr.json'), JSON.stringify(pr));
  writeFileSync(join(dir, 'runs.json'), JSON.stringify({ workflow_runs: [] }));
  const env = { RUNNER_TEMP: dir, REVIEW_PR: '7', REVIEW_OUT: out, REVIEW_PR_FILE: join(dir, 'pr.json'), REVIEW_RUNS_FILE: join(dir, 'runs.json'), REVIEW_GIT_DIR: join(repo, '.git'), ANTHROPIC_API_KEY: KEY, GITHUB_SHA: 'abc' };
  const io = { say: () => {}, makeClient: async () => model(finding, mark, how) };
  const failing = how?.reply !== undefined || how?.fail;
  assert.equal(await stage('finder', env, io), failing ? 1 : 0);
  writeFileSync(join(out, 'stored.json'), JSON.stringify({ pr: 7, open: [] }));
  assert.equal(await stage('referee', env, io), failing ? 1 : 0);

  const issues = [];
  const api = (method, path, body) => {
    assert.ok(path.startsWith('repos/termenbox/termenbox-security/'), 'nothing leaves the review repo');
    if (method === 'GET') return [];
    if (path.endsWith('/issues')) return { number: issues.push({ ...body, comments: [] }) };
    const [, number, comments] = /\/issues\/(\d+)(\/comments)?$/.exec(path) ?? [];
    if (comments) issues[number - 1].comments.push(body.body);
    else if (method === 'PATCH') Object.assign(issues[number - 1], body);
    return {};
  };
  assert.equal(post(env, { api, say: () => {} }), failing ? 1 : 0);
  const said = [];
  issues.length = 0;
  assert.equal(main(env, { api, say: (s) => said.push(s) }), 0);
  assert.deepEqual(said, ['records: done']);
  assert.deepEqual([issues.length, issues[0].labels, issues[0].state], [1, ['review-record'], 'closed']);
  return { record: assemble([issues[0].body, ...issues[0].comments]), text: JSON.stringify(issues), findings: JSON.parse(readFileSync(join(out, 'judged.json'), 'utf8')) };
}

const finding = (more) => ({ severity: 'important', security: false, file: 'changed.js', line: 30, failure: 'F', ...more });

test('the record holds what each stage was sent, looked at and returned, its cost and time, and no key', async () => {
  const { record, text } = await review(finding(), 'confirmed');
  assert.deepEqual([record.pr, record.head, record.harness, record.verdict], [7, head, 'abc', 'block']);
  assert.match(record.finder.sent.message, /changed\.js/);
  assert.ok(record.finder.sent.system && record.referee.sent.system);
  assert.deepEqual(record.finder.seats[0].calls[0].shown, [{ side: 'head', path: 'read.js', from: 1, to: 20 }]);
  assert.equal(record.finder.findings[0].failure, 'F');
  assert.equal(record.referee.answers[0].mark, 'confirmed');
  // two finder passes and the referee, each two requests
  assert.equal(record.usd, 6 * cost({ input_tokens: 1000, output_tokens: 100 }));
  assert.ok(record.ms >= 0 && record.finder.seats.every((s) => Number.isInteger(s.ms)));
  assert.ok(!text.includes(SHAPED));
  assert.deepEqual(record.incomplete, []);
});

test('a missed fault is placed at its stage from the record', async () => {
  const { record } = await review();
  assert.equal(record.verdict, 'pass');
  assert.equal(place(record, { file: 'unseen.js', line: 5 }), 'not-received');
  assert.equal(place(record, { file: 'read.js', line: 40 }), 'not-received');
  assert.equal(place(record, { file: 'changed.js', line: 50 }), 'not-received');
  assert.equal(place(record, { file: 'read.js', line: 12 }), 'not-raised');
  assert.equal(place(record, { file: 'changed.js', line: 5 }), 'not-raised');

  const fault = { file: 'changed.js', line: 32 };
  assert.equal(place((await review(finding(), 'refuted')).record, fault), 'refuted');
  assert.equal(place((await review(finding({ severity: 'nit' }), 'confirmed')).record, fault), 'passed');
  assert.equal(place((await review(finding(), 'confirmed')).record, fault), 'caught');
});

test('the price of each kind of token, and the line ranges of a patch', () => {
  assert.equal(cost({ input_tokens: 1e6, cache_creation_input_tokens: 1e6, cache_read_input_tokens: 1e6, output_tokens: 1e6 }), 14.6);
  assert.deepEqual(hunks('@@ -1,3 +1,4 @@\n@@ -9 +10,0 @@\n'), { base: [[1, 3], [9, 9]], head: [[1, 4]] });
});

test('a finder that failed did not receive the code, and the record keeps its cost and is marked', async () => {
  const { record } = await review(undefined, undefined, { fail: true });
  assert.equal(place(record, { file: 'read.js', line: 12 }), 'not-received');
  assert.equal(place(record, { file: 'changed.js', line: 5 }), 'not-received');
  assert.deepEqual(record.incomplete, ['finder', 'referee']);
  assert.ok(record.usd > 0);
});

test('a reply that cannot be used is kept', async () => {
  for (const reply of ['not json {', '{"other":1}']) {
    const { record } = await review(undefined, undefined, { reply });
    assert.equal(record.finder.seats[0].reply, reply);
  }
});

test('a model key in a tool call marks the record leaked and is not stored', async () => {
  const { record, text } = await review(undefined, undefined, { look: { name: 'search', input: { side: 'head', text: KEY } } });
  assert.equal(record.finder.leaked, true);
  assert.equal(record.referee.leaked, true);
  assert.ok(!text.includes(KEY));
});

test('a finding with no verdict written is not read as passed', async () => {
  const { record } = await review(finding(), 'confirmed');
  const { open, closed, ...unjudged } = record;
  assert.equal(place(unjudged, { file: 'changed.js', line: 30 }), 'unjudged');
  assert.equal(place(record, { file: './changed.js', line: 30 }), 'caught');
});

test('a stage that left nothing readable still leaves a record, marked incomplete', () => {
  const dir = mkdtempSync(join(root, 'left-'));
  assert.deepEqual(build(dir, { pr: 7 }).incomplete, ['finder', 'referee', 'verdict']);
  writeFileSync(join(dir, 'finder.json'), '');
  writeFileSync(join(dir, 'referee.json'), JSON.stringify({ head, seats: [{ seat: 'referee', ok: true, ms: 5, usage: { output_tokens: 100 } }] }));
  const record = build(dir, { pr: 7 });
  assert.deepEqual([record.head, record.ms, record.usd, record.incomplete], [head, 5, cost({ output_tokens: 100 }), ['finder', 'verdict']]);
});

/** A review repo that keeps one issue; `fail` names the calls it refuses. */
function store(fail = () => false) {
  const issue = { comments: [], labels: [] };
  const api = (method, path, body) => {
    if (fail(method, path)) throw new Error('boom');
    if (path.endsWith('/comments')) issue.comments.push(body.body);
    else if (path.endsWith('/issues')) Object.assign(issue, body);
    else if (method === 'DELETE') issue.labels = issue.labels.filter((l) => !path.endsWith(`/${l}`));
    else if (method === 'PATCH') Object.assign(issue, body);
    return { number: 1 };
  };
  return { api, issue };
}

// an odd offset puts a part boundary inside one of the pairs
const long = { pr: 7, head, text: `x${'\u{1F600}'.repeat(70_000)}` };

test('a long record goes in parts that split no character, and is marked until all are there', () => {
  for (const text of [long.text, `x${long.text}`]) {
    const { api, issue } = store();
    save(api, { ...long, text });
    const parts = [issue.body, ...issue.comments];
    assert.ok(parts.length > 2 && parts.every((p) => p.isWellFormed()));
    assert.equal(assemble(parts).text, text);
    assert.deepEqual(issue.labels, ['review-record']);
  }
});

test('a write that fails part way is said, and what was written stays marked partial', () => {
  const dir = mkdtempSync(join(root, 'fail-'));
  writeFileSync(join(dir, 'finder.json'), JSON.stringify({ head, skipped: 'docs-only', more: long.text }));
  const { api, issue } = store((method, path) => path.endsWith('/comments'));
  const said = [];
  assert.equal(main({ REVIEW_PR: '7', REVIEW_OUT: dir }, { api, say: (s) => said.push(s) }), 1);
  assert.deepEqual(said, ['records: failed']);
  assert.deepEqual(issue.labels, ['review-record', 'review-record-partial']);
});
