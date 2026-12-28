import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';

import { main, wilson } from './replay.mjs';

const root = mkdtempSync(join(tmpdir(), 'review-replay-'));
after(() => rmSync(root, { recursive: true, force: true }));

const KEY = 'sk-test-0123456789abcdef';

// the rules of the current tip: the cases are older and hold none of them
const RULES = {
  '.github/process.json': JSON.stringify({ owner_login: 'owner', agent_app: 'agent[bot]', auto_land: { size: { small: { lines: 100, files: 5 } } } }),
  'scripts/check-security-surface.mjs': 'export const starts = (p, s) => p.startsWith(s);\n',
  'scripts/flow.mjs': `export const CONFIG = {};
export const baseContext = () => ({});
export const changesBetween = () => [];
export const diffContext = (base) => base;
export const classify = () => ({});
`,
};

// one faulty and one clean change, then the rules arrive, as in a history older than the harness
const source = (() => {
  const dir = mkdtempSync(join(root, 'repo-'));
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).trim();
  git('init', '-q');
  const commit = (changes) => {
    for (const [path, text] of Object.entries(changes)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    git('add', '-A');
    git('commit', '-qm', 'c');
    return git('rev-parse', 'HEAD');
  };
  const first = commit({ 'src/secret-name.js': 'const a = 1;\n', 'src/other.js': 'const b = 1;\n' });
  const faulty = commit({ 'src/secret-name.js': 'const a = PRIVATE_BUG;\n' });
  const clean = commit({ 'src/other.js': 'const b = 2;\n' });
  const tip = commit(RULES);
  const cases = [
    { label: 'faulty', base: first, head: faulty, confirmed: false, source: { kind: 're-fix' } },
    { label: 'clean', base: faulty, head: clean, confirmed: false, source: { kind: 'history' } },
  ];
  return { dir, tip, cases };
})();

/** A model: finds the planted line, and the referee confirms it except in the reviews `refutes` names. */
function model({ refutes = () => false, fail = false, security = false, noisy = false, during = () => {} } = {}) {
  const seen = [];
  let referees = 0;
  const stream = (request) => {
    seen.push(request);
    const asked = JSON.parse(request.messages[0].content);
    const finder = !!request.output_config.format.schema.properties.findings;
    during(finder);
    const bug = asked.diff.includes('PRIVATE_BUG');
    const found = bug || (noisy && finder) ? [{ severity: 'important', security, file: bug ? 'src/secret-name.js' : 'src/other.js', line: 1, failure: 'PRIVATE_WORDS' }] : [];
    let value = { findings: found };
    if (!finder) {
      const refuted = bug && refutes(++referees);
      value = { answers: asked.findings.map((f) => ({ id: f.id, mark: refuted ? 'refuted' : 'confirmed', cite: { file: f.file, line: f.line } })), items: [] };
    }
    const msg = { stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 1000 }, content: [{ type: 'text', text: JSON.stringify(value) }] };
    return { finalMessage: async () => { if (fail) throw new Error('PRIVATE_WORDS'); return msg; } };
  };
  return { seen, makeClient: async () => ({ messages: { stream } }) };
}

function args(more = {}, cases = source.cases) {
  const dir = mkdtempSync(join(root, 'job-'));
  writeFileSync(join(dir, 'cases.json'), JSON.stringify({ cases }));
  const options = { cases: join(dir, 'cases.json'), source: source.dir, out: join(dir, 'out'), rules: source.tip, runs: '2', limit: '20', ...more };
  return { out: options.out, argv: Object.entries(options).filter(([, v]) => v !== undefined).flatMap(([k, v]) => [`--${k}`, v]) };
}

async function run(more, io = {}, cases) {
  const { out, argv } = args(more, cases);
  const log = [];
  const code = await main(argv, { ANTHROPIC_API_KEY: KEY }, { say: (l) => log.push(l), ...io });
  const path = join(out, 'report.json');
  return { code, log: log.join('\n'), report: existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null, out };
}

const PRIVATE = /PRIVATE|secret-name|src\/|sk-test/;

test('two runs of two cases give a report with its spread, and nothing of the change is printed', async () => {
  // the referee refutes in the second run, so the runs differ
  const m = model({ refutes: (n) => n === 2 });
  const { code, log, report, out } = await run({}, { makeClient: m.makeClient });
  assert.equal(code, 0, log);
  assert.doesNotMatch(log, PRIVATE);
  assert.doesNotMatch(JSON.stringify(report), PRIVATE);
  assert.equal(report.results.length, 4);
  // small changes by the tip's tiers: one finder pass and the referee
  assert.equal(m.seen.length, 8);

  const { faulty, clean } = report.summary.referee;
  assert.deepEqual(faulty.perRun.map((r) => r.block), [1, 0]);
  assert.deepEqual(faulty.perRun.map((r) => r.pass), [0, 1]);
  assert.deepEqual([faulty.blocked.n, faulty.blocked.rate, faulty.unstable], [1, 0.5, 1]);
  assert.deepEqual(faulty.blocked.interval, wilson(0.5, 1));
  assert.deepEqual(clean.perRun.map((r) => r.pass), [1, 1]);
  assert.equal(clean.blocked.rate, 0);
  // the same runs, scored without the referee
  assert.deepEqual(report.summary.finderOnly.faulty.perRun.map((r) => r.block), [1, 1]);
  // a block is not a catch until a person reads what was named
  assert.deepEqual(report.naming, { needsPerson: 1, missed: 1 });
  assert.match(log, /needs a person/);

  // 1000 + 1000 tokens a request at the model's price
  assert.equal(report.spent.toFixed(4), (8 * 0.012).toFixed(4));
  assert.equal(report.cost.perRun.length, 2);
  assert.equal(report.time.perRun.length, 2);
  assert.ok(existsSync(join(out, 'run1', 'case1', 'finder.json')));
});

test('it does not start without a spend limit, a key or an empty output directory', async () => {
  const never = { makeClient: async () => assert.fail('called') };
  for (const limit of [undefined, '0', '-1', 'none', 'Infinity']) {
    const got = await run({ limit }, never);
    assert.equal(got.code, 1);
    assert.match(got.log, /--limit/);
    assert.equal(got.report, null);
  }
  const { argv } = args();
  const log = [];
  assert.equal(await main(argv, {}, { say: (l) => log.push(l), ...never }), 1);
  assert.equal(await main(args({ out: root }).argv, { ANTHROPIC_API_KEY: KEY }, { say: (l) => log.push(l), ...never }), 1);
  assert.equal(log.length, 2);
});

test('it stops before the request that could pass the limit, and counts no cut review', async () => {
  // a request is held at its worst case, about 0.34 dollars; each one here costs 0.012
  const m = model();
  const { code, log, report } = await run({ limit: '0.392' }, { makeClient: m.makeClient });
  assert.equal(code, 1);
  assert.match(log, /stopped at the spend limit/);
  assert.ok(report.stopped && report.spent <= 0.392);
  assert.equal(m.seen.length, 5);
  assert.equal(report.results.length, 2);
  const none = model();
  const got = await run({ limit: '0.1' }, { makeClient: none.makeClient });
  assert.equal(none.seen.length, 0);
  assert.equal(got.report.results.length, 0);
});

test('a request that fails is charged at its worst case and gives no verdict', async () => {
  const { report, log } = await run({ runs: '1' }, { makeClient: model({ fail: true }).makeClient });
  assert.deepEqual(report.results.map((r) => r.outcome), ['no-verdict', 'no-verdict']);
  assert.ok(report.spent > 0.64 && report.spent <= 20);
  // no reading: in no rate, and no miss
  for (const label of ['faulty', 'clean']) assert.equal(report.summary.referee[label].blocked.n, 0);
  assert.deepEqual(report.naming, { needsPerson: 0, missed: 0 });
  assert.match(log, /no verdict: 2 reviews/);
  assert.doesNotMatch(log, PRIVATE);
});

test('held-out cases run only when asked for, and a case that cannot be reviewed enters no rate', async () => {
  const cases = [{ ...source.cases[0], heldOut: true }, source.cases[1], { ...source.cases[1], head: 'f'.repeat(40) }];
  const tune = await run({ runs: '1' }, { makeClient: model().makeClient }, cases);
  assert.deepEqual(tune.report.results.map((r) => [r.case, r.outcome]), [[2, 'pass'], [3, 'failed']]);
  assert.equal(tune.code, 1);
  assert.equal(tune.report.summary.referee.clean.blocked.n, 1);
  assert.match(tune.log, /failed: 1 reviews crashed/);
  const held = await run({ runs: '1', part: 'held' }, { makeClient: model().makeClient }, cases);
  assert.deepEqual(held.report.results.map((r) => [r.case, r.outcome]), [[1, 'block']]);
});

test('a change no model looks at is not reviewed, which is no crash', async () => {
  const cases = [{ ...source.cases[1], base: source.cases[1].head }];
  const { code, report } = await run({ runs: '1' }, { makeClient: model().makeClient }, cases);
  assert.deepEqual([code, report.failed, report.results.map((r) => r.outcome)], [0, 0, ['not-reviewed']]);
});

test('a referee that crashes is a failed review, not a missing verdict', async () => {
  const { out, argv } = args({ runs: '1' }, [source.cases[0]]);
  // its record cannot be written
  const m = model({ during: (finder) => { if (finder) mkdirSync(join(out, 'run1', 'case1', 'referee.json'), { recursive: true }); } });
  assert.equal(await main(argv, { ANTHROPIC_API_KEY: KEY }, { say: () => {}, makeClient: m.makeClient }), 1);
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'report.json'), 'utf8')).results.map((r) => r.outcome), ['failed']);
});

test('a hold for a security finding stops a change: a catch on a faulty case, a false stop on a clean one', async () => {
  const { code, report } = await run({ runs: '1' }, { makeClient: model({ security: true, noisy: true }).makeClient });
  assert.equal(code, 0);
  assert.deepEqual(report.results.map((r) => r.outcome), ['hold', 'hold']);
  for (const mode of ['referee', 'finderOnly']) for (const label of ['faulty', 'clean']) assert.equal(report.summary[mode][label].blocked.rate, 1, `${mode} ${label}`);
  assert.deepEqual(report.naming, { needsPerson: 1, missed: 0 });
});

test('the interval is Wilson at 95 percent', () => {
  assert.deepEqual(wilson(0, 10).map((x) => x.toFixed(3)), ['0.000', '0.278']);
  assert.deepEqual(wilson(5, 10).map((x) => x.toFixed(3)), ['0.237', '0.763']);
});
