import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

import { main, openStore } from './post.mjs';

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
const referee = (answers = [], more = {}) => ({ head, answers, items: [], leaked: false, storeRead: true, seats: [{ seat: 'referee', ok: true }], ...more });
const confirmed = { id: `${head}-x`, mark: 'confirmed', cite: { file: 'a.js', line: 2 } };

/** The review repo as far as the job uses it. */
function fakeRepo({ fail = () => false } = {}) {
  const issues = [];
  const calls = [];
  const api = (method, path, body) => {
    calls.push({ method, path, body });
    if (fail(method, path)) throw new Error(`boom ${SECRET}`);
    const [, number, sub] = /\/issues(?:\/(\d+))?(?:\/(\w+))?/.exec(path);
    if (method === 'GET') {
      const q = new URL(path, 'http://x').searchParams;
      const fits = (i) => i.labels.some((l) => l.name === q.get('labels')) && (q.get('state') === 'all' || i.state === q.get('state'));
      return q.get('page') === '1' ? structuredClone(issues.filter(fits)) : [];
    }
    if (!number) {
      issues.push({ number: issues.length + 1, title: body.title, body: body.body, state: 'open', labels: body.labels.map((name) => ({ name })), comments: [] });
      return structuredClone(issues.at(-1));
    }
    const issue = issues[number - 1];
    if (method === 'DELETE') issue.labels = issue.labels.filter((l) => !path.endsWith(`/${l.name}`));
    else if (sub === 'comments') issue.comments.push(body.body);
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
  assert.equal(code, 1);
  assert.equal(state(store.issues[0]).open.length, 1);
  assert.equal(cards(store).length, 1);
});

test('no record at all: stored findings stay open, no verdict is recorded and the job fails', () => {
  const { store } = run({ finder: finder({ findings: [finding()] }), referee: referee([confirmed]) });
  const before = state(store.issues[0]).open;
  assert.equal(run({}, store).code, 1);
  assert.deepEqual(state(store.issues[0]).open, before);
  assert.equal(state(store.issues[0]).last.verdict, 'no-verdict');
  const fresh = run({});
  assert.deepEqual([fresh.code, state(fresh.store.issues[0]).last.verdict], [1, 'no-verdict']);
});

test('a clean finder with no referee record is not done', () => {
  const { code, store } = run({ finder: finder() });
  assert.deepEqual([code, state(store.issues[0]).last.verdict], [1, 'no-verdict']);
});

test('a clean review stores only its verdict, and nothing where it cannot carry', () => {
  assert.deepEqual(run({ finder: finder(), referee: referee() }).store.issues, []);
  const carry = { patch: 'p', intent: 'i', inputs: 'n' };
  const { store } = run({ finder: finder({ carry }), referee: referee() });
  const s = state(store.issues[0]);
  assert.deepEqual([s.open, s.last.verdict, s.last.carry, cards(store).length], [[], 'pass', carry, 0]);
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

const clean = { finder: finder(), referee: referee() };
const later = (store) => {
  const before = store.issues.map((i) => i.body);
  const { code } = run(clean, store);
  assert.deepEqual([code, store.issues.map((i) => i.body)], [1, before], 'no verdict: nothing is rewritten and the job fails');
};

test('findings delivered past a store that could not be listed keep later heads without a verdict', () => {
  let down = true;
  const store = fakeRepo({ fail: (m) => down && m === 'GET' });
  run({ finder: finder({ findings: [finding({ security: true })] }) }, store);
  assert.match(store.issues[0].title, /^Security card/);
  down = false;
  later(store);
});

test('a failed write of the store keeps later heads without a verdict, also when nothing else can be written', () => {
  for (const broken of [(m) => m === 'PATCH', (m, path) => m === 'PATCH' || (m === 'POST' && path.endsWith('/issues'))]) {
    let down = false;
    const store = fakeRepo({ fail: (m, path) => down && broken(m, path) });
    run({ finder: finder({ findings: [finding()] }), referee: referee([confirmed]) }, store);
    down = true;
    assert.equal(run({ finder: finder({ findings: [finding({ id: `${head}-y`, failure: 'other' })] }), referee: referee() }, store).code, 1);
    down = false;
    // the owner closing what was delivered does not make the store whole again
    for (const i of store.issues.slice(1)) i.state = 'closed';
    later(store);
  }
});

const big = () => ({ finder: finder({ findings: [finding({ id: `${head}-y`, failure: SECRET.repeat(8000) })] }), referee: referee() });

test('findings too large for the store mark it incomplete and are delivered in parts', () => {
  const { store } = run({ finder: finder({ findings: [finding()] }), referee: referee([confirmed]) });
  assert.equal(run(big(), store).code, 1);
  assert.ok(store.issues[1].comments.length >= 1);
  store.issues[1].state = 'closed';
  later(store);
});

test('a failed mark on an overflowing store still keeps later heads without a verdict', () => {
  let down = false;
  const store = fakeRepo({ fail: (m, path) => down && path.endsWith('/labels') });
  run({ finder: finder({ findings: [finding()] }), referee: referee([confirmed]) }, store);
  down = true;
  assert.equal(run(big(), store).code, 1);
  down = false;
  later(store);
});

test('a referee that was not shown the stored findings gives no verdict', () => {
  const { code, store } = run({ finder: finder({ findings: [finding()] }), referee: referee([confirmed], { storeRead: false }) });
  assert.deepEqual([code, state(store.issues[0]).last.verdict, state(store.issues[0]).open.length], [1, 'no-verdict', 1]);
});

test('the stored findings are written out for the review job, and a store that cannot be read says so', () => {
  const { store } = run({ finder: finder({ findings: [finding()] }), referee: referee([confirmed]) });
  const read = (s) => {
    const out = join(root, `out-${n++}`);
    const said = [];
    const code = openStore({ REVIEW_PR: '7', REVIEW_OUT: out }, { api: s.api, say: (l) => said.push(l) });
    assert.ok(said.every((l) => /^open: (done|failed)$/.test(l)));
    return { code, ...JSON.parse(readFileSync(join(out, 'stored.json'), 'utf8')) };
  };
  const calls = store.calls.length;
  assert.deepEqual(read(store), { code: 0, pr: 7, open: state(store.issues[0]).open });
  assert.ok(store.calls.slice(calls).every((c) => c.method === 'GET'));
  assert.deepEqual(read(fakeRepo({ fail: () => true })), { code: 1, pr: 7, open: null });
});

test('a record of the wrong shape counts as unreadable and is still recorded', () => {
  for (const bad of [{ finder: finder({ seats: {} }) }, { finder: finder(), referee: referee([], { items: {} }) }, { finder: finder(), referee: referee([], { items: [null] }) }]) {
    const { code, store } = run(bad);
    assert.deepEqual([code, state(store.issues[0]).last.verdict], [1, 'no-verdict']);
  }
});

test('a key in the cited code is not written', () => {
  const key = `sk-ant-${'a1B2'.repeat(8)}`;
  const tip = commit(`one\n${key}\nthree\n`);
  const { store } = run({ finder: finder({ head: tip, findings: [finding()] }), referee: referee([confirmed], { head: tip }) });
  assert.ok(!JSON.stringify(store.calls).includes(key));
});

test('a record that cannot be read, or of another pull request, fails the job and clears nothing', () => {
  const { store } = run({ finder: finder({ findings: [finding()] }) });
  for (const bad of ['{', finder({ pr: 8 })]) {
    assert.equal(run({ finder: bad }, store).code, 1);
    assert.equal(state(store.issues[0]).open.length, 1);
  }
});

test('a change that cannot be opened fails the job, judges nothing into the store and delivers the findings', () => {
  const gone = '0'.repeat(40);
  const { code, store } = run({ finder: finder({ base: gone, findings: [finding({ security: true })] }), referee: referee([confirmed]) });
  assert.equal(code, 1);
  assert.deepEqual(store.issues.map((i) => i.title), ['Security card: source pull request 7']);
  assert.ok(store.issues[0].body.includes(SECRET));
  // a stored finding is not rewritten either, and later heads have no verdict until the delivered findings are dealt with
  const stored = run({ finder: finder({ findings: [finding()] }), referee: referee([confirmed]) }).store;
  const before = stored.issues[0].body;
  assert.equal(run({ finder: finder({ base: gone, findings: [finding({ failure: 'other' })] }), referee: referee() }, stored).code, 1);
  assert.equal(stored.issues[0].body, before);
  later(stored);
});

test('a string shaped like a model key is never written, and raises a card', () => {
  const key = `sk-ant-${'a1B2'.repeat(8)}`;
  const { store } = run({ finder: finder({ findings: [finding({ failure: `has ${key}` })] }), referee: referee([confirmed]) });
  assert.ok(!JSON.stringify(store.calls).includes(key));
  assert.equal(cards(store).length, 1);
});

// The one rule of the store, over every input that could close a finding: a stored finding closes only on the answer of
// a referee that was shown the store and whose seat counts, and `fixed` only when the cited code is no longer there.
test('a stored finding closes on nothing but a counted answer and, for fixed, changed code', () => {
  const key = (c) => `sk-ant-${c.repeat(32)}`;
  const code = {
    plain: 'one\nchanged\nthree\n',
    'a key on the cited line': `one\nk = ${key('a')}\nthree\n`,
    'a key on a neighbour line': `k = ${key('b')}\nchanged\nthree\n`,
  };
  const wrong = [];
  for (const [kind, text] of Object.entries(code)) {
    const first = commit(text);
    const trees = { untouched: commit(`${text}four\n`), rewritten: commit('one\nrepaired\nthree\n') };
    const stored = fakeRepo();
    const id = `${first}-x`;
    const cite = { file: 'a.js', line: 2 };
    run({ finder: finder({ head: first, findings: [finding({ id })] }), referee: referee([{ id, mark: 'unsure', cite }], { head: first }) }, stored);
    assert.equal(state(stored.issues[0]).open.length, 1);
    for (const [tree, tip] of Object.entries(trees)) {
      for (const storeRead of [true, false, undefined]) {
        for (const ok of [true, false]) {
          for (const mark of ['fixed', 'refuted', 'confirmed', 'unsure']) {
            const store = fakeRepo();
            store.issues.push(structuredClone(stored.issues[0]));
            run({ finder: finder({ head: tip }), referee: referee([{ id, mark, cite }], { head: tip, storeRead, seats: [{ seat: 'referee', ok }] }) }, store);
            const closed = !state(store.issues[0]).open.some((f) => f.id === id);
            const may = storeRead === true && ok && (mark === 'refuted' || (mark === 'fixed' && tree === 'rewritten'));
            if (closed !== may) wrong.push(`${kind}, ${tree}, storeRead ${storeRead}, seat ok ${ok}, ${mark}: ${closed ? 'closed' : 'kept'}`);
          }
        }
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test('a confirmation is kept from any referee, so no later one can refute the finding', () => {
  const id = `${head}-x`;
  const stored = run({ finder: finder({ findings: [finding()] }), referee: referee([{ ...confirmed, mark: 'unsure' }]) }).store;
  run({ finder: finder(), referee: referee([confirmed], { storeRead: false }) }, stored);
  run({ finder: finder(), referee: referee([{ ...confirmed, mark: 'refuted' }]) }, stored);
  assert.deepEqual(state(stored.issues[0]).open.map((f) => [f.id, f.mark]), [[id, 'confirmed']]);
});

// the same rule for the other kinds of finding, for two answers to one id, and for a lowered severity
test('missing, removed-code and security findings, double answers and a lower severity close nothing they may not', () => {
  const id = `${head}-x`;
  const cite = { file: 'a.js', line: 2 };
  const intent = 'it must count';
  const kinds = {
    'missing behaviour': { record: { file: undefined, line: undefined, failure: undefined, missing: 'no count', intent }, closes: ['fixed', 'refuted'] },
    'removed code': { record: { base: true }, closes: ['refuted'] },
    security: { record: { security: true }, closes: [] },
    plain: { record: {}, closes: ['refuted'] },
  };
  const answers = {
    fixed: [{ id, mark: 'fixed', cite }],
    refuted: [{ id, mark: 'refuted', cite }],
    'fixed and refuted': [{ id, mark: 'fixed', cite }, { id, mark: 'refuted', cite }],
    'refuted twice': [{ id, mark: 'refuted', cite }, { id, mark: 'refuted', cite }],
    'a nit now': [{ id, mark: 'confirmed', severity: 'nit', security: false, cite }],
  };
  const tip = commit('one\nchanged\nthree\nfour\n'); // a later head with the cited code untouched
  const wrong = [];
  for (const [kind, { record, closes }] of Object.entries(kinds)) {
    const stored = run({ finder: finder({ intentText: intent, findings: [finding(record)] }), referee: referee([{ id, mark: 'unsure', cite }]) }).store;
    assert.equal(state(stored.issues[0]).open.length, 1, kind);
    for (const storeRead of [true, false]) {
      for (const ok of [true, false]) {
        for (const [name, answer] of Object.entries(answers)) {
          const store = fakeRepo();
          store.issues.push(structuredClone(stored.issues[0]));
          run({ finder: finder({ head: tip }), referee: referee(answer, { head: tip, storeRead, seats: [{ seat: 'referee', ok }] }) }, store);
          const kept = state(store.issues[0]).open.find((f) => f.id === id);
          const may = storeRead && ok && closes.includes(name);
          if (!kept !== may || (kept && kept.severity !== 'important')) wrong.push(`${kind}, storeRead ${storeRead}, seat ok ${ok}, ${name}: ${kept ? kept.severity : 'closed'}`);
        }
      }
    }
  }
  assert.deepEqual(wrong, []);
});

const workflow = readFileSync(new URL('../.github/workflows/pr-review.yaml', import.meta.url), 'utf8');
const jobText = (name) => workflow.split(new RegExp(`^  ${name}:$`, 'm'))[1]?.split(/^ {2}\S/m)[0] ?? '';
const permissions = (name) => /^ {4}permissions:\n((?: {6}.*\n)+)/m.exec(jobText(name))?.[1].trim().split(/\n\s*/);

test('the jobs with the review repo key hold no model key, read the source token and write at most its issues', () => {
  assert.match(workflow, /^permissions: \{\}$/m);
  for (const [name, issues] of [['open', 'read'], ['post', 'write']]) {
    const job = jobText(name);
    assert.deepEqual(permissions(name), ['contents: read']);
    assert.deepEqual([...new Set([...job.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]))].sort(), [...(name === 'post' ? ['LOG_OPEN_KEY'] : []), 'PUBLISHER_APP_ID', 'PUBLISHER_APP_KEY']);
    assert.deepEqual([...job.matchAll(/permissions: '(.*)'/g)].map((m) => m[1]), [`{"issues":"${issues}"}`]);
    assert.match(job, /repository: termenbox\/termenbox-security\n/);
  }
  assert.match(jobText('post'), /needs: review\n[\s\S]*if: \$\{\{ always\(\) \}\}/);
});
