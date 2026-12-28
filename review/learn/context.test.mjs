import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';

import { place } from '../records.mjs';
import { main } from '../run.mjs';
import { mapped, MAP } from './context.mjs';

const root = mkdtempSync(join(tmpdir(), 'review-context-'));
after(() => rmSync(root, { recursive: true, force: true }));

const KEY = 'sk-test-0123456789abcdef';
// a stand-in for the flow code of the source's base: nothing is a stop
const FLOW = {
  '.github/process.json': JSON.stringify({ owner_login: 'owner', agent_app: 'agent[bot]' }),
  'scripts/check-security-surface.mjs': '',
  'scripts/flow.mjs': 'export const CONFIG = {}, baseContext = () => ({}), changesBetween = () => [], diffContext = (b) => b, classify = () => ({});\n',
};
const map = (...entries) => JSON.stringify({ entries });

/** One finder stage over `base` then `head`; `rules` is a commit on top whose map the replay would use. */
async function finder(base, head, { rules } = {}) {
  const dir = mkdtempSync(join(root, 'repo-'));
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).trim();
  git('init', '-q');
  const commit = (files) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    git('add', '-A');
    git('commit', '-qm', 'c', '--allow-empty');
    return git('rev-parse', 'HEAD');
  };
  const baseSha = commit({ ...FLOW, ...base });
  const headSha = commit(head);
  const out = join(dir, '..', `${headSha}-${Math.random()}`);
  mkdirSync(out);
  const pr = { number: 7, state: 'open', draft: false, user: { login: 'agent[bot]' }, base: { sha: baseSha, ref: 'develop' }, head: { sha: headSha, ref: 'x', repo: { full_name: 'termenbox/termenbox-source' } } };
  writeFileSync(join(out, 'pr.json'), JSON.stringify(pr));
  writeFileSync(join(out, 'runs.json'), JSON.stringify({ workflow_runs: [] }));
  const sent = [];
  const client = { messages: { stream: (request) => {
    sent.push(JSON.parse(request.messages[0].content));
    return { finalMessage: async () => ({ stop_reason: 'end_turn', usage: {}, content: [{ type: 'text', text: '{"findings":[]}' }] }) };
  } } };
  const env = { RUNNER_TEMP: out, REVIEW_OUT: out, REVIEW_PR_FILE: join(out, 'pr.json'), REVIEW_RUNS_FILE: join(out, 'runs.json'), REVIEW_GIT_DIR: join(dir, '.git'), ANTHROPIC_API_KEY: KEY };
  const code = await main('finder', env, { makeClient: async () => client, say: () => {}, rulesTip: rules && commit(rules) });
  return { code, sent, record: code === 0 ? JSON.parse(readFileSync(join(out, 'finder.json'), 'utf8')) : undefined };
}

test('a path matches itself or a directory that ends in a slash', () => {
  const text = map({ when: ['a/', 'b.js'], read: ['x', 'y'] }, { when: ['c.js'], read: ['y', 'z'] });
  assert.deepEqual(mapped(text, ['a/deep/f.js']), ['x', 'y']);
  assert.deepEqual(mapped(text, ['b.js', 'c.js']), ['x', 'y', 'z']);
  assert.deepEqual(mapped(text, ['ab.js', 'b.js.bak']), []);
  assert.deepEqual(mapped(null, ['b.js']), []);
  for (const bad of ['{', '{}', map({ when: 'a', read: [] }), map({ when: ['a'] })]) assert.throws(() => mapped(bad, ['a']));
});

test('the files of a map entry reach the finder when its paths change', async () => {
  const { sent, record } = await finder({ [MAP]: map({ when: ['src/'], read: ['lib/far.js'] }), 'lib/far.js': 'const far = 1;\n', 'src/a.js': '1\n' }, { 'src/a.js': '2\n' });
  assert.deepEqual(sent[0].alsoRead, [{ path: 'lib/far.js', text: 'const far = 1;\n' }]);
  // and it counts as received, so a later diagnosis does not say it was never read
  assert.equal(place({ finder: record, open: [], closed: [] }, { file: 'lib/far.js', line: 1 }), 'not-raised');
  assert.deepEqual(record.seats[0].received.head, ['lib/far.js']);
});

test('other paths change nothing, and the head cannot write the map', async () => {
  const files = { 'lib/far.js': 'far\n', 'src/a.js': '1\n', 'other.js': '1\n' };
  const none = await finder({ ...files, [MAP]: map({ when: ['src/'], read: ['lib/far.js'] }) }, { 'other.js': '2\n' });
  assert.equal(none.sent[0].alsoRead, undefined);
  const own = await finder(files, { 'src/a.js': '2\n', [MAP]: map({ when: ['src/'], read: ['lib/far.js'] }) });
  assert.equal(own.sent[0].alsoRead, undefined);
});

test('a file that cannot be given is named, not dropped, and does not count as received', async () => {
  const base = { [MAP]: map({ when: ['src/a.js'], read: ['gone.js', 'big.js', 'lib/far.js'] }), 'big.js': 'x'.repeat(100_001), 'lib/far.js': 'far\n', 'src/a.js': '1\n' };
  const { sent, record } = await finder(base, { 'src/a.js': '2\n' });
  assert.deepEqual(sent[0].alsoRead, [{ path: 'gone.js', note: 'not included' }, { path: 'big.js', note: 'not included' }, { path: 'lib/far.js', text: 'far\n' }]);
  assert.deepEqual(record.seats[0].received.head, ['lib/far.js']);
});

test('a broken map stops the review before any model call', async () => {
  const { code, sent } = await finder({ [MAP]: '{', 'src/a.js': '1\n' }, { 'src/a.js': '2\n' });
  assert.equal(code, 1);
  assert.equal(sent.length, 0);
});

test('a replay reads the map of the rules commit', async () => {
  const { sent } = await finder({ 'lib/far.js': 'far\n', 'src/a.js': '1\n' }, { 'src/a.js': '2\n' }, { rules: { [MAP]: map({ when: ['src/'], read: ['lib/far.js'] }) } });
  assert.deepEqual(sent[0].alsoRead, [{ path: 'lib/far.js', text: 'far\n' }]);
});
