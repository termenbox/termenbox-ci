import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

import { main as post } from './post.mjs';
import { assemble, cost, hunks, main, place } from './records.mjs';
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
function model(finding, mark) {
  return {
    messages: {
      stream(request) {
        const finder = !!request.output_config.format.schema.properties.findings;
        const usage = { input_tokens: 1000, output_tokens: 100 };
        const call = { stop_reason: 'tool_use', usage, content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: { side: 'head', path: 'read.js', from: 1, to: 20 } }] };
        const given = finder ? [] : JSON.parse(request.messages[0].content).findings;
        const value = finder ? { findings: finding ? [finding] : [] } : { answers: given.map((f) => ({ id: f.id, mark, cite: { file: f.file, line: f.line } })), items: [] };
        const done = { stop_reason: 'end_turn', usage, content: [{ type: 'text', text: JSON.stringify(value) }] };
        return { finalMessage: async () => (request.messages.length === 1 ? call : done) };
      },
    },
  };
}

/** The three jobs over one change, and the record read back from the review repo. */
async function review(finding, mark) {
  const dir = mkdtempSync(join(root, 'job-'));
  const out = join(dir, 'out');
  const pr = { number: 7, state: 'open', draft: false, user: { login: 'agent[bot]' }, base: { sha: base, ref: 'develop' }, head: { sha: head, ref: 'x', repo: { full_name: 'termenbox/termenbox-source' } } };
  writeFileSync(join(dir, 'pr.json'), JSON.stringify(pr));
  writeFileSync(join(dir, 'runs.json'), JSON.stringify({ workflow_runs: [] }));
  const env = { RUNNER_TEMP: dir, REVIEW_PR: '7', REVIEW_OUT: out, REVIEW_PR_FILE: join(dir, 'pr.json'), REVIEW_RUNS_FILE: join(dir, 'runs.json'), REVIEW_GIT_DIR: join(repo, '.git'), ANTHROPIC_API_KEY: KEY, GITHUB_SHA: 'abc' };
  const io = { say: () => {}, makeClient: async () => model(finding, mark) };
  assert.equal(await stage('finder', env, io), 0);
  writeFileSync(join(out, 'stored.json'), JSON.stringify({ pr: 7, open: [] }));
  assert.equal(await stage('referee', env, io), 0);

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
  assert.equal(post(env, { api, say: () => {} }), 0);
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
  assert.ok(!text.includes(SHAPED) && !text.includes(KEY));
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

test('a run in which no stage ran leaves no record', () => {
  const said = [];
  assert.equal(main({ REVIEW_PR: '7', REVIEW_OUT: join(root, 'none') }, { api: () => assert.fail('called'), say: (s) => said.push(s) }), 0);
  assert.deepEqual(said, ['records: none']);
});
