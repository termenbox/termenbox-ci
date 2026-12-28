import test from 'node:test';
import assert from 'node:assert/strict';
import { workflows } from './workflows.mjs';

const run = (changed, read = () => 'text') => workflows({ changed, base: 'b', head: 'h', read });

const HELD = {
  workflow: '.github/workflows/ci.yaml',
  'composite action': '.github/actions/finish/action.yml',
  'script of an action': '.github/actions/app-token/mint.sh',
  'other file under .github': '.github/process.json',
  script: 'scripts/check-action-refs.mjs',
  'release script': 'release/publish_r2.sh',
  'nested release script': 'release/gate/check-security-review.mjs',
  'flow code': 'flow/run.mjs',
  'review code': 'review/run.mjs',
  'instructions of a review job': 'review/prompts/finder.md',
  'sweep script': 'sweep/security-sweep.sh',
  'worker code': 'worker/src/index.js',
  'package manifest': 'package.json',
  lockfile: 'package-lock.json',
  'package settings': '.npmrc',
  'new root file': 'Makefile',
  'new directory': 'tools/build.py',
  'document outside the named places': 'worker/README.md',
  'script among the documents': 'docs/build.mjs',
  'name that only starts like a document': 'README.md.sh',
};
for (const [kind, path] of Object.entries(HELD)) {
  test(`held: ${kind}`, () => {
    assert.deepEqual(run([path]), { result: 'hold', why: [`${path}: a job may run it`] });
  });
}

test('an unrelated change is not held', () => {
  assert.deepEqual(run(['README.md', 'LICENSE', 'NOTICES', 'docs/a.md', 'docs/b/c.md']), { result: 'pass', why: [] });
});

test('one held path among documents holds, and only it is named', () => {
  assert.deepEqual(run(['README.md', 'scripts/x.sh']), { result: 'hold', why: ['scripts/x.sh: a job may run it'] });
});

test('a removed script is held', () => {
  assert.equal(run(['scripts/x.sh'], () => false).result, 'hold');
});

// a rename lists both names, and the old one is read only in the base
test('a rename counts both names', () => {
  const renamed = (from) => (sha, path) => ((path === from) === (sha === 'b') ? 'text' : null);
  assert.equal(run(['scripts/x.sh', 'docs/x.md'], renamed('scripts/x.sh')).result, 'hold');
  assert.equal(run(['docs/x.md', 'scripts/x.sh'], renamed('docs/x.md')).result, 'hold');
  assert.equal(run(['docs/a.md', 'docs/b.md'], renamed('docs/a.md')).result, 'pass');
});

test('a removed document passes', () => {
  assert.equal(run(['docs/a.md'], () => false).result, 'pass');
});

test('what cannot be read never passes', () => {
  for (const r of [
    run(null), run([]), run(['']), run([1]), run(['README.md'], () => null), run(['README.md'], () => undefined),
    run(['scripts/x.sh', 'README.md'], () => null), run(['README.md'], () => { throw new Error('x'); }),
    run(['README.md'], null), workflows(),
  ]) assert.equal(r.result, 'unreadable');
});
