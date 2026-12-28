// Replays the reviewer over test cases and reports counts, intervals, time and cost:
// `node review/replay.mjs --cases <file> --source <checkout> --out <empty dir> --limit <usd> [--runs 3] [--rules origin/develop] [--part tune|held|all]`.
// Each review is the live job's own steps over `base..head`, with an empty finding store and nothing written anywhere
// but `--out`, which holds the private records and `report.json`. Scope and size rules are those of `--rules`. Only
// counts are printed. No request is sent whose worst case could pass the limit. A change is stopped by a block or by a
// hold for a security finding. A review with no verdict is no reading and enters no rate; one that crashed is `failed`
// and fails the run.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createClient } from './anthropic.mjs';
import { openChange } from './change.mjs';
import { main as post, openStore } from './post.mjs';
import { build, cost } from './records.mjs';
import { main as review, SOURCE } from './run.mjs';
import { judge, verdict, VERDICTS } from './verdict.mjs';

const LABELS = ['faulty', 'clean'];
const PARTS = { tune: (c) => c.heldOut !== true, held: (c) => c.heldOut === true, all: () => true };
const PR = 1;

/** Whether a review stops the change: a security finding holds it, so that hold counts as a block does. */
export const stops = (outcome, why) => outcome === 'block' || (outcome === 'hold' && why === 'security');

/** The 95% Wilson interval of `k` in `n`. */
export function wilson(k, n, z = 1.96) {
  const p = k / n;
  const scale = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / scale;
  const half = (z / scale) * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}

/**
 * `client` behind the spend limit. A request is held at its worst case while it runs: every byte sent as a written
 * cache token, and all the output it may ask for. One that returns no usage stays charged so.
 */
function metered(client, budget) {
  const stream = (request, options) => {
    const worst = cost({ cache_creation_input_tokens: Buffer.byteLength(JSON.stringify(request)) + 2000, output_tokens: request.max_tokens });
    if (budget.stopped || budget.spent + worst > budget.limit) {
      budget.stopped = true;
      throw new Error('replay: the spend limit');
    }
    budget.spent += worst;
    const sent = client.messages.stream(request, options);
    return {
      finalMessage: async () => {
        const msg = await sent.finalMessage();
        if (msg?.usage) budget.spent += cost(msg.usage) - worst;
        return msg;
      },
    };
  };
  return { messages: { stream } };
}

/** The finder's findings judged as if each one stood, with no referee: the same runs, scored without it. */
function alone(finder, gitDir, dir) {
  const { read } = openChange({ gitDir, scratch: mkdtempSync(join(dir, 'alone-')), baseTip: finder.base, head: finder.head });
  const judged = judge({ open: [], findings: finder.findings, answers: [], head: finder.head, base: finder.base, read, intentText: finder.intentText });
  const open = judged.open.map((f) => (f.valid ? { ...f, mark: 'confirmed' } : f));
  const seats = [...finder.seats, { seat: 'referee', ok: true }];
  return verdict({ open, unreadable: judged.unreadable, malformed: judged.malformed, wanted: [], models: true, seats, changed: finder.changed, passes: finder.passes, items: [], asked: [] });
}

/** One review of one case in `dir`, by the live job's steps. */
async function once(c, dir, { gitDir, rulesTip, login, key, client, lessons }) {
  mkdirSync(dir, { recursive: true });
  const file = (name, value) => {
    writeFileSync(join(dir, name), JSON.stringify(value));
    return join(dir, name);
  };
  // history holds no branch name or author: the intent is what the change itself moves, the author a listed one
  const pr = { number: PR, state: 'open', draft: false, user: { login }, base: { sha: c.base, ref: 'develop' }, head: { sha: c.head, ref: '', repo: { full_name: SOURCE } } };
  const env = { RUNNER_TEMP: dir, REVIEW_OUT: dir, REVIEW_GIT_DIR: gitDir, REVIEW_PR: String(PR), REVIEW_PR_FILE: file('pr.json', pr), REVIEW_RUNS_FILE: file('runs.json', { workflow_runs: [] }), ANTHROPIC_API_KEY: key };
  const said = [];
  const io = { say: (l) => said.push(l), makeClient: async () => client, rulesTip, lessons };
  // no pull request is there to read or write: the store is always empty
  const store = { say: () => {}, api: (method) => (method === 'GET' ? [] : { number: PR }) };

  openStore(env, store);
  await review('finder', env, io);
  await review('referee', env, io);
  const record = () => build(dir, { pr: PR });
  const { finder } = record();
  // a change no model looks at is not a pass of the reviewer
  if (finder?.skipped || said[0] === 'review: refused (no-change)') return { outcome: 'not-reviewed', why: finder?.skipped ?? said[0] };
  // git, the map or the lessons: the reviewer was not asked
  if (!finder) return { outcome: 'failed', why: said[0] };
  // a model that fails leaves a record that says so; a referee that crashes leaves none
  if (finder.findings && !record().referee) return { outcome: 'failed', why: said.at(-1) };
  post(env, store);
  const done = record();
  if (!done.verdict) return { outcome: 'failed', why: said.at(-1) };
  // the lessons a confirmed finding names
  const named = (done.open ?? []).filter((f) => f.lesson && f.mark === 'confirmed').map((f) => f.lesson);
  const solo = alone(finder, gitDir, dir);
  return { ...(named.length ? { lessons: named } : {}), outcome: done.verdict, why: done.why, finderOnly: solo.verdict, finderOnlyWhy: solo.why, ms: done.ms };
}

const sum = (list) => list.reduce((a, b) => a + b, 0);

/** One label's counts in one mode (`field` of a result, `why` its reason). The interval counts cases, so repeats do not narrow it. */
function tally(results, field, why, runs) {
  const perRun = Array.from({ length: runs }, (_, i) => Object.fromEntries(VERDICTS.map((v) => [v, results.filter((r) => r.run === i + 1 && r[field] === v).length])));
  const cases = [...new Set(results.map((r) => r.case))].map((n) => results.filter((r) => r.case === n).map((r) => r[field]));
  const read = [...new Set(results.map((r) => r.case))]
    .map((n) => results.filter((r) => r.case === n && r[field] !== 'no-verdict').map((r) => stops(r[field], r[why])))
    .filter((v) => v.length);
  const n = read.length;
  const k = sum(read.map((v) => v.filter(Boolean).length / v.length));
  return { perRun, unstable: cases.filter((v) => new Set(v).size > 1).length, blocked: { n, rate: n ? k / n : null, interval: n ? wilson(k, n) : null } };
}

export async function replay({ cases, gitDir, rulesTip, out, limit, runs, part, key, makeClient, lessons }) {
  const { owner_login: login } = JSON.parse(execFileSync('git', ['--git-dir', gitDir, 'cat-file', 'blob', `${rulesTip}:.github/process.json`], { encoding: 'utf8' }));
  const chosen = cases.map((c, i) => ({ ...c, case: i + 1 })).filter(PARTS[part]);
  const budget = { limit, spent: 0, stopped: false };
  const client = metered(await makeClient(), budget);
  const results = [];
  const perRun = [];
  // run by run, so that a stop leaves whole passes over the set
  for (let run = 1; run <= runs && !budget.stopped; run += 1) {
    const before = budget.spent;
    for (const c of chosen) {
      const spent = budget.spent;
      const got = await once(c, join(out, `run${run}`, `case${c.case}`), { gitDir, rulesTip, login, key, client, lessons });
      if (budget.stopped) break; // the review was cut short, so it says nothing of the reviewer
      results.push({ case: c.case, label: c.label, run, usd: budget.spent - spent, ...got });
    }
    perRun.push(budget.spent - before);
  }

  const reviewed = results.filter((r) => !['not-reviewed', 'failed'].includes(r.outcome));
  const summary = Object.fromEntries([['referee', 'outcome', 'why'], ['finderOnly', 'finderOnly', 'finderOnlyWhy']].map(([mode, field, why]) => [mode, Object.fromEntries(LABELS.map((l) => [l, tally(reviewed.filter((r) => r.label === l), field, why, runs)]))]));
  const faulty = reviewed.filter((r) => r.label === 'faulty');
  const times = reviewed.map((r) => r.ms);
  return {
    v: 1, part, runs, limit, spent: budget.spent, stopped: budget.stopped,
    failed: results.filter((r) => r.outcome === 'failed').length,
    cases: { ...Object.fromEntries(LABELS.map((l) => [l, chosen.filter((c) => c.label === l).length])), unconfirmed: chosen.filter((c) => c.confirmed !== true).length },
    summary,
    // whether a stop names the case's fault is a person's reading of the record; a verdict that stops nothing is a miss
    naming: { needsPerson: faulty.filter((r) => stops(r.outcome, r.why)).length, missed: faulty.filter((r) => r.outcome !== 'no-verdict' && !stops(r.outcome, r.why)).length },
    cost: { perRun },
    time: { perRun: perRun.map((_, i) => sum(reviewed.filter((r) => r.run === i + 1).map((r) => r.ms))), min: times.length ? Math.min(...times) : null, max: times.length ? Math.max(...times) : null, mean: times.length ? sum(times) / times.length : null },
    results,
  };
}

const percent = (x) => `${Math.round(x * 100)}%`;
const usd = (x) => `$${x.toFixed(2)}`;
const secs = (ms) => `${(ms / 1000).toFixed(0)}s`;

export function render(r) {
  const lines = [`replay: part ${r.part}, ${r.cases.faulty} faulty and ${r.cases.clean} clean cases (${r.cases.unconfirmed} unconfirmed), ${r.runs} runs`];
  for (const [mode, title] of [['referee', 'with referee'], ['finderOnly', 'finder alone']]) {
    lines.push(title);
    for (const label of LABELS) {
      const { perRun, unstable, blocked } = r.summary[mode][label];
      const rate = blocked.n ? `stopped ${percent(blocked.rate)} (95% interval ${blocked.interval.map(percent).join(' to ')}, ${blocked.n} cases)` : 'no case with a verdict';
      lines.push(`  ${label}: ${rate}; per run ${VERDICTS.map((v) => `${v} ${perRun.map((p) => p[v]).join('/')}`).join(', ')}; ${unstable} cases differ between runs`);
    }
  }
  lines.push(`faulty caught: needs a person for ${r.naming.needsPerson} stopped reviews (was the fault named?); ${r.naming.missed} not stopped`);
  const not = r.results.filter((x) => x.outcome === 'not-reviewed');
  if (not.length) lines.push(`not reviewed: ${new Set(not.map((x) => x.case)).size} cases, in no rate`);
  const none = r.results.filter((x) => x.outcome === 'no-verdict').length;
  if (none) lines.push(`no verdict: ${none} reviews, in no rate`);
  if (r.failed) lines.push(`failed: ${r.failed} reviews crashed, in no rate`);
  if (r.time.mean !== null) lines.push(`time per review: mean ${secs(r.time.mean)}, ${secs(r.time.min)} to ${secs(r.time.max)}; per run ${r.time.perRun.map(secs).join('/')}`);
  lines.push(`cost: ${usd(r.spent)} of ${usd(r.limit)}; per run ${r.cost.perRun.map(usd).join('/')}`);
  if (r.stopped) lines.push('stopped at the spend limit: the report is of the reviews finished before it');
  return lines.join('\n');
}

const USAGE = 'usage: --cases <file> --source <checkout> --out <empty dir> --limit <usd> [--runs <n>] [--rules <ref>] [--part tune|held|all]';

function options(argv) {
  const o = { runs: '3', rules: 'origin/develop', part: 'tune' };
  for (let i = 0; i < argv.length; i += 2) {
    const name = /^--(cases|source|out|limit|runs|rules|part)$/.exec(argv[i])?.[1];
    if (!name || argv[i + 1] === undefined) throw new Error(USAGE);
    o[name] = argv[i + 1];
  }
  const limit = Number(o.limit);
  if (!Number.isFinite(limit) || limit <= 0) throw new Error('--limit is required: the most to spend, in US dollars');
  if (!o.cases || !o.source || !o.out || !/^[1-9]\d*$/.test(o.runs) || !PARTS[o.part]) throw new Error(USAGE);
  return { ...o, limit, runs: Number(o.runs) };
}

/** Returns the exit code: 0 when every review asked for was made and none crashed. */
export async function main(argv, env = process.env, { say = console.log, makeClient = () => createClient({ maxRetries: 0 }) } = {}) {
  try {
    // no retries by default: a retried request could be paid for twice, unseen by the limit
    const o = options(argv);
    const key = env.ANTHROPIC_API_KEY;
    if (!key || key.length < 16) throw new Error('no model key');
    const { cases } = JSON.parse(readFileSync(o.cases, 'utf8'));
    if (!Array.isArray(cases) || !cases.every((c) => LABELS.includes(c?.label))) throw new Error('the cases file holds no list of labelled cases');
    const git = (...args) => execFileSync('git', ['-C', o.source, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const gitDir = git('rev-parse', '--absolute-git-dir');
    const rulesTip = git('rev-parse', '--verify', `${o.rules}^{commit}`);
    mkdirSync(o.out, { recursive: true });
    // a record left by an earlier replay would be read as this one's
    if (readdirSync(o.out).length) throw new Error('--out is not empty');
    const report = await replay({ ...o, cases, gitDir, rulesTip, key, makeClient });
    writeFileSync(join(o.out, 'report.json'), JSON.stringify(report, null, 2));
    say(render(report));
    return report.stopped || report.failed ? 1 : 0;
  } catch (e) {
    // only the replay's own words: another error may quote the change
    say(`replay: ${/^(usage:|--|no model key|the cases file)/.test(e.message) ? e.message : 'failed'}`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main(process.argv.slice(2));
