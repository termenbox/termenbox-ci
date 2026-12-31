import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';

import { contextsOf, describe, reconcile } from './run.mjs';

const root = mkdtempSync(join(tmpdir(), 'flow-run-'));
after(() => rmSync(root, { recursive: true, force: true }));
const APP = 'reporter[bot]';
const RUNS = 'https://github.com/termenbox/termenbox-ci/actions/runs/';

// a stand-in for the flow code of the source's base: the same exports, simpler rules
const FLOW = {
  '.github/process.json': JSON.stringify({ owner_login: 'owner', agent_app: 'agent[bot]', status_app: APP, hard_stop: { stop: 'guarded/' }, auto_land: { skip_trailer: 'Shipped-with: ship-fixes', skip_trailer_until: '2027-01-13' } }),
  'scripts/check-security-surface.mjs': 'export const x = 1;\n',
  'scripts/flow.mjs': `import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
export const CONFIG = JSON.parse(readFileSync(new URL('../.github/process.json', import.meta.url)));
export const baseContext = () => ({});
export const changesBetween = (from, to, cwd) => execFileSync('git', ['diff', '--name-only', from, to], { cwd, encoding: 'utf8' }).split('\\n').filter(Boolean);
export const diffContext = (b) => b;
export const classify = (changes, ctx, cfg) => { const edge = changes.filter((p) => p.startsWith(cfg.stop)); return edge.length ? { edge } : {}; };
export const isTestPath = (p) => p.endsWith('.test.js');
export const docsOnly = (c) => c.every((x) => x.path.endsWith('.md'));
export function flowState(s) {
  if (process.env.SOURCE_TOKEN || process.env.GH_TOKEN) throw new Error('a token reached the flow code');
  if (s.stacked) return { state: 'stop', reason: 'stack' };
  if (Object.keys(s.stops).length) return { state: 'stop', reason: Object.keys(s.stops).join(',') };
  const bad = ['ci', 'go-getter', 'docs'].filter((n) => !(s.contexts[n]?.state === 'success' && s.contexts[n].by === CONFIG.status_app && s.contexts[n].run === 'success'));
  if (bad.length) return { state: 'needs:ci', reason: bad.join(',') };
  if (s.size.lines > 5) return { state: 'needs:split' };
  return { state: 'needs:review' };
}
`,
};

const git = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).trim();
function commit(dir, files, message = 'c') {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', message);
  return git(dir, 'rev-parse', 'HEAD');
}
/** A source with `develop` and one branch per entry of `heads`, published as refs/pull/<n>/head. */
function source(heads) {
  const dir = mkdtempSync(join(root, 'src-'));
  git(dir, 'init', '-q', '-b', 'develop');
  const base = commit(dir, FLOW);
  const shas = {};
  for (const [n, files] of Object.entries(heads)) {
    git(dir, 'checkout', '-q', '-b', `pr${n}`, base);
    const { MESSAGE, ...tree } = files;
    shas[n] = commit(dir, tree, MESSAGE);
    git(dir, 'update-ref', `refs/pull/${n}/head`, shas[n]);
  }
  git(dir, 'checkout', '-q', 'develop');
  return { dir, base, shas };
}

const pr = (s, number, extra = {}) => ({ number, draft: false, user: { login: 'agent[bot]' }, labels: [], base: { ref: 'develop' }, head: { sha: s.shas[number], repo: { full_name: 'termenbox/termenbox-source' } }, ...extra });
const green = (context, id = 1) => ({ context, state: 'success', creator: { login: APP }, target_url: `${RUNS}${id}`, description: '' });

function fake(prs, statuses = {}) {
  const posted = [];
  return {
    posted,
    pulls: async () => prs,
    pull: async (n) => prs.find((p) => p.number === n),
    statuses: async (sha) => statuses[sha] ?? [],
    conclusion: async (id) => (id === '1' ? 'success' : 'failure'),
    post: async (sha, body) => { posted.push({ sha, ...body }); (statuses[sha] ??= []).unshift({ context: body.context, description: body.description, state: body.state, creator: { login: APP } }); },
  };
}
const run = (s, api, now = new Date('2026-12-28T00:00:00Z')) => reconcile({ api, now, remote: s.dir, work: mkdtempSync(join(root, 'w-')) });

test('a draft gets no status; a ready head with no CI is needs:ci; the same inputs post once', async () => {
  const s = source({ 1: { 'a.js': '1\n' }, 2: { 'b.js': '1\n' } });
  const api = fake([pr(s, 1), pr(s, 2, { draft: true })]);
  assert.deepEqual(await run(s, api), { open: 1, posted: 1, failed: 0 });
  assert.deepEqual(api.posted, [{ sha: s.shas[1], context: 'flow', state: 'pending', description: 'needs:ci ci,go-getter,docs' }]);
  assert.deepEqual(await run(s, api), { open: 1, posted: 0, failed: 0 });
});

test('green contexts move the head on to needs:review', async () => {
  const s = source({ 1: { 'a.js': '1\n' } });
  const statuses = { [s.shas[1]]: ['ci', 'go-getter', 'docs'].map((c) => green(c)) };
  const api = fake([pr(s, 1)], statuses);
  await run(s, api);
  assert.equal(api.posted[0].description, 'needs:review');
});

test('a guarded path, an unlisted author, a fork head and another base stop', async () => {
  const s = source({ 1: { 'guarded/a.js': '1\n' }, 2: { 'a.js': '2\n' }, 3: { 'a.js': '3\n' }, 4: { 'a.js': '4\n' } });
  const api = fake([
    pr(s, 1),
    pr(s, 2, { user: { login: 'stranger' } }),
    pr(s, 3, { head: { sha: s.shas[3], repo: { full_name: 'x/fork' } } }),
    pr(s, 4, { base: { ref: 'master' } }),
  ]);
  await run(s, api);
  assert.deepEqual(api.posted.map((p) => [p.description, p.state]), [['stop:edge', 'failure'], ['stop:foreign-author', 'failure'], ['stop:foreign-author', 'failure'], ['stop:release', 'failure']]);
});

test('size counts source lines only, and an unreadable head fails closed', async () => {
  const many = '1\n2\n3\n4\n5\n6\n7\n';
  const s = source({ 1: { 'a.test.js': many, 'n.md': many, 'a.js': '1\n' }, 2: { 'a.js': many } });
  const statuses = Object.fromEntries([1, 2].map((n) => [s.shas[n], ['ci', 'go-getter', 'docs'].map((c) => green(c))]));
  const gone = pr(s, 1, { number: 9, head: { sha: 'f'.repeat(40), repo: { full_name: 'termenbox/termenbox-source' } } });
  git(s.dir, 'update-ref', 'refs/pull/9/head', s.shas[1]);
  const api = fake([pr(s, 1), pr(s, 2), gone], statuses);
  assert.deepEqual(await run(s, api), { open: 3, posted: 3, failed: 0 });
  assert.deepEqual(api.posted.map((p) => p.description), ['needs:review', 'needs:split', 'stop:unreadable']);
});

test('the newest status of a context counts, and only a run of the ci repo vouches for it', async () => {
  const list = [
    { ...green('ci'), state: 'pending' }, green('ci'),
    { ...green('docs'), target_url: 'https://example.invalid/actions/runs/1' },
    green('go-getter', 2),
    green('flow'),
  ];
  assert.deepEqual(Object.keys(await contextsOf([green('ci-quick')], async () => 'success')), ['ci-quick']);
  assert.deepEqual(await contextsOf(list, async (id) => (id === '1' ? 'success' : 'failure')), {
    ci: { state: 'pending', by: APP, run: 'success' },
    docs: { state: 'success', by: APP, run: null },
    'go-getter': { state: 'success', by: APP, run: 'failure' },
  });
});

test('a description is closed words that start with the state', () => {
  assert.equal(describe({ state: 'window', behind: true, hold: false }), 'window behind');
  assert.equal(describe({ state: 'stop', reason: 'deps,edge' }), 'stop:deps,edge');
  assert.equal(describe({ state: 'needs:ci', reason: 'src/secret name' }), 'stop:unreadable');
  assert.equal(describe({ state: 'anything' }), 'stop:unreadable');
});

test('a pull request that ships fixes stays outside the flow until the date', async () => {
  const s = source({ 1: { 'a.js': '1\n', MESSAGE: 'fix: x\n\nShipped-with: ship-fixes' }, 2: { 'a.js': '2\n', MESSAGE: 'fix: y\n\nnot Shipped-with: ship-fixes here' } });
  const api = fake([pr(s, 1), pr(s, 2)]);
  await run(s, api, new Date('2027-01-12T23:59:00Z'));
  assert.deepEqual(api.posted.map((p) => p.sha), [s.shas[2]]);
  await run(s, api, new Date('2027-01-13T00:00:00Z'));
  assert.deepEqual(api.posted.map((p) => p.sha), [s.shas[2], s.shas[1]]);
});

test('two pull requests on one head get one status, the most blocking, and no second one', async () => {
  const s = source({ 1: { 'a.js': '1\n' } });
  git(s.dir, 'update-ref', 'refs/pull/2/head', s.shas[1]);
  const api = fake([pr(s, 1), pr(s, 1, { number: 2, base: { ref: 'master' } })]);
  assert.deepEqual(await run(s, api), { open: 2, posted: 1, failed: 0 });
  assert.equal(api.posted[0].description, 'stop:release');
  assert.deepEqual(await run(s, api), { open: 2, posted: 0, failed: 0 });
});

test('a docs job pull request of the ci app enters the flow; its other ones do not', async () => {
  const s = source({ 1: { 'a.md': '1\n' }, 2: { 'a.md': '2\n' }, 3: { 'a.md': '3\n' } });
  const app = { login: 'termenbox-ci-publisher[bot]' };
  const head = (n, ref) => ({ user: app, head: { sha: s.shas[n], ref, repo: { full_name: 'termenbox/termenbox-source' } } });
  const api = fake([pr(s, 1, head(1, 'docs/scorecard-2026-12-28')), pr(s, 2, head(2, 'docs/media-123')), pr(s, 3, head(3, 'docs/other'))]);
  await run(s, api);
  assert.deepEqual(api.posted.map((p) => p.description), ['needs:ci ci,go-getter,docs', 'needs:ci ci,go-getter,docs', 'stop:foreign-author']);
});

test('a failed API read posts nothing over the last state; a run that is gone vouches for nothing', async () => {
  const s = source({ 1: { 'a.js': '1\n' } });
  const statuses = { [s.shas[1]]: ['ci', 'go-getter', 'docs'].map((c) => green(c)) };
  const api = fake([pr(s, 1)], statuses);
  await run(s, api);
  const fail = (status) => async () => { throw Object.assign(new Error('api'), { status }); };
  assert.deepEqual(await run(s, { ...api, conclusion: fail(502) }), { open: 1, posted: 0, failed: 1 });
  assert.deepEqual(await run(s, { ...api, pull: fail(500) }), { open: 1, posted: 0, failed: 1 });
  assert.deepEqual(await run(s, { ...api, conclusion: fail(404) }), { open: 1, posted: 1, failed: 0 });
  assert.equal(api.posted.at(-1).description, 'needs:ci ci,go-getter,docs');
});
