import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { heldOut, planted, propose } from './cases.mjs';

const root = mkdtempSync(join(tmpdir(), 'review-cases-'));
after(() => rmSync(root, { recursive: true, force: true }));

// a stand-in for the flow code of the source: the same exports, a list of its own
const FLOW = {
  '.github/process.json': JSON.stringify({ owner_login: 'owner', agent_app: 'agent[bot]', hard_stop: { stop: ['guarded/'] } }),
  'scripts/check-security-surface.mjs': 'export const starts = (p, s) => p.startsWith(s);\n',
  'scripts/flow.mjs': `import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { starts } from './check-security-surface.mjs';
export const CONFIG = JSON.parse(readFileSync(new URL('../.github/process.json', import.meta.url)));
export const baseContext = (ref) => ref;
export const changesBetween = (from, to, cwd) => execFileSync('git', ['diff', '--name-only', from, to], { cwd, encoding: 'utf8' }).split('\\n').filter(Boolean);
export const diffContext = (base) => base;
export function classify(changes, ctx, cfg) {
  const edge = changes.filter((p) => cfg.stop.some((s) => starts(p, s)));
  return edge.length ? { edge } : {};
}
`,
};

const DAY = 86_400;
const START = 1_700_000_000;

function repo() {
  const dir = mkdtempSync(join(root, 'repo-'));
  const git = (args, at = START) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: `@${at} +0000`, GIT_COMMITTER_DATE: `@${at} +0000` } }).trim();
  git(['init', '-q']);
  const commit = (message, files, day = 0) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    git(['add', '-A']);
    git(['commit', '-qm', message], START + day * DAY);
    return git(['rev-parse', 'HEAD']);
  };
  return { dir, commit };
}

function history() {
  const { dir, commit } = repo();
  const sha = { root: commit('chore: start', FLOW) };
  sha[1] = commit('feat: one (#1)', { 'a.js': '1\n' }, 1);
  sha[2] = commit('feat: two (#2)', { 'b.js': '1\n' }, 2);
  sha[3] = commit('feat: guarded (#3)', { 'guarded/g.js': '1\n' }, 3);
  sha[4] = commit('docs: words (#4)', { 'n.md': 'x\n' }, 4);
  sha[5] = commit('feat: clean (#5)', { 'c.js': '1\n' }, 5);
  sha[6] = commit('fix: one again (#6)\n\nRe-fixes: #1, #3, #99', { 'a.js': '2\n' }, 6);
  sha[7] = commit('Revert "feat: two (#2)" (#7)', { 'b.js': '0\n' }, 7);
  sha[8] = commit('feat: recent (#8)', { 'd.js': '1\n' }, 30);
  return { dir, sha };
}

const run = (dir, more = {}) => propose({ source: dir, ref: 'HEAD', ...more });

test('a re-fix or revert makes the change it names a faulty case', () => {
  const { dir, sha } = history();
  const faulty = (run(dir)).cases.filter((c) => c.label === 'faulty');
  assert.deepEqual(faulty, [
    { label: 'faulty', base: sha.root, head: sha[1], confirmed: false, source: { kind: 're-fix', pr: 1, by: [{ pr: 6, sha: sha[6] }] } },
    { label: 'faulty', base: sha[1], head: sha[2], confirmed: false, source: { kind: 'revert', pr: 2, by: [{ pr: 7, sha: sha[7] }] } },
  ]);
});

test('clean cases are old enough, never named, and in the review scope', () => {
  const { dir, sha } = history();
  const { cases, left } = run(dir);
  // #3 is a hard stop, #4 is docs only, #8 is too young, #7 is a revert, #6 changes code
  assert.deepEqual(cases.filter((c) => c.label === 'clean').map((c) => c.source.pr), [6, 5]);
  assert.deepEqual(cases.find((c) => c.source.pr === 5), { label: 'clean', base: sha[4], head: sha[5], confirmed: false, source: { kind: 'history', pr: 5 } });
  assert.deepEqual(left, { 'hard-stop': 1, 'docs-only': 1, unreadable: 0, 'not-found': 1 });
});

test('the clean proposals stop at the number asked for, newest first', () => {
  const { dir } = history();
  assert.deepEqual((run(dir, { clean: 1 })).cases.filter((c) => c.label === 'clean').map((c) => c.source.pr), [6]);
});

test('the rules of the tip judge a change made before them', () => {
  const { dir, commit } = repo();
  commit('chore: start', { 'a.js': '0\n' });
  commit('feat: before the rules (#1)', { 'a.js': '1\n' }, 1);
  commit('fix: again (#2)\n\nRe-fixes: #1', { 'a.js': '2\n' }, 2);
  assert.equal(run(dir).left.unreadable, 1); // no rules anywhere: left out
  commit('chore: add the rules (#3)', FLOW, 3);
  assert.deepEqual(run(dir).cases.map((c) => [c.label, c.source.pr]), [['faulty', 1]]);
});

test('the command writes the proposals to the named file and prints counts only', () => {
  const { dir } = history();
  const out = join(dir, '..', 'cases.json');
  const printed = execFileSync(process.execPath, [fileURLToPath(new URL('./cases.mjs', import.meta.url)), '--source', dir, '--ref', 'HEAD', '--out', out], { encoding: 'utf8' });
  const { cases } = JSON.parse(readFileSync(out, 'utf8'));
  const held = (label) => cases.filter((c) => c.label === label && c.heldOut).length;
  assert.equal(printed, `faulty 2, clean 2, left out: hard-stop 1, docs-only 1, unreadable 0, not-found 1\nheld out: faulty ${held('faulty')}, clean ${held('clean')}\n`);
  assert.equal(cases.length, 4);
  assert.deepEqual(cases.map((c) => c.heldOut === true), cases.map((c) => heldOut(c.head)));
});

test('a traced fix makes a faulty case, and an unclean change is not proposed as clean', () => {
  const { dir, commit } = repo();
  commit('chore: start', FLOW);
  const first = commit('feat: one (#1)', { 'a.js': '1\n' }, 1);
  commit('feat: two (#2)', { 'b.js': '1\n' }, 2);
  const fix = commit('fix: one, naming nothing (#3)', { 'a.js': '2\n' }, 3);
  commit('feat: late (#4)', { 'd.js': '1\n' }, 30);
  const { cases } = run(dir, { traced: [{ pr: 1, by: [3] }], unclean: [2] });
  assert.deepEqual(cases.filter((c) => c.label === 'faulty').map((c) => [c.head, c.source]), [[first, { kind: 'traced', pr: 1, by: [{ pr: 3, sha: fix }] }]]);
  assert.deepEqual(cases.filter((c) => c.label === 'clean').map((c) => c.source.pr), [3]);
  assert.equal(run(dir, { traced: [{ pr: 9, by: [3] }] }).left['not-found'], 1);
  // no file in common, and a fix that came first
  assert.throws(() => run(dir, { traced: [{ pr: 2, by: [3] }] }), /cannot be a fix/);
  assert.throws(() => run(dir, { traced: [{ pr: 3, by: [1] }] }), /cannot be a fix/);
});

test('a planted fault is a commit of its own, the same each time', () => {
  const { dir, commit } = repo();
  const base = commit('chore: start', { ...FLOW, 'a.js': 'one\ntwo\nthree\n', 'guarded/g.js': '1\n' });
  const list = [{ base, edits: [{ path: 'a.js', at: 1, remove: 1, insert: ['ONE', 'more'] }, { path: 'a.js', at: 3, remove: 1, insert: [] }] }];
  const [made] = planted({ source: dir, ref: 'HEAD', list });
  assert.deepEqual(planted({ source: dir, ref: 'HEAD', list }), [made]);
  assert.deepEqual([made.label, made.tier, made.base, made.confirmed], ['faulty', 'planted', base, false]);
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  assert.equal(git('show', `${made.head}:a.js`), 'ONE\nmore\ntwo\n');
  assert.equal(git('rev-parse', 'HEAD').trim(), base);
  assert.equal(git('status', '--porcelain'), '');
  const one = (edit) => planted({ source: dir, ref: 'HEAD', list: [{ base, edits: [{ at: 1, remove: 1, insert: ['x'], ...edit }] }] });
  assert.throws(() => one({ path: 'guarded/g.js' }), /hard-stop/);
  assert.throws(() => one({ path: 'none.js' }), /no such file/);
  assert.throws(() => one({ path: 'a.js', at: 9 }), /outside the file/);
  assert.throws(() => one({ path: 'a.js', insert: ['one'] }), /change nothing/);
  // on top of a later change: the case holds that change and the fault
  const later = commit('feat: more (#1)', { 'b.js': 'new\n' }, 1);
  const [both] = planted({ source: dir, ref: 'HEAD', list: [{ base, from: later, edits: list[0].edits }] });
  assert.equal(git('diff', '--name-only', base, both.head), 'a.js\nb.js\n');
  assert.equal(git('rev-parse', `${both.head}^`).trim(), base);
});
