// The private record of one review run: what each stage was sent, looked at and returned, what it cost and how long it
// took. `node review/records.mjs` runs in the posting job after the verdict and writes it to the private review repo
// only, one closed issue per run; the owner marks a wrong review by putting the label `review-wrong` on it. `place` says
// at which stage a missed fault was lost. What is printed is one line from a closed set of words.

import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

import { MODEL } from './anthropic.mjs';
import { ghApi } from './post.mjs';
import { redact } from './verdict.mjs';

const REPO = 'repos/termenbox/termenbox-security';
const RECORD = 'review-record';
// on a record of several parts until all of them are there
const PARTIAL = 'review-record-partial';
export const WRONG = 'review-wrong';
const MAX_BODY = 60_000;
// a finding this close to a fault's line is taken to be about it
const NEAR = 10;

// US dollars per million tokens of the model, from the provider's price page as read on 2026-12-28
const PRICE = { input_tokens: 2, cache_creation_input_tokens: 2.5, cache_read_input_tokens: 0.1, output_tokens: 10 };

export const cost = (usage) => Object.entries(PRICE).reduce((sum, [k, price]) => sum + (usage?.[k] ?? 0) * price, 0) / 1e6;

/** The lines a tool result showed, as `{ side, path, from, to }`. */
function shown(name, input, content) {
  if (name === 'search') {
    return content.split('\n').map((l) => /^(.+?):(\d+): /.exec(l)).filter(Boolean)
      .map(([, path, n]) => ({ side: input.side, path, from: Number(n), to: Number(n) }));
  }
  const from = input.from ?? 1;
  const text = content.replace(/\n?\[cut: not all of it is shown\]$/, '');
  return [{ side: input.side, path: posix.normalize(input.path), from, to: from + text.split('\n').length - 1 }];
}

/** `run` of a seat's reader, with every call and what it showed added to `calls`. */
export const track = (run, calls) => (name, input) => {
  const r = run(name, input);
  calls.push({ name, input, error: r.is_error ? r.content : undefined, shown: r.is_error ? [] : shown(name, input, r.content) });
  return r;
};

/** The line ranges of both sides that a patch holds. */
export function hunks(patch) {
  const found = { base: [], head: [] };
  for (const [, a, b = '1', c, d = '1'] of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    if (Number(b)) found.base.push([Number(a), Number(a) + Number(b) - 1]);
    if (Number(d)) found.head.push([Number(c), Number(c) + Number(d) - 1]);
  }
  return found;
}

/**
 * Where the fault at `file` (and `line`, of the base side when `base`) was lost: `not-received` by any finder pass,
 * `not-raised` though received, raised and `refuted`, raised and `passed` by the verdict rules; `caught` when it stayed
 * open, so it was not missed; `unjudged` when it was raised and no verdict was written. Only a finder pass that answered
 * counts as having received anything.
 */
export function place({ finder, open, closed }, { file: path, line, base = false }) {
  const file = posix.normalize(path);
  const raised = (finder?.findings ?? []).filter((f) => typeof f.file === 'string' && posix.normalize(f.file) === file && (line === undefined || Math.abs(f.line - line) <= NEAR));
  if (raised.length) {
    if (!open || !closed) return 'unjudged';
    const ids = new Set(raised.map((f) => f.id));
    if (open.some((f) => ids.has(f.id))) return 'caught';
    return closed.some((f) => ids.has(f.id) && ['refuted', 'fixed'].includes(f.how)) ? 'refuted' : 'passed';
  }
  const side = base ? 'base' : 'head';
  const has = (from, to) => line === undefined || (line >= from && line <= to);
  const passes = (finder?.seats ?? []).filter((s) => s.ok);
  const inDiff = passes.length > 0 && (finder.diffed ?? []).some((d) => (base ? d.from ?? d.path : d.path) === file && (line === undefined || d[side].some(([a, b]) => has(a, b))));
  const read = passes.some((s) => (s.calls ?? []).some((c) => c.shown.some((r) => r.side === side && r.path === file && has(r.from, r.to))));
  return inDiff || read ? 'not-raised' : 'not-received';
}

const scrub = (x) => {
  if (typeof x === 'string') return redact(x);
  if (Array.isArray(x)) return x.map(scrub);
  if (x === null || typeof x !== 'object') return x;
  return Object.fromEntries(Object.entries(x).map(([k, v]) => [scrub(k), scrub(v)]));
};

/**
 * The record of one run from what the jobs left in `dir`. `incomplete` names what failed or cannot be read; the cost and
 * time are then only what is known.
 */
export function build(dir, { pr, harness }) {
  const read = (name) => {
    try {
      return JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8'));
    } catch {
      return undefined;
    }
  };
  const finder = read('finder');
  const referee = read('referee');
  const judged = read('judged');
  const { verdict, why, open, nits, closed } = judged ?? {};
  // the referee's record repeats a failed finder pass without its figures
  const seats = [...(finder?.seats ?? []), ...(referee?.seats ?? []).filter((s) => s.seat === 'referee')];
  const usd = seats.reduce((sum, s) => sum + cost(s.usage), 0);
  // finder passes run side by side
  const took = (name) => Math.max(0, ...seats.filter((s) => s.seat === name).map((s) => s.ms ?? 0));
  // a head that no model reviews has no seat to miss
  const failed = (name, stage) => !finder?.skipped && (!stage?.seats?.some((s) => s.seat === name) || stage.seats.some((s) => s.seat === name && !s.ok));
  const incomplete = [failed('finder', finder) && 'finder', failed('referee', referee) && 'referee', !judged && 'verdict'].filter(Boolean);
  return scrub({ v: 1, pr, head: finder?.head ?? referee?.head, base: finder?.base, harness, model: MODEL, incomplete, usd, ms: took('finder') + took('referee'), verdict, why, open, nits, closed, finder, referee });
}

/** A record from the texts of its issue: the body, then its comments. */
export const assemble = (texts) => JSON.parse(texts.map((t) => t.replaceAll('\r', '').slice('```json\n'.length, -'\n```'.length)).join(''));

export function save(api, record) {
  const text = JSON.stringify(record);
  const parts = [];
  for (let at = 0, end; at < text.length; at = end) {
    end = at + MAX_BODY;
    // the two halves of one character stay together
    if (/[\ud800-\udbff]/.test(text[end - 1] ?? '')) end -= 1;
    parts.push(`\`\`\`json\n${text.slice(at, end)}\n\`\`\``);
  }
  try {
    api('POST', `${REPO}/labels`, { name: WRONG, color: 'd73a4a', description: 'This review was wrong' });
  } catch { /* it is there already; a missing label must not lose the record */ }
  const { number } = api('POST', `${REPO}/issues`, { title: `Review record: source pull request ${record.pr}, head ${String(record.head ?? 'unknown').slice(0, 12)}`, body: parts[0], labels: parts.length > 1 ? [RECORD, PARTIAL] : [RECORD] });
  for (const part of parts.slice(1)) api('POST', `${REPO}/issues/${number}/comments`, { body: part });
  if (parts.length > 1) api('DELETE', `${REPO}/issues/${number}/labels/${PARTIAL}`);
  api('PATCH', `${REPO}/issues/${number}`, { state: 'closed' });
}

/** The step from its environment; returns the exit code. */
export function main(env = process.env, { api = ghApi, say = console.log } = {}) {
  try {
    const pr = Number(env.REVIEW_PR);
    if (!Number.isInteger(pr) || pr <= 0) throw new Error('records: bad number');
    save(api, build(env.REVIEW_OUT, { pr, harness: env.GITHUB_SHA }));
    say('records: done');
    return 0;
  } catch {
    say('records: failed');
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main();
