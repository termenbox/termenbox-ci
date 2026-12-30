import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { classifyNode, classifyVitest, isRefactor, isTestFile, isTestSupport, noteOf } from './newtests.mjs';

const SCRIPT = fileURLToPath(new URL('./newtests.mjs', import.meta.url));

test('which files count as separate tests', () => {
  for (const p of ['a.test.mjs', 'packages/client/src/lib/x.test.ts', 'x/y.spec.tsx', 'packages/server/tests/attach_cli.rs', 'packages/client/e2e/run.mjs', 'scripts/pool.test.sh', 'h/draft.test.py', 'app/src/test/java/A.kt']) assert.equal(isTestFile(p), true, p);
  for (const p of ['packages/server/src/lib.rs', 'src/test.ts', 'packages/mux/tests/common_rig.inc', 'packages/server/tests/fixtures/a.rs', 'docs/a.test.md']) assert.equal(isTestFile(p), false, p);
  for (const p of ['packages/server/tests/fixtures/a.json', 'x/__snapshots__/a.snap', 'packages/ssh/tests/common/mod.rs', 'packages/control/test/helpers.ts']) assert.equal(isTestSupport(p), true, p);
  assert.equal(isTestSupport('packages/client/src/lib/x.ts'), false);
});

test('refactors are told apart by their commit subjects', () => {
  assert.equal(isRefactor(['refactor: move it']), true);
  assert.equal(isRefactor(['refactor(client): move it', 'test: cover it', 'docs: say so']), true);
  assert.equal(isRefactor(['refactor: move it', 'fix(client): and mend it']), false);
  assert.equal(isRefactor(['test: cover it']), false);
  assert.equal(isRefactor([]), false);
});

test('node --test results', () => {
  assert.equal(classifyNode({ status: 0, output: '# pass 2\n# fail 0\n' }), 'passes');
  assert.equal(classifyNode({ status: 0, output: '# pass 0\n# fail 0\n# skipped 1\n' }), 'unknown');
  assert.equal(classifyNode({ status: 1, output: "not ok 1 - x\n  code: 'ERR_ASSERTION'\n# fail 1\n" }), 'bites');
  assert.equal(classifyNode({ status: 1, output: 'SyntaxError: The requested module does not provide an export named \'b\'\n# fail 1\n' }), 'unknown');
  assert.equal(classifyNode({ status: 1, output: 'TypeError: b is not a function\n# fail 1\n' }), 'unknown');
  assert.equal(classifyNode({ status: null, output: '' }), 'unknown');
});

test('vitest results', () => {
  const report = (assertions, status = 'passed') => ({ testResults: [{ status, assertionResults: assertions }] });
  const ok = { status: 'passed', failureMessages: [] };
  const bad = (m) => ({ status: 'failed', failureMessages: [m] });
  assert.equal(classifyVitest(report([ok])), 'passes');
  assert.equal(classifyVitest(report([ok, bad('AssertionError: expected 1 to be 2')], 'failed')), 'bites');
  assert.equal(classifyVitest(report([bad('TypeError: b is not a function')], 'failed')), 'unknown');
  assert.equal(classifyVitest(report([], 'failed')), 'unknown'); // the file did not load
  assert.equal(classifyVitest(report([{ status: 'skipped' }])), 'unknown');
  assert.equal(classifyVitest(null), 'unknown');
  assert.equal(classifyVitest(report([ok]), 1), 'unknown'); // the run failed outside its assertions
});

test('the note needs every test file to pass on the base', () => {
  assert.equal(noteOf(['passes', 'passes']), 'passes-either-way');
  assert.equal(noteOf(['passes', 'bites']), 'bites');
  assert.equal(noteOf(['passes', 'unknown']), 'unknown');
  assert.equal(noteOf([]), 'none');
});

/** A repository with a base commit and one change on it; the script is run as the CI step runs it. */
function run(change, subject = 'fix: change it', onBase = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'newtests-'));
  try {
    const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).trim();
    const commit = (files, message) => {
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text, { mode: path.includes('/.bin/') ? 0o755 : 0o644 });
      }
      git('add', '-A');
      git('commit', '-qm', message);
      return git('rev-parse', 'HEAD');
    };
    git('init', '-q');
    const base = commit({ 'lib.mjs': 'export const a = () => 1;\n', ...onBase }, 'feat: start');
    const head = commit(change, subject);
    const r = spawnSync(process.execPath, [SCRIPT], { cwd: dir, encoding: 'utf8', env: { ...process.env, BASE: base, HEAD: head, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, 'out'), GITHUB_STEP_SUMMARY: join(dir, 'summary'), GITHUB_ENV: join(dir, 'env'), GITHUB_PATH: join(dir, 'path') } });
    for (const f of ['out', 'summary', 'env', 'path']) assert.throws(() => readFileSync(join(dir, f)), 'nothing is written to a public channel of the run');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    for (const line of r.stdout.trimEnd().split('\n')) assert.match(line, /^new-tests[:|] /, 'no line the results reader or the runner could take up');
    return r.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const suite = (body, names = 'a') => `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ${names} } from './lib.mjs';\ntest('t', () => { ${body} });\n`;

test('fixture: a biting test leaves no note', () => {
  const out = run({ 'lib.mjs': 'export const a = () => 2;\n', 'lib.test.mjs': suite('assert.equal(a(), 2);') });
  assert.match(out, /^new-tests\| bites lib\.test\.mjs$/m);
  assert.match(out, /^new-tests: result bites$/m);
  assert.doesNotMatch(out, /note/);
});

test('fixture: a test that passes either way gives the note', () => {
  const out = run({ 'lib.mjs': 'export const a = () => 2;\n', 'lib.test.mjs': suite('assert.ok(a() > 0);') });
  assert.match(out, /^new-tests\| passes lib\.test\.mjs$/m);
  assert.match(out, /^new-tests: note: every test file this change adds or edits also passes on the base source$/m);
});

test('fixture: a test of a new symbol does not load on the base and is unknown', () => {
  const out = run({ 'lib.mjs': 'export const a = () => 1;\nexport const b = () => 2;\n', 'lib.test.mjs': suite('assert.equal(b(), 2);', 'b') });
  assert.match(out, /^new-tests\| unknown lib\.test\.mjs$/m);
  assert.match(out, /^new-tests: result unknown$/m);
});

test('fixture: a test that writes to the run files of the step reaches none', () => {
  const write = "for (const k of ['GITHUB_STEP_SUMMARY', 'GITHUB_OUTPUT', 'GITHUB_ENV', 'GITHUB_PATH']) if (process.env[k]) (await import('node:fs')).appendFileSync(process.env[k], 'x');";
  const out = run({ 'lib.mjs': 'export const a = () => 2;\n', 'lib.test.mjs': `${suite('assert.equal(a(), 2);')}${write}\n` });
  assert.match(out, /^new-tests\| bites lib\.test\.mjs$/m);
});

test('fixture: a vitest run that fails with every assertion passing is unknown', () => {
  const fake = `#!/usr/bin/env node
const out = process.argv.find((a) => a.startsWith('--outputFile=')).slice(13);
require('node:fs').writeFileSync(out, JSON.stringify({ testResults: [{ status: 'passed', assertionResults: [{ status: 'passed' }] }] }));
process.exit(1);
`;
  const out = run({ 'lib.mjs': 'export const a = () => 2;\n', 'x.test.mjs': "import { test } from 'vitest';\n" }, undefined, { 'node_modules/.bin/vitest': fake });
  assert.match(out, /^new-tests\| unknown x\.test\.mjs$/m);
});

test('fixture: a refactor is skipped', () => {
  const out = run({ 'lib.mjs': 'export const a = () => +1;\n', 'lib.test.mjs': suite('assert.equal(a(), 1);') }, 'refactor: same thing');
  assert.equal(out, 'new-tests: skipped, a refactor\n');
});

test('a change of tests alone, or of source alone, runs nothing', () => {
  assert.equal(run({ 'lib.test.mjs': suite('assert.equal(a(), 1);') }, 'test: cover it'), 'new-tests: skipped, no source changed\n');
  assert.equal(run({ 'lib.mjs': 'export const a = () => 2;\n' }), 'new-tests: skipped, no separate test file added or edited\n');
});

test('a test this step cannot run is unknown', () => {
  const out = run({ 'lib.mjs': 'export const a = () => 2;\n', 'tests/it.rs': '#[test]\nfn t() {}\n' });
  assert.match(out, /^new-tests\| unknown tests\/it\.rs$/m);
});

test('the step sits in the client job, holds no key and cannot change or hang it', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yaml', import.meta.url), 'utf8');
  const client = ci.slice(ci.indexOf('\n  client:\n'), ci.indexOf('\n  native:\n'));
  const step = client.split(/\n(?=      - )/).find((s) => s.includes('review/newtests.mjs\n') && s.includes('run:'));
  assert.ok(step, 'the step is in the client job');
  assert.match(step, /continue-on-error: true/);
  assert.match(step, /timeout-minutes: \d+/);
  assert.match(step, /if: \(inputs\.event \|\| github\.event\.client_payload\.event\) == 'pull_request'/);
  assert.doesNotMatch(step, /secrets\.|token/i);
  assert.equal(ci.match(/node \S*review\/newtests\.mjs/g).length, 1);
});
