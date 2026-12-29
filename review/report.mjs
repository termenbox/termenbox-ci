// The weekly lines about the reviewer:
// `node review/report.mjs --out <file> [--week <monday>] [--reads <file>] [--replay <report.json>] [--source <checkout> [--ref origin/develop]]`.
// `node review/report.mjs --save-reads <file>` only keeps the answers of the review repo; `--reads` computes from them.
// So the job that holds the key to that repo never runs the source checkout's scripts.
// The default week is the last full one. The replay report is that of `replay.mjs`; the live figures come from the
// private records of the week's runs, and the review repo is only read. The file holds `{ week, lines }`, counts only,
// for the digest; the log gets one word.

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { outcomes, readAll, readRecords } from './learn/outcomes.mjs';
import { ghApi } from './post.mjs';

const DAY = 86_400_000;
// a rate over fewer cases than this says more than they can
const MIN_RATE = 20;

export function share(k, n) {
  const count = `${Math.round(k * 10) / 10} of ${n}`;
  return n < MIN_RATE ? count : `${Math.round((k / n) * 100)}% (${count})`;
}

function lastWeek(now = new Date()) {
  const monday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - ((now.getUTCDay() + 6) % 7));
  return new Date(monday - 7 * DAY).toISOString().slice(0, 10);
}

function replayLine(replay) {
  const { faulty, clean } = replay?.summary?.referee ?? {};
  if (!faulty || !clean) return 'latest replay: not read';
  const stopped = ({ blocked }) => (blocked.n ? share(blocked.rate * blocked.n, blocked.n) : '0 of 0');
  return `latest replay (part ${replay.part}): faulty cases stopped ${stopped(faulty)}; clean cases stopped ${stopped(clean)}`;
}

/** `{ week, lines }` of the seven days from `week`. */
export function report({ api = ghApi, week = lastWeek(), replay, source, ref = 'origin/develop', found = outcomes }) {
  const start = Date.parse(`${week}T00:00:00Z`);
  if (Number.isNaN(start)) throw new Error('week');
  const { records, unreadable } = readRecords(api);
  const runs = records.filter((r) => Date.parse(r.at) >= start && Date.parse(r.at) < start + 7 * DAY);
  const count = (list, pick) => list.filter(pick).length;
  const blocks = runs.filter((r) => r.verdict === 'block');
  // a head no model looked at has no time or cost to speak of
  const modelled = runs.filter((r) => !r.finder?.skipped);
  const times = modelled.map((r) => r.ms ?? 0).sort((a, b) => a - b);
  const secs = (ms) => `${Math.round(ms / 1000)}s`;
  const passed = count(records, (r) => r.verdict === 'pass' && !r.finder?.skipped);
  const escaped = source ? share(found({ api, source, ref }).cases.filter((c) => c.label === 'faulty').length, passed) : 'not read';
  const lines = [
    replayLine(replay),
    `live runs: ${runs.length}`,
    // nothing samples blocks for a judgment: the owner's wrong mark is all there is
    `blocks not marked wrong: ${share(count(blocks, (r) => !r.wrong), blocks.length)}`,
    `held: ${share(count(runs, (r) => r.verdict === 'hold'), runs.length)}`,
    `no verdict: ${share(count(runs, (r) => !['pass', 'block', 'hold'].includes(r.verdict)), runs.length)}`,
    times.length ? `time per run: median ${secs(times[Math.floor((times.length - 1) / 2)])}, longest ${secs(times.at(-1))} (${times.length} runs)` : 'time per run: no runs',
    `cost: $${modelled.reduce((sum, r) => sum + (r.usd ?? 0), 0).toFixed(2)} (${modelled.length} runs)`,
    `passed, then re-fixed or reverted (unconfirmed, all runs so far): ${escaped}`,
  ];
  if (unreadable) lines.push(`records that cannot be read: ${unreadable}`);
  return { week: `${week}..${new Date(start + 6 * DAY).toISOString().slice(0, 10)}`, lines };
}

/** `{ <path>: <answer> }` of every read the report makes. */
function saveReads(api) {
  const seen = {};
  readAll((method, path) => {
    if (method !== 'GET') throw new Error('write');
    return (seen[path] = api(method, path));
  });
  return seen;
}

/** An api that answers from saved reads and knows nothing else. */
const fromReads = (seen) => (method, path) => {
  if (method !== 'GET' || !Object.hasOwn(seen, path)) throw new Error('not saved');
  return seen[path];
};

export function main(argv, { api = ghApi, say = console.log, found } = {}) {
  try {
    const o = {};
    for (let i = 0; i < argv.length; i += 2) {
      const key = /^--(out|week|replay|source|ref|reads|save-reads)$/.exec(argv[i])?.[1];
      if (!key || argv[i + 1] === undefined) throw new Error('usage');
      o[key] = argv[i + 1];
    }
    if (o['save-reads']) {
      if (Object.keys(o).length !== 1) throw new Error('usage');
      writeFileSync(o['save-reads'], JSON.stringify(saveReads(api)));
      say('report: done');
      return 0;
    }
    if (!o.out) throw new Error('usage');
    const read = o.reads ? fromReads(JSON.parse(readFileSync(o.reads, 'utf8'))) : api;
    let replay;
    try {
      replay = JSON.parse(readFileSync(o.replay, 'utf8'));
    } catch { /* said in its line */ }
    writeFileSync(o.out, `${JSON.stringify(report({ ...o, api: read, replay, found }))}\n`);
    say('report: done');
    return 0;
  } catch {
    say('report: failed');
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv.slice(2));
