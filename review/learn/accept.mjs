// Replays a batch of proposed lessons and writes the lessons that may be offered for the owner's merge:
// `node review/learn/accept.mjs --batch <file> --cases <file> --source <checkout> --out <empty dir> --limit <usd>
// [--lessons <current file>] [--rules origin/develop]`. Only confirmed cases count. A lesson must come from faulty cases
// that are not held out and block each of them, by a confirmed finding that names it, in 2 of 3 runs; the batch must add
// no block on a clean case, else it is bisected; and the held-out faulty cases must be blocked no less than before.
// Only counts are printed. It applies nothing.

import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createClient } from '../anthropic.mjs';
import { replay } from '../replay.mjs';
import { parse } from './lessons.mjs';

const RUNS = 3;
const CAUGHT = 2;

/**
 * `{ accepted, rejected }`: lessons, and why each other one of `batch` is not offered. `play(lessons)` replays all of
 * `cases` with those lessons and gives the results.
 */
export async function judgeBatch({ batch, current, cases, play }) {
  const rejected = {};
  const reject = (lessons, why) => {
    for (const l of lessons) rejected[l.id] = why;
  };
  const taken = new Set(current.map((l) => l.id));
  const from = (head) => cases.findIndex((c) => c.head === head && c.label === 'faulty' && c.heldOut !== true);
  const fresh = batch.filter((l) => !taken.has(l.id) && l.sources.every((head) => from(head) >= 0));
  reject(batch.filter((l) => !fresh.includes(l)), 'source');
  if (!fresh.length) return { accepted: [], rejected };

  // one set of lessons is replayed once
  const seen = new Map();
  const tried = async (lessons) => {
    const key = lessons.map((l) => l.id).join();
    if (!seen.has(key)) seen.set(key, await play(lessons));
    return seen.get(key);
  };
  const before = await tried(current);
  const blocks = (results, pick) => cases.map((c, i) => (pick(c) ? results.filter((r) => r.case === i + 1 && r.outcome === 'block').length : 0));
  const added = (results) => blocks(results, (c) => c.label === 'clean').some((n, i) => n > blocks(before, (c) => c.label === 'clean')[i]);
  const catches = (results, l) => l.sources.every((head) => results.filter((r) => r.case === from(head) + 1 && r.outcome === 'block' && r.lessons?.includes(l.id)).length >= CAUGHT);

  async function bisect(some, kept) {
    const results = await tried([...current, ...kept, ...some]);
    if (added(results)) {
      if (some.length === 1) {
        reject(some, 'adds-block');
        return [];
      }
      const half = Math.ceil(some.length / 2);
      const first = await bisect(some.slice(0, half), kept);
      return [...first, ...await bisect(some.slice(half), [...kept, ...first])];
    }
    const good = some.filter((l) => catches(results, l));
    reject(some.filter((l) => !good.includes(l)), 'misses-source');
    return good;
  }

  const accepted = await bisect(fresh, []);
  if (!accepted.length) return { accepted, rejected };
  // what is offered is judged as it is, without the ones rejected beside it
  const after = await tried([...current, ...accepted]);
  const held = (results) => blocks(results, (c) => c.label === 'faulty' && c.heldOut === true).reduce((a, b) => a + b, 0);
  const why = held(after) < held(before) ? 'held-out-fell' : added(after) ? 'adds-block' : accepted.every((l) => catches(after, l)) ? null : 'misses-source';
  if (!why) return { accepted, rejected };
  reject(accepted, why);
  return { accepted: [], rejected };
}

/** Returns the exit code. */
export async function main(argv, env = process.env, { say = console.log, makeClient = () => createClient({ maxRetries: 0 }) } = {}) {
  let stopped = false;
  try {
    const o = { rules: 'origin/develop' };
    for (let i = 0; i < argv.length; i += 2) {
      const name = /^--(batch|lessons|cases|source|out|limit|rules)$/.exec(argv[i])?.[1];
      if (!name || argv[i + 1] === undefined) throw new Error('usage');
      o[name] = argv[i + 1];
    }
    const limit = Number(o.limit);
    const key = env.ANTHROPIC_API_KEY;
    if (!o.batch || !o.cases || !o.source || !o.out || !(limit > 0) || !key || key.length < 16) throw new Error('usage');
    const batch = parse(readFileSync(o.batch, 'utf8'));
    const current = o.lessons ? parse(readFileSync(o.lessons, 'utf8')) : [];
    const cases = JSON.parse(readFileSync(o.cases, 'utf8')).cases.filter((c) => c.confirmed === true);
    const git = (...args) => execFileSync('git', ['-C', o.source, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const gitDir = git('rev-parse', '--absolute-git-dir');
    const rulesTip = git('rev-parse', '--verify', `${o.rules}^{commit}`);
    mkdirSync(o.out, { recursive: true });
    if (readdirSync(o.out).length) throw new Error('--out is not empty');
    let spent = 0;
    let replays = 0;
    const play = async (lessons) => {
      const out = join(o.out, `replay${(replays += 1)}`);
      const report = await replay({ cases, gitDir, rulesTip, out, limit: limit - spent, runs: RUNS, part: 'all', key, makeClient, lessons });
      spent += report.spent;
      if (report.stopped) {
        stopped = true;
        throw new Error('the spend limit');
      }
      return report.results;
    };
    const { accepted, rejected } = await judgeBatch({ batch, current, cases, play });
    writeFileSync(join(o.out, 'acceptance.json'), JSON.stringify({ accepted: accepted.map((l) => l.id), rejected, replays, usd: spent }, null, 2));
    writeFileSync(join(o.out, 'lessons.json'), `${JSON.stringify({ lessons: [...current, ...accepted] }, null, 2)}\n`);
    say(`accepted ${accepted.length}, rejected ${Object.keys(rejected).length}`);
    return 0;
  } catch {
    say(`accept: ${stopped ? 'stopped at the spend limit' : 'failed'}`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main(process.argv.slice(2));
