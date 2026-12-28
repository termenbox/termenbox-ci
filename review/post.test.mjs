import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

import { main } from './post.mjs';

const root = mkdtempSync(join(tmpdir(), 'post-test-'));
after(() => rmSync(root, { recursive: true, force: true }));

const repo = join(root, 'repo');
mkdirSync(repo);
const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
const commit = (text) => { writeFileSync(join(repo, 'a.js'), text); git('add', '-A'); git('commit', '-qm', 'c'); return git('rev-parse', 'HEAD'); };
git('init', '-q');
const base = commit('one\ntwo\nthree\n');
const head = commit('one\nchanged\nthree\n');

const SECRET = 'WORDS-OF-A-FINDING';
const finding = (more = {}) => ({ id: `${head}-x`, severity: 'important', security: false, file: 'a.js', line: 2, failure: SECRET, ...more });
const finder = (more = {}) => ({ pr: 7, head, base, changed: ['a.js'], passes: 1, asked: [], seats: [{ seat: 'finder', ok: true, covered: ['a.js'] }], findings: [], leaked: false, ...more });
const referee = (answers = [], more = {}) => ({ head, answers, items: [], leaked: false, seats: [{ seat: 'referee', ok: true }], ...more });
const confirmed = { id: `${head}-x`, mark: 'confirmed', cite: { file: 'a.js', line: 2 } };

/** The review repo as far as the job uses it. */
function fakeRepo({ fail = () => false } = {}) {
  const issues = [];
  const calls = [];
  const api = (method, path, body) => {
    calls.push({ method, path, body });
    if (fail(method, path)) throw new Error(`boom ${SECRET}`);
    const [, number, sub] = /\/issues(?:\/(\d+))?(?:\/(\w+))?/.exec(path);
    if (method === 'GET') return /[?&]page=1$/.test(path) ? structuredClone(issues) : [];
    if (!number) {
      issues.push({ number: issues.length + 1, title: body.title, body: body.body, labels: body.labels.map((name) => ({ name })), comments: [] });
      return structuredClone(issues.at(-1));
    }
    const issue = issues[number - 1];
    if (sub === 'comments') issue.comments.push(body.body);
    else if (sub === 'labels') issue.labels.push(...body.labels.map((name) => ({ name })));
    else issue.body = body.body;
    return {};
  };
  return { api, issues, calls };
}

let n = 0;
function run(records, store = fakeRepo()) {
  const out = join(root, `out-${n++}`);
  mkdirSync(out);
  for (const [name, value] of Object.entries(records)) writeFileSync(join(out, `${name}.json`), typeof value === 'string' ? value : JSON.stringify(value));
  const said = [];
  const env = { REVIEW_PR: '7', REVIEW_OUT: out, REVIEW_GIT_DIR: join(repo, '.git'), RUNNER_TEMP: root };
  const code = main(env, { api: store.api, say: (s) => said.push(s) });
  assert.ok(said.every((s) => /^post: (done|failed)$/.test(s)), 'only closed words are printed');
  assert.ok(store.calls.every((c) => c.path.startsWith('repos/termenbox/termenbox-security/issues')), 'nothing leaves the review repo');
  return { code, store };
}

const state = (issue) => JSON.parse(issue.body.slice(issue.body.indexOf('```json\n') + 8, issue.body.lastIndexOf('\n```')));
const cards = (store) => store.issues.flatMap((i) => i.comments.filter((c) => c.startsWith('Security card')));

test('a confirmed finding is stored open in the review repo and blocks, with no card', () => {
  const { code, store } = run({ finder: finder({ findings: [finding()] }), referee: referee([confirmed]) });
  assert.equal(code, 0);
  const s = state(store.issues[0]);
  assert.deepEqual([s.open.length, s.last.verdict, s.last.ledger], [1, 'block', 'BLOCK']);
  assert.equal(cards(store).length, 0);
});

test('a security finding raises one card, also over a retry', () => {
  const records = { finder: finder({ findings: [finding({ security: true })] }), referee: referee([confirmed]) };
  const { store } = run(records);
  run(records, store);
  assert.equal(store.issues.length, 1);
  assert.equal(cards(store).length, 1);
  assert.ok(!cards(store)[0].includes(SECRET));
  assert.equal(state(store.issues[0]).last.verdict, 'hold');
});

test('the referee record is missing: the finding stays open and the security card is raised', () => {
  const { code, store } = run({ finder: finder({ findings: [finding({ security: true })] }) });
  assert.equal(code, 0);
  assert.equal(state(store.issues[0]).open.length, 1);
  assert.equal(cards(store).length, 1);
});

test('no record at all: stored findings stay open and nothing else is written', () => {
  const { store } = run({ finder: finder({ findings: [finding()] }), referee: referee([confirmed]) });
  const before = state(store.issues[0]).open;
  const next = run({}, store);
  assert.equal(next.code, 0);
  assert.deepEqual(state(store.issues[0]).open, before);
  assert.equal(state(store.issues[0]).last.verdict, 'block');
  assert.deepEqual(run({}).store.issues, []);
});

test('a clean review writes nothing', () => {
  assert.deepEqual(run({ finder: finder(), referee: referee() }).store.issues, []);
});

test('a head no model reviews keeps its open findings', () => {
  const { store } = run({ finder: finder({ findings: [finding()] }) });
  run({ finder: { pr: 7, head, base, changed: ['a.md'], skipped: 'docs-only' } }, store);
  assert.deepEqual([state(store.issues[0]).open.length, state(store.issues[0]).last.verdict], [1, 'hold']);
});

test('a damaged store is not overwritten; the findings and the card are still delivered', () => {
  const store = fakeRepo();
  store.api('POST', 'repos/termenbox/termenbox-security/issues', { title: 'Review findings: source pull request 7', body: 'garbled', labels: ['review-findings'] });
  run({ finder: finder({ findings: [finding({ security: true })] }), referee: referee([confirmed]) }, store);
  assert.equal(store.issues[0].body, 'garbled');
  assert.match(store.issues[1].title, /^Security card/);
  assert.ok(store.issues[1].body.includes(SECRET));
});

test('a store that cannot be listed still delivers, a failed write fails the job quietly', () => {
  const listing = run({ finder: finder({ findings: [finding({ security: true })] }) }, fakeRepo({ fail: (m) => m === 'GET' }));
  assert.match(listing.store.issues[0].title, /^Security card/);
  const writing = run({ finder: finder({ findings: [finding()] }) }, fakeRepo({ fail: (m) => m !== 'GET' }));
  assert.equal(writing.code, 1);
});

test('findings too large for the store mark it damaged and are delivered in parts', () => {
  const { code, store } = run({ finder: finder({ findings: [finding({ failure: SECRET.repeat(8000) })] }) });
  assert.equal(code, 1);
  assert.ok(store.issues[0].labels.some((l) => l.name === 'review-overflow'));
  assert.ok(store.issues[1].comments.length >= 1);
  const again = run({ finder: finder(), referee: referee() }, store);
  assert.equal(again.store.issues[0].body, store.issues[0].body);
});

test('a record that cannot be read, or of another pull request, fails the job and clears nothing', () => {
  const { store } = run({ finder: finder({ findings: [finding()] }) });
  for (const bad of ['{', finder({ pr: 8 })]) {
    assert.equal(run({ finder: bad }, store).code, 1);
    assert.equal(state(store.issues[0]).open.length, 1);
  }
});

test('a change that cannot be opened keeps a serious finding open', () => {
  const { store } = run({ finder: finder({ base: '0'.repeat(40), findings: [finding()] }), referee: referee([confirmed]) });
  assert.deepEqual([state(store.issues[0]).open[0].valid, state(store.issues[0]).last.verdict], [false, 'hold']);
});

test('a string shaped like a model key is never written, and raises a card', () => {
  const key = `sk-ant-${'a1B2'.repeat(8)}`;
  const { store } = run({ finder: finder({ findings: [finding({ failure: `has ${key}` })] }), referee: referee([confirmed]) });
  assert.ok(!JSON.stringify(store.calls).includes(key));
  assert.equal(cards(store).length, 1);
});

test('the posting job holds no model key and can write issues of the review repo only', () => {
  const job = readFileSync(new URL('../.github/workflows/pr-review.yaml', import.meta.url), 'utf8').split(/^ {2}post:$/m)[1];
  assert.deepEqual([...new Set([...job.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]))].sort(), ['LOG_KEY', 'PUBLISHER_APP_ID', 'PUBLISHER_APP_KEY']);
  assert.deepEqual([...job.matchAll(/permissions: '(.*)'/g)].map((m) => m[1]), ['{"issues":"write"}']);
  assert.match(job, /repository: termenbox\/termenbox-security\n/);
  assert.match(job, /needs: review\n[\s\S]*if: \$\{\{ always\(\) \}\}/);
});
