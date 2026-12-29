import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';

import { chooseIntent, covered, diffText, openChange, steps } from './change.mjs';
import { main, startsOf } from './run.mjs';

const root = mkdtempSync(join(tmpdir(), 'review-run-'));
after(() => rmSync(root, { recursive: true, force: true }));

const KEY = 'sk-test-0123456789abcdef';
process.env.ANTHROPIC_API_KEY = KEY;
const PLAN = 'notes/demo.md';
const plan = (mark) => `<!-- plan\nbranch: feat/demo\n-->\n# Demo\n\n### 1.1 Add the guard — [${mark}]\nDo: MARKER-WORDING\n\n### 1.2 Try it on a phone — [ ]\nContext: Owner kind: person\n`;

// a stand-in for the flow code of the source's base: the same exports, a list of its own
const FLOW = {
  '.github/process.json': JSON.stringify({ owner_login: 'owner', agent_app: 'agent[bot]', hard_stop: { stop: ['guarded/'] } }),
  'scripts/check-security-surface.mjs': 'export const starts = (p, s) => p.startsWith(s);\n',
  'scripts/flow.mjs': `import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { starts } from './check-security-surface.mjs';
export const CONFIG = JSON.parse(readFileSync(new URL('../.github/process.json', import.meta.url)));
export const baseContext = (ref, cwd) => ({ ref: execFileSync('git', ['rev-parse', ref], { cwd, encoding: 'utf8' }) });
export const changesBetween = (from, to, cwd) => execFileSync('git', ['diff', '--name-only', from, to], { cwd, encoding: 'utf8' }).split('\\n').filter(Boolean);
export const diffContext = (base) => base;
export function classify(changes, ctx, cfg) {
  if (process.env.ANTHROPIC_API_KEY) throw new Error('the key reached the flow code');
  const edge = changes.filter((p) => cfg.stop.some((s) => starts(p, s)));
  return edge.length ? { edge } : {};
}
`,
};

function repo(files) {
  const dir = mkdtempSync(join(root, 'repo-'));
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).trim();
  git('init', '-q');
  const commit = (changes) => {
    for (const [path, text] of Object.entries(changes)) {
      if (text === null) rmSync(join(dir, path), { force: true });
      else {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text);
      }
    }
    git('add', '-A');
    git('commit', '-qm', 'c');
    return git('rev-parse', 'HEAD');
  };
  const base = commit({ ...FLOW, ...files.base });
  files.link?.(dir);
  files.before?.(dir);
  return { dir, gitDir: join(dir, '.git'), base, head: commit(files.head) };
}

const demo = () => repo({
  base: { 'src/secret-name.js': 'const a = 1;\n', 'src/old.js': 'gone\n', 'src/move.js': 'one\ntwo\nthree\nfour\n', [PLAN]: plan(' ') },
  head: { 'src/secret-name.js': 'const a = PRIVATE_LINE;\n', 'src/old.js': null, 'src/move.js': null, 'src/moved.js': 'one\ntwo\nthree\nfour\n', 'src/blob.bin': '\0\x01', '.gitattributes': '*.js -diff\n', [PLAN]: plan('x') },
  link: (dir) => symlinkSync('/etc/passwd', join(dir, 'src/link')),
});

const change = (r) => openChange({ gitDir: r.gitDir, scratch: mkdtempSync(join(root, 's-')), baseTip: r.base, head: r.head });

test('the file list matches the diff, and no attribute of the change hides a hunk', () => {
  const r = demo();
  const c = change(r);
  const names = execFileSync('git', ['-C', r.dir, 'diff', '--no-renames', '--name-only', r.base, r.head], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual([...c.changed].sort(), names.sort());
  const { diff, included } = diffText(c);
  assert.match(diff, /PRIVATE_LINE/);
  assert.match(diff, /not text, no diff: src\/blob\.bin/);
  assert.deepEqual([...covered(c.entries, included, { base: [], head: [] })].sort(), names);
});

test('a diff left out is covered only when every side was read whole', () => {
  const c = change(demo());
  const { diff, included } = diffText(c, 0);
  assert.doesNotMatch(diff, /PRIVATE_LINE/);
  assert.ok(!covered(c.entries, included, { base: [], head: ['src/secret-name.js'] }).includes('src/secret-name.js'));
  const got = covered(c.entries, included, { base: ['src/secret-name.js', 'src/old.js'], head: ['src/secret-name.js'] });
  assert.ok(got.includes('src/secret-name.js') && got.includes('src/old.js') && got.includes('src/blob.bin'));
});

test('read tells a removed file from a renamed or an unreadable one, and no symlink is written', () => {
  const c = change(demo());
  assert.equal(c.read(c.head, 'src/secret-name.js'), 'const a = PRIVATE_LINE;\n');
  assert.equal(c.read(c.head, 'src/old.js'), false);
  assert.equal(c.read(c.base, 'src/old.js'), 'gone\n');
  for (const [sha, path] of [[c.head, 'src/move.js'], [c.head, 'src/link'], [c.head, 'src'], [c.head, 'src/blob.bin'], [c.head, 'nowhere'], ['f'.repeat(40), 'src/old.js']]) assert.equal(c.read(sha, path), null);
  const trees = c.writeTrees(mkdtempSync(join(root, 't-')));
  assert.equal(readFileSync(join(trees.head, 'src/moved.js'), 'utf8'), 'one\ntwo\nthree\nfour\n');
  assert.ok(!existsSync(join(trees.head, 'src/link')));
});

test('the intent is the moved steps in the base wording, else the open steps of the head branch', () => {
  const c = change(demo());
  const moved = chooseIntent(c, 'other');
  assert.deepEqual(moved.asked, [`${PLAN} step 1.1`]);
  assert.match(moved.intentText, /\[ \]\nDo: MARKER-WORDING/);
  const still = change(repo({ base: { [PLAN]: plan(' ') }, head: { 'a.js': '1\n' } }));
  assert.deepEqual(chooseIntent(still, 'feat/demo'), { intentText: moved.intentText, asked: moved.asked, left: [`${PLAN} step 1.2`] });
  assert.deepEqual(chooseIntent(still, 'other'), { intentText: '', asked: [], left: [] });
  assert.equal(steps('## Phase [x]\n').size, 0);
});

test('every attempt of a run is a start, but not the running one', () => {
  const run = (id, run_attempt) => ({ id, run_attempt, run_started_at: '2026-01-01T00:00:00Z' });
  assert.equal(startsOf({ workflow_runs: [run(1, 2), run(2, 1)] }, '2').length, 2);
  assert.equal(startsOf({}, '2'), null);
});

// a model that reads one file, then answers by the schema it was asked for
function client(finding, seen) {
  return {
    messages: {
      stream(request) {
        seen.push(request);
        const finder = !!request.output_config.format.schema.properties.findings;
        const usage = { input_tokens: 1, output_tokens: 1 };
        const read = { stop_reason: 'tool_use', usage, content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: { side: 'head', path: 'src/secret-name.js' } }] };
        const given = finder ? [] : JSON.parse(request.messages[0].content).findings;
        const value = finder ? { findings: [finding] } : { answers: given.map((f) => ({ id: f.id, mark: 'unsure' })), items: [] };
        const done = { stop_reason: 'end_turn', usage, content: [{ type: 'text', text: JSON.stringify(value) }] };
        return { finalMessage: async () => (request.messages.length === 1 ? read : done) };
      },
    },
  };
}

function job(r, more = {}) {
  const dir = mkdtempSync(join(root, 'job-'));
  const pr = { number: 7, state: 'open', draft: false, user: { login: 'agent[bot]' }, base: { sha: r.base, ref: 'develop' }, head: { sha: r.head, ref: 'feat/demo', repo: { full_name: 'termenbox/termenbox-source' } }, ...more.pr };
  writeFileSync(join(dir, 'pr.json'), JSON.stringify(pr));
  writeFileSync(join(dir, 'runs.json'), JSON.stringify({ workflow_runs: [] }));
  return { RUNNER_TEMP: dir, REVIEW_OUT: join(dir, 'out'), REVIEW_PR_FILE: join(dir, 'pr.json'), REVIEW_RUNS_FILE: join(dir, 'runs.json'), REVIEW_GIT_DIR: r.gitDir, ANTHROPIC_API_KEY: KEY, ...more.env };
}

const PRIVATE = /PRIVATE|secret-name|MARKER|src\/|sk-test/;
const record = (env, stage) => JSON.parse(readFileSync(join(env.REVIEW_OUT, `${stage}.json`), 'utf8'));

test('a passing run prints nothing of the change, and both records are written', async () => {
  const env = job(demo());
  const log = [];
  const seen = [];
  const finding = { severity: 'important', security: false, file: 'src/secret-name.js', line: 1, failure: `PRIVATE FINDING ${KEY}` };
  const io = { say: (l) => log.push(l), makeClient: async () => client(finding, seen) };
  assert.equal(await main('finder', env, io), 0);
  assert.equal(await main('referee', env, io), 0);
  assert.deepEqual(log, ['review: done', 'review: done']);
  assert.doesNotMatch(log.join('\n'), PRIVATE);
  const finder = record(env, 'finder');
  assert.equal(finder.findings[0].failure, '[removed]');
  assert.ok(finder.leaked && finder.findings[0].id.startsWith(finder.head));
  assert.deepEqual(finder.seats[0].received.head, ['src/secret-name.js']);
  assert.equal(finder.seats[0].usage.input_tokens, 2);
  assert.deepEqual(record(env, 'referee').answers, [{ id: finder.findings[0].id, mark: 'unsure' }]);
  // no size tiers in this base: two finder passes, each with one tool call, then the referee's
  assert.equal(finder.passes, 2);
  assert.equal(seen.length, 6);
  assert.match(seen.at(-1).messages[2].content[0].content, /PRIVATE_LINE/);
});

test('the referee is shown the stored open findings, and the record says when they could not be read', async () => {
  const old = { id: 'old-1', severity: 'important', security: false, file: 'src/secret-name.js', line: 1, failure: 'STORED-WORDS', valid: true };
  for (const [stored, storeRead] of [[{ pr: 7, open: [old] }, true], [{ pr: 7, open: null }, false], [{ pr: 8, open: [] }, false], [undefined, false]]) {
    const env = job(demo());
    const seen = [];
    const io = { say: () => {}, makeClient: async () => client({ severity: 'nit', security: false }, seen) };
    assert.equal(await main('finder', env, io), 0);
    if (stored) writeFileSync(join(env.REVIEW_OUT, 'stored.json'), JSON.stringify(stored));
    assert.equal(await main('referee', env, io), 0);
    assert.equal(record(env, 'referee').storeRead, storeRead);
    assert.equal(seen.at(-1).messages[0].content.includes('STORED-WORDS'), storeRead);
    assert.equal(seen[0].messages[0].content.includes('STORED-WORDS'), false);
  }
});

test('a failing run prints nothing of the change or of the error', async () => {
  const env = job(demo());
  const log = [];
  const broken = { messages: { stream: () => ({ finalMessage: async () => { throw Object.assign(new Error('PRIVATE_LINE src/secret-name.js'), { status: 500 }); } }) } };
  const io = { say: (l) => log.push(l), makeClient: async () => broken };
  assert.equal(await main('finder', env, io), 1);
  assert.equal(await main('referee', env, io), 1);
  assert.equal(await main('finder', { ...env, REVIEW_GIT_DIR: '/nowhere/PRIVATE' }, io), 1);
  assert.deepEqual(log, ['review: failed', 'review: failed', 'review: failed']);
  assert.equal(record(env, 'finder').findings, null);
  assert.equal(record(env, 'finder').seats[0].why, 'http-500');
});

test('a documents-only change, a spent cap and a missing key call no model', async () => {
  const log = [];
  const io = { say: (l) => log.push(l), makeClient: async () => ({ messages: { stream: () => assert.fail('called') } }), now: Date.parse('2026-01-01T01:00:00Z') };
  const docs = job(repo({ base: { 'a.md': '1\n' }, head: { 'a.md': '2\n' } }));
  assert.equal(await main('finder', docs, io), 0);
  assert.equal(await main('referee', docs, io), 0);
  assert.equal(record(docs, 'finder').skipped, 'docs-only');
  const capped = job(demo());
  writeFileSync(capped.REVIEW_RUNS_FILE, JSON.stringify({ workflow_runs: [{ id: 1, run_attempt: 20, run_started_at: '2026-01-01T00:00:00Z' }] }));
  assert.equal(await main('finder', capped, io), 1);
  assert.equal(await main('finder', job(demo(), { env: { ANTHROPIC_API_KEY: '' } }), io), 1);
  assert.deepEqual(log, ['review: done', 'review: skipped', 'review: refused (capped)', 'review: refused (no-key)']);
});

test('a hard-stop change, an unlisted author or a list that cannot be read calls no model', async () => {
  const log = [];
  const io = { say: (l) => log.push(l), makeClient: async () => ({ messages: { stream: () => assert.fail('called') } }) };
  const plain = { base: { 'a.js': '1\n' }, head: { 'a.js': '2\n' } };
  const stopped = job(repo({ base: { 'guarded/a.js': '1\n' }, head: { 'guarded/a.js': '2\n' } }));
  assert.equal(await main('finder', stopped, io), 0);
  assert.equal(await main('referee', stopped, io), 0);
  assert.equal(record(stopped, 'finder').skipped, 'hard-stop');

  const r = repo(plain);
  const pr = (more) => ({ pr: { base: { sha: r.base, ref: 'develop' }, ...more } });
  assert.equal(await main('finder', job(r, pr({ user: { login: 'stranger' } })), io), 1);
  assert.equal(await main('finder', job(r, pr({ user: undefined })), io), 1);
  // a base other than develop is not code to run, whatever it holds
  const stacked = job(r, pr({ base: { sha: r.base, ref: 'feat/other' } }));
  assert.equal(await main('finder', stacked, io), 0);
  assert.equal(record(stacked, 'finder').skipped, 'hard-stop');
  for (const gone of ['scripts/flow.mjs', '.github/process.json']) {
    const broken = job(repo({ base: { ...plain.base, [gone]: null }, head: plain.head }));
    assert.equal(await main('finder', broken, io), 1);
  }
  assert.deepEqual(log, ['review: done', 'review: skipped', 'review: refused (unlisted-author)', 'review: refused (unlisted-author)', 'review: done', 'review: refused (hard-stop-unreadable)', 'review: refused (hard-stop-unreadable)']);
});

const uncalled = (log) => ({ say: (l) => log.push(l), makeClient: async () => ({ messages: { stream: () => assert.fail('called') } }) });

test('a draft, a closed pull request or one that cannot say calls no model', async () => {
  const log = [];
  const r = repo({ base: { 'a.js': '1\n' }, head: { 'a.js': '2\n' } });
  for (const pr of [{ draft: true }, { draft: undefined }, { state: 'closed' }, { state: undefined }]) assert.equal(await main('finder', job(r, { pr }), uncalled(log)), 1);
  assert.deepEqual(log, ['draft', 'draft', 'closed', 'closed'].map((w) => `review: refused (${w})`));
});

test('a changed file name that is not UTF-8 refuses the run instead of counting as covered', async () => {
  const r = repo({
    base: { 'a.js': '1\n' },
    head: {},
    before: (dir) => writeFileSync(Buffer.concat([Buffer.from(`${dir}/b`), Buffer.from([0xff])]), 'PRIVATE_LINE\n'),
  });
  assert.throws(() => change(r), /UTF-8/);
  const log = [];
  assert.equal(await main('finder', job(r), uncalled(log)), 1);
  assert.deepEqual(log, ['review: failed']);
});

const workflow = readFileSync(new URL('../.github/workflows/pr-review.yaml', import.meta.url), 'utf8');

// the other jobs hold the review repo's key; post.test.mjs covers them
const reviewJob = workflow.split(/^ {2}review:$/m)[1].split(/^ {2}\S/m)[0];

test('the review job names no secret but the model key, the log open key and the review app, and asks for no write', () => {
  const named = new Set([...reviewJob.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]));
  assert.deepEqual([...named].sort(), ['LOG_OPEN_KEY', 'REVIEW_APP_ID', 'REVIEW_APP_KEY', 'REVIEW_MODEL_KEY']);
  assert.doesNotMatch(reviewJob, /"write"|: write$/m);
  assert.deepEqual(/^ {4}permissions:\n((?: {6}.*\n)+)/m.exec(reviewJob)[1].trim().split(/\n\s*/), ['contents: read', 'actions: read']);
});

test('reviews run one at a time, so starts side by side cannot pass the cap', () => {
  assert.match(workflow, /^concurrency:\n {2}group: pr-review\n {2}cancel-in-progress: false$/m);
});

test('a merged pull request is reviewed over its own changes only, though its base is older than what it took in', async () => {
  const r = repo({ base: { 'a.js': '1\n' }, head: { 'own.js': 'mine\n' } });
  const git = (...a) => execFileSync('git', ['-C', r.dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).trim();
  const commit = (path) => {
    writeFileSync(join(r.dir, path), `${path}\n`);
    git('add', '-A');
    git('commit', '-qm', path);
    return git('rev-parse', 'HEAD');
  };
  // develop moves, the branch takes it in, develop moves again, then the branch lands squashed
  git('checkout', '-q', '-b', 'topic', r.head);
  git('checkout', '-q', '-b', 'develop', r.base);
  commit('taken.js');
  git('checkout', '-q', 'topic');
  git('merge', '-q', '--no-edit', 'develop');
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'develop');
  commit('later.js');
  git('merge', '-q', '--squash', 'topic');
  git('commit', '-qm', 'squash');
  const pr = { state: 'closed', merged: true, merge_commit_sha: git('rev-parse', 'HEAD'), head: { sha: head, ref: 'topic', repo: { full_name: 'termenbox/termenbox-source' } } };
  const log = [];
  const env = job(r, { pr });
  assert.equal(await main('finder', env, { say: (l) => log.push(l), makeClient: async () => client({ severity: 'nit', security: false, file: 'own.js', line: 1, failure: 'x' }, []) }), 0);
  assert.equal(await main('referee', env, { say: (l) => log.push(l), makeClient: async () => client(null, []) }), 0);
  assert.deepEqual(record(env, 'finder').changed, ['own.js']);
  assert.match(workflow, /if \.merged then \.merge_commit_sha else \.base\.sha end/);
  // closed without a merge is still refused
  assert.equal(await main('finder', job(r, { pr: { ...pr, merged: false } }), uncalled(log)), 1);
  assert.deepEqual(log, ['review: done', 'review: done', 'review: refused (closed)']);
});
