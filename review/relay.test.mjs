import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';

import { relay } from './relay.mjs';

const PRICES = 'termenbox/termenbox-prices';
const NATIVE = 'termenbox/termenbox-native-ci';
// stands for anything of a change that must not reach a status: a path, a model name
const SECRET = 'WORDS-OF-A-FINDING';

const root = mkdtempSync(join(tmpdir(), 'relay-test-'));
after(() => rmSync(root, { recursive: true, force: true }));

const repo = join(root, 'repo');
mkdirSync(repo);
const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
function commit(from, files) {
  if (from) git('checkout', '-q', from);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git('add', '-A');
  git('commit', '-qm', 'c');
  return git('rev-parse', 'HEAD');
}
const table = (price, id = SECRET) => JSON.stringify({ [id]: { mode: 'chat', input_cost_per_token: price, output_cost_per_token: price, cache_read_input_token_cost: price, cache_creation_input_token_cost: price } });
git('init', '-q');
const base = commit(null, { 'prices.json': table(0.000001), 'README.md': 'one\n' });
const small = commit(base, { 'prices.json': table(0.0000011) });
const jump = commit(base, { 'prices.json': table(0.000009) });
const dropped = commit(base, { 'prices.json': table(0.000001, 'other') });
const script = commit(base, { [`scripts/${SECRET}.sh`]: 'x\n' });
const docs = commit(base, { 'README.md': 'two\n' });

async function run({ repoName = PRICES, head = small, pr = {}, authors = ['owner', 'publisher[bot]'], fail = () => false, start } = {}) {
  const posted = [];
  const started = [];
  const api = (method, path, body) => {
    if (fail(method, path)) throw new Error(`boom ${SECRET}`);
    if (method === 'GET') {
      assert.equal(path, `repos/${repoName}/pulls/7`);
      return { number: 7, state: 'open', draft: false, user: { login: 'publisher[bot]' }, head: { sha: head }, base: { sha: base, ref: 'main', repo: { default_branch: 'main' } }, title: SECRET, body: SECRET, ...pr };
    }
    assert.equal(path, `repos/${repoName}/statuses/${head}`);
    posted.push(body);
    return {};
  };
  const said = await relay({ repo: repoName, number: 7, gitDir: join(repo, '.git'), scratch: root, authors, anchor: base, api, start: start ?? ((x) => started.push(x)) });
  assert.ok(!JSON.stringify([posted, said]).includes(SECRET), 'nothing of the change in a status');
  return { said, posted, started, states: posted.map((s) => `${s.state}: ${s.description}`) };
}

test('a price change within bounds passes without a model', async () => {
  const r = await run();
  assert.deepEqual([r.said, r.states, r.started], ['posted', ['success: pass'], []]);
  assert.equal(r.posted[0].context, 'review');
});

test('a change into another branch than the default one gets no success', async () => {
  for (const to of [{ sha: base, ref: 'side', repo: { default_branch: 'main' } }, { sha: base, ref: 'main' }]) {
    const r = await run({ pr: { base: to } });
    assert.deepEqual(r.states, ['error: no verdict']);
  }
});

test('a jump and a dropped model hold and an extra file blocks, without a model', async () => {
  const a = await run({ head: jump });
  const b = await run({ head: dropped });
  assert.deepEqual([a.states, b.states], [['failure: held for the owner'], ['failure: held for the owner']]);
  const c = await run({ head: script });
  assert.deepEqual([c.states, c.started], [['failure: blocked'], []]);
});

test('an unlisted author starts no model call and gets no success', async () => {
  for (const repoName of [PRICES, NATIVE]) {
    const r = await run({ repoName, head: docs, pr: { user: { login: 'stranger' } } });
    assert.deepEqual([r.states, r.started], [['pending: not checked: author not listed'], []]);
  }
});

test('without an author list nothing is checked and no model is called', async () => {
  for (const authors of [null, [], ['']]) {
    const r = await run({ repoName: NATIVE, head: docs, authors });
    assert.deepEqual([r.states, r.started], [['error: no verdict'], []]);
  }
});

test('a build repo starts one review of the head and waits for it, also when the gate holds', async () => {
  for (const head of [docs, script]) {
    const r = await run({ repoName: NATIVE, head });
    assert.deepEqual([r.states, r.started], [['pending: waiting for review'], [{ repo: NATIVE, number: 7, head, gates: { workflows: head === docs ? 'pass' : 'hold' } }]]);
  }
});

test('a review that cannot start gives no verdict', async () => {
  const r = await run({ repoName: NATIVE, head: docs, start: async () => { throw new Error(SECRET); } });
  assert.deepEqual(r.states, ['pending: waiting for review', 'error: no verdict']);
});

test('a change that cannot be read gives no verdict and no model call', async () => {
  const r = await run({ repoName: NATIVE, head: '0'.repeat(40) });
  assert.deepEqual([r.states, r.started], [['error: no verdict'], []]);
});

test('a draft or closed pull request and an unknown repo get nothing', async () => {
  for (const pr of [{ draft: true }, { state: 'closed' }, { draft: undefined }]) {
    const r = await run({ repoName: NATIVE, head: docs, pr });
    assert.deepEqual([r.said, r.posted, r.started], ['skipped', [], []]);
  }
  const r = await run({ repoName: 'termenbox/termenbox-source' });
  assert.deepEqual([r.said, r.posted, r.started], ['skipped', [], []]);
});

test('a failed read or status write starts no model call', async () => {
  for (const method of ['GET', 'POST']) {
    const r = await run({ repoName: NATIVE, head: docs, fail: (m) => m === method });
    assert.deepEqual([r.said, r.posted, r.started], ['failed', [], []]);
  }
});
