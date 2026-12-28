import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';

import { effects, verdict } from '../review/verdict.mjs';
import { merge, outcome, pick, update } from './lander.mjs';
import { emit } from './output.mjs';

const root = mkdtempSync(join(tmpdir(), 'lander-'));
after(() => rmSync(root, { recursive: true, force: true }));
const REPORTER = 'reporter[bot]';
const LANDER = 'lander[bot]';
const NOW = new Date('2026-12-28T12:00:00Z');
const ago = (min) => new Date(NOW - min * 60e3).toISOString();

const config = (enabled = true) => ({
  owner_login: 'owner', agent_app: 'agent[bot]', lander_app: LANDER, status_app: REPORTER, hard_stop: { stop: 'guarded/' },
  auto_land: { enabled, veto_minutes: 10, veto_minutes_plans_skills: 0, cap_24h: 2, max_in_flight: 3, max_update_rounds: 3, ci_wait_p50_seconds_max: 60 },
});

// a stand-in for the flow code of the source's base: the same exports, simpler rules
const FLOW = {
  '.github/process.json': JSON.stringify(config()),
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
  if (Object.keys(s.stops).length) return { state: 'stop', reason: Object.keys(s.stops).join(',') };
  if (s.contexts.ci?.state !== 'success') return { state: 'needs:ci' };
  if (!s.docsOnly && !s.reviews.some((r) => r.verdict === 'PASS')) return { state: 'needs:review' };
  return { state: 'window', behind: s.behind };
}
`,
};

const git = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).trim();
function commit(dir, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'c');
  return git(dir, 'rev-parse', 'HEAD');
}
/** A source with `develop` and pull request 7; `behind` moves develop on afterwards. */
function source(files = { 'docs/plans/a.md': 'a\n' }, { behind = false } = {}) {
  const dir = mkdtempSync(join(root, 'src-'));
  git(dir, 'init', '-q', '-b', 'develop');
  commit(dir, FLOW);
  git(dir, 'checkout', '-q', '-b', 'pr7');
  const head = commit(dir, files);
  git(dir, 'update-ref', 'refs/pull/7/head', head);
  git(dir, 'checkout', '-q', 'develop');
  if (behind) commit(dir, { 'other.md': 'x\n' });
  return { dir, head };
}

const status = (context, description, min, state = 'success') => ({ context, description, state, creator: { login: REPORTER }, created_at: ago(min), target_url: 'https://github.com/termenbox/termenbox-ci/actions/runs/1' });
const PR = (head, over = {}) => ({ number: 7, state: 'open', draft: false, user: { login: 'agent[bot]' }, labels: [{ name: 'auto-land' }], base: { ref: 'develop' }, head: { sha: head, ref: 'x', repo: { full_name: 'termenbox/termenbox-source' } }, ...over });

/** Every call is a read but `update`. `over` replaces one answer. */
function fake(head, over = {}) {
  const pr = over.pr ?? PR(head);
  const updated = [];
  return {
    updated,
    config: async () => config(),
    pulls: async () => [pr],
    pull: async () => pr,
    statuses: async (sha) => (sha === 'd1' ? [status('ci', '', 60)] : [status('flow', 'window', 30), status('ci', '', 40)]),
    conclusion: async () => 'success',
    pauses: async () => [],
    timeline: async () => [],
    reviews: async () => [],
    developCommits: async () => ['d1'],
    landings: async () => 0,
    queueWaits: async () => [5, 10, 20],
    update: async (...a) => updated.push(a),
    ...over,
  };
}
const run = (src, api, extra = {}) => pick({ api, remote: src.dir, work: mkdtempSync(join(root, 'w-')), now: NOW, ...extra });
const NONE = { action: 'none' };

test('pick takes a pull request whose window has passed, and updates one that is behind', async () => {
  const a = source();
  assert.deepEqual(await run(a, fake(a.head)), { action: 'merge', pr: 7, sha: a.head });
  const b = source(undefined, { behind: true });
  assert.deepEqual(await run(b, fake(b.head)), { action: 'update', pr: 7, sha: b.head });
});

test('nothing is picked with the switch off, and nothing but the switch is read', async () => {
  const a = source();
  const no = () => assert.fail('read with the switch off');
  assert.deepEqual(await run(a, fake(a.head, { config: async () => config(false), pulls: no, pauses: no })), NONE);
});

test('each gate alone keeps the lander waiting', async () => {
  const a = source();
  const held = (actor) => [{ event: 'labeled', label: { name: 'hold' }, actor: { login: 'owner' } }, { event: 'unlabeled', label: { name: 'hold' }, actor: { login: actor } }];
  const cases = {
    pause: { pauses: async () => [{ number: 1 }] },
    draft: { pr: PR(a.head, { draft: true }) },
    base: { pr: PR(a.head, { base: { ref: 'master' } }) },
    'no label': { pr: PR(a.head, { labels: [] }) },
    hold: { pr: PR(a.head, { labels: [{ name: 'auto-land' }, { name: 'hold' }] }) },
    'hold lifted by the agent app': { timeline: async () => held('agent[bot]') },
    'changes requested': { reviews: async () => [{ user: { login: 'owner' }, state: 'CHANGES_REQUESTED' }, { user: { login: 'owner' }, state: 'COMMENTED' }] },
    window: { statuses: async (sha) => (sha === 'd1' ? [status('ci', '', 60)] : [status('flow', 'window', 9), status('ci', '', 40)]) },
    'no flow status': { statuses: async () => [status('ci', '', 60)] },
    'develop red': { statuses: async (sha) => (sha === 'd1' ? [status('ci', '', 60, 'failure')] : [status('flow', 'window', 30), status('ci', '', 40)]) },
    'in flight': { developCommits: async () => ['n1', 'n2', 'n3', 'd1'], statuses: async (sha) => (sha.startsWith('n') ? [] : sha === 'd1' ? [status('ci', '', 60)] : [status('flow', 'window', 30), status('ci', '', 40)]) },
    cap: { landings: async () => 2 },
    'slow queue': { queueWaits: async () => [70, 80, 5] },
    'unknown queue': { queueWaits: async () => [] },
  };
  // a plans-only change has no veto minutes, so the window case needs source
  const code = source({ 'src/a.js': '1\n' });
  const passed = async () => records('pass');
  for (const [name, over] of Object.entries(cases)) {
    const src = name === 'window' ? code : a;
    assert.deepEqual(await run(src, fake(src.head, { ...over, ...(over.pr ? { pr: { ...over.pr, head: { ...over.pr.head, sha: src.head } } } : {}) }), { records: passed }), NONE, name);
  }
  assert.equal((await run(a, fake(a.head, { timeline: async () => held('owner') }))).action, 'merge');
});

/** The records the review harness writes for one head, from a fixture of its seats. */
function records(kind) {
  const seats = [{ seat: 'finder', ok: true, covered: ['src/a.js'] }, { seat: 'referee', ok: true }];
  const open = kind === 'block' ? [{ id: 'a', severity: 'important', security: false, valid: true, mark: 'confirmed' }] : [];
  const v = verdict({ open, gates: {}, wanted: [], models: true, seats, changed: ['src/a.js'], items: [], asked: [], malformed: false });
  return effects(v, { open, advisory: false }).records;
}

test('a source change waits for a passing record of review/verdict.mjs', async () => {
  const a = source({ 'src/a.js': '1\n' });
  assert.deepEqual(await run(a, fake(a.head)), NONE);
  assert.deepEqual(await run(a, fake(a.head), { records: async () => records('block') }), NONE);
  assert.equal((await run(a, fake(a.head), { records: async () => records('pass') })).action, 'merge');
});

test('the window carries over the lander base merge that left the change as it was', async () => {
  const src = source(undefined, { behind: true });
  git(src.dir, 'checkout', '-q', 'pr7');
  git(src.dir, '-c', `user.name=${LANDER}`, 'merge', '-q', '--no-ff', '--no-edit', 'develop');
  const head = git(src.dir, 'rev-parse', 'HEAD');
  git(src.dir, 'update-ref', 'refs/pull/7/head', head);
  git(src.dir, 'checkout', '-q', 'develop');
  const code = async (sha) => (sha === 'd1' ? [status('ci', '', 60)] : [status('flow', 'window', sha === src.head ? 30 : 0), status('ci', '', 40)]);
  const api = fake(head, { statuses: code, pr: PR(head, { labels: [{ name: 'auto-land' }] }) });
  assert.deepEqual(await run(src, api), { action: 'merge', pr: 7, sha: head });
});

const SHA = 'a'.repeat(40);
const app = { appId: '1', appKey: 'key' };
function write(api) {
  const calls = { mint: [], exec: [] };
  return { calls, opts: { api, pr: 7, sha: SHA, app, source: '/base', mint: (m) => (calls.mint.push(m), 'tok'), exec: (...a) => (calls.exec.push(a), 0) } };
}

test('merge runs land.sh of the base checkout, pinned, and writes nothing else', async () => {
  const w = write(fake(SHA));
  assert.equal(await merge(w.opts), 'ran');
  assert.equal(w.calls.exec.length, 1);
  const [cmd, args, { cwd, env }] = w.calls.exec[0];
  assert.deepEqual([cmd, args, cwd], ['sh', ['scripts/land.sh', '7'], '/base']);
  assert.deepEqual([env.LAND_PHASE, env.LAND_SHA, env.GH_TOKEN, env.LAND_WORD], ['merge', SHA, 'tok', 'auto']);
  assert.equal(env.APP_KEY, undefined);
  assert.equal(w.opts.api.updated.length, 0);
});

test('merge refuses a base that is not develop before any token is minted', async () => {
  const w = write(fake(SHA, { pr: PR(SHA, { base: { ref: 'master' } }) }));
  await assert.rejects(merge(w.opts), /base is not develop/);
  assert.deepEqual(w.calls, { mint: [], exec: [] });
});

test('update and merge do nothing and mint nothing when off, unnamed, held or without the app', async () => {
  for (const step of [update, merge]) {
    for (const over of [{ api: fake(SHA, { config: async () => config(false) }) }, { pr: null, sha: '' }, { app: { appId: '', appKey: '' } }, { api: fake(SHA, { pauses: async () => [{}] }) }, { api: fake('b'.repeat(40)) }]) {
      const w = write(over.api ?? fake(SHA));
      assert.equal(await step({ ...w.opts, ...over }), 'idle');
      assert.deepEqual(w.calls, { mint: [], exec: [] });
    }
  }
});

test('update asks for contents write only and pins the head', async () => {
  const api = fake(SHA);
  const w = write(api);
  assert.equal(await update(w.opts), 'ran');
  assert.deepEqual(w.calls.mint.map((m) => m.permissions), [{ contents: 'write' }]);
  assert.deepEqual(api.updated, [['tok', 7, SHA]]);
});

test('the record of a run says whether the lander landed it', async () => {
  const merged = PR(SHA, { merged: true, merged_by: { login: LANDER }, additions: 300, deletions: 200 });
  const api = fake(SHA, { pr: merged, files: async () => ['docs/a.md'], commits: async () => [{ parents: [1, 2] }, { parents: [1] }] });
  assert.deepEqual(await outcome({ api, pr: 7, sha: SHA }), ['pr.landed', 'repo=src', 'pr=7', `sha=${SHA}`, 'word=auto', 'area=docs', 'tier=medium', 'lines=500', 'rounds=2', 'updates=1', 'waited_ms=0']);
  assert.deepEqual(await outcome({ api: fake(SHA), pr: 7, sha: SHA }), ['land.aborted', 'pr=7', `sha=${SHA}`, 'reason=land-refused']);
});

test('the outputs are a closed set, checked before they are written', () => {
  const file = join(root, 'out');
  writeFileSync(file, '');
  emit({ action: 'merge', pr: 7, sha: SHA }, file);
  emit({ action: 'none' }, file);
  assert.equal(readFileSync(file, 'utf8'), `action=merge\npr=7\nsha=${SHA}\naction=none\npr=\nsha=\n`);
  for (const bad of [{ action: 'x' }, { action: 'merge', pr: '7\nx=1', sha: SHA }, { action: 'merge', pr: 7, sha: 'develop' }, { action: 'merge' }]) assert.throws(() => emit(bad, file));
});
