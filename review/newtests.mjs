// The test files a pull request adds or edits, run against the source of before it: `BASE=<sha> HEAD=<sha> node newtests.mjs`
// in a checkout of the head that may be thrown away, because the source files are put back as they were at the merge base.
// When every such file passes there too, a note says so. It is for the owner and never enters a verdict: tests written
// inside a source file are not seen, a test of a new symbol does not load (`unknown`), and the code under test runs in the
// same job and can forge the result. Everything goes to stdout, which in CI is the job's sealed log; no line has the shape
// that the results reader (scripts/ci_failure.py) or the runner picks up. The exit code is always 0.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOTAL_MS = 150_000;
const FILE_MS = 60_000;

const SUPPORT_DIR = /(^|\/)(fixtures|__fixtures__|__snapshots__)\//;
const TEST_DIR = /(^|\/)tests?\//;
const TEST_FILE = [/\.(test|spec)\.([mc]?[jt]sx?|sh|py)$/, /(^|\/)tests\/(?!common\/)(.*\/)?(?!mod\.rs$)[^/]*\.rs$/, /(^|\/)e2e\/.*\.([mc]?[jt]s)$/, /(^|\/)src\/(test|androidTest)\/.*\.(java|kt)$/];
// a missing export or module is a test of something new, not a test that found a fault
const MISSING = /is not a (function|constructor)|is not defined|does not provide an export|ERR_MODULE_NOT_FOUND|Cannot find (module|package)|Failed to (resolve|load)|SyntaxError/;

/** A file of its own that holds tests. Tests inside a source file are not told apart. */
export const isTestFile = (path) => !SUPPORT_DIR.test(path) && TEST_FILE.some((r) => r.test(path));

/** What tests read or share: kept as the head has it, so that a test can load on the base. */
export const isTestSupport = (path) => !isTestFile(path) && (SUPPORT_DIR.test(path) || TEST_DIR.test(path));

export function isRefactor(subjects) {
  const types = subjects.map((s) => /^(\w+)(\([^)]*\))?!?:/.exec(s)?.[1]);
  return types.includes('refactor') && !types.some((t) => t === 'feat' || t === 'fix' || t === 'perf');
}

/** `passes`, `bites` or `unknown` from the exit status and TAP output of `node --test` over one file. */
export function classifyNode({ status, output }) {
  const count = (name) => Number(new RegExp(`^# ${name} (\\d+)$`, 'm').exec(output)?.[1] ?? 0);
  if (status === 0) return count('pass') > 0 && count('fail') === 0 ? 'passes' : 'unknown';
  if (status === null || MISSING.test(output)) return 'unknown';
  return /ERR_ASSERTION|AssertionError/.test(output) ? 'bites' : 'unknown';
}

/** The same from vitest's JSON report over one file. */
export function classifyVitest(report, status = 0) {
  const suites = report?.testResults ?? [];
  const tests = suites.flatMap((s) => s.assertionResults ?? []);
  const failed = tests.filter((t) => t.status === 'failed');
  if (failed.some((t) => !MISSING.test((t.failureMessages ?? []).join('\n')))) return 'bites';
  if (failed.length || suites.some((s) => s.status === 'failed')) return 'unknown';
  // a run that failed outside its assertions (an unhandled error, a hook, a timeout) has not passed
  return status === 0 && tests.some((t) => t.status === 'passed') ? 'passes' : 'unknown';
}

export function noteOf(results) {
  if (!results.length) return 'none';
  if (results.includes('bites')) return 'bites';
  return results.every((r) => r === 'passes') ? 'passes-either-way' : 'unknown';
}

/** The nearest directory from the file up to `root` that holds `name`, else `root`. */
function above(root, path, name) {
  for (let d = dirname(join(root, path)); d.startsWith(root) && d !== root; d = dirname(d)) if (existsSync(join(d, name))) return d;
  return root;
}

function runFile(root, path, timeout) {
  // a browser script needs a server and a browser; other languages have no toolchain here
  if (/(^|\/)e2e\//.test(path) || !/\.[mc]?[jt]sx?$/.test(path)) return 'unknown';
  const text = readFileSync(join(root, path), 'utf8');
  const env = { ...process.env, CI: 'true' };
  delete env.NODE_TEST_CONTEXT; // set inside a `node --test` run; the inner run would report to it
  // the files by which a step writes to the run: nothing of a test belongs in them
  for (const name of ['GITHUB_STEP_SUMMARY', 'GITHUB_OUTPUT', 'GITHUB_ENV', 'GITHUB_PATH']) delete env[name];
  const opts = { env, encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 1 << 26 };
  if (/from\s+['"]vitest['"]/.test(text)) {
    const bin = join('node_modules', '.bin', 'vitest');
    const cwd = above(root, path, bin);
    const out = join(process.env.RUNNER_TEMP || tmpdir(), `new-tests-${process.pid}.json`);
    rmSync(out, { force: true });
    const { status } = spawnSync(join(cwd, bin), ['run', relative(cwd, join(root, path)), '--reporter=json', `--outputFile=${out}`], { ...opts, cwd });
    try {
      return classifyVitest(JSON.parse(readFileSync(out, 'utf8')), status);
    } catch {
      return 'unknown';
    } finally {
      rmSync(out, { force: true });
    }
  }
  if (!/['"]node:test['"]/.test(text)) return 'unknown';
  const cwd = above(root, path, 'package.json');
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', relative(cwd, join(root, path))], { ...opts, cwd });
  return classifyNode({ status: r.status, output: `${r.stdout ?? ''}${r.stderr ?? ''}` });
}

function main() {
  const say = (line) => process.stdout.write(`new-tests: ${line}\n`);
  const { BASE, HEAD } = process.env;
  if (![BASE, HEAD].every((s) => /^[0-9a-f]{40}$/.test(s ?? ''))) return say('skipped, no base and head commit');
  const git = (...args) => execFileSync('git', ['--literal-pathspecs', ...args], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });
  const root = resolve(git('rev-parse', '--show-toplevel').trim());
  process.chdir(root);
  const base = git('merge-base', BASE, HEAD).trim();
  if (isRefactor(git('log', '--no-merges', '--format=%s', `${base}..${HEAD}`).split('\n').filter(Boolean))) return say('skipped, a refactor');

  const fields = git('diff', '-M', '--name-status', '-z', base, HEAD).split('\0');
  const entries = [];
  for (let i = 0; fields[i];) {
    const status = fields[i++][0];
    const from = status === 'R' || status === 'C' ? fields[i++] : undefined;
    entries.push({ status, from, path: fields[i++] });
  }
  const tests = entries.filter((e) => e.status !== 'D' && isTestFile(e.path)).map((e) => e.path);
  if (!tests.length) return say('skipped, no separate test file added or edited');
  const source = entries.filter((e) => ![e.path, e.from].some((p) => p !== undefined && (isTestFile(p) || isTestSupport(p))));
  if (!source.some((e) => !e.path.endsWith('.md'))) return say('skipped, no source changed');

  for (const e of source) {
    if (e.status === 'A' || e.status === 'C' || e.status === 'R') rmSync(e.path, { force: true });
    const old = e.status === 'R' ? e.from : e.status === 'A' || e.status === 'C' ? undefined : e.path;
    if (old !== undefined) git('checkout', '-q', base, '--', old);
  }
  // the client imports a module built from this package before this step: it is still the head's
  const builtFromHead = source.some((e) => e.path.startsWith('packages/tenon/'));

  const deadline = Date.now() + TOTAL_MS;
  const results = tests.map((path) => {
    const left = deadline - Date.now();
    let result = 'unknown';
    try {
      if (left > 0 && !(builtFromHead && path.startsWith('packages/client/'))) result = runFile(root, path, Math.min(left, FILE_MS));
    } catch { /* unknown */ }
    process.stdout.write(`new-tests| ${result} ${/[\x00-\x1f]/.test(path) ? JSON.stringify(path) : path}\n`);
    return result;
  });
  const verdict = noteOf(results);
  say(verdict === 'passes-either-way' ? 'note: every test file this change adds or edits also passes on the base source' : `result ${verdict}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch {
    process.stdout.write('new-tests: skipped, the change could not be read or set up\n');
  }
}
