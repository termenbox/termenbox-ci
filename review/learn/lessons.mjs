// Lessons: one question to ask when some paths change. They are data of the source's trusted base,
// `{ "lessons": [{ id, paths, question, sources, added, shown?, confirmed?, refuted?, check? }] }`, merged by the
// owner; the head's copy is never read and no answer of a model adds one. `sources` are the head shas of the cases a
// lesson came from. `node review/learn/lessons.mjs --lessons <file> --out <file>` recounts them from the run records and
// proposes what to retire; it only reads the review repo and prints counts.

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { ghApi } from '../post.mjs';
import { matches } from './context.mjs';
import { readRecords } from './outcomes.mjs';

export const LESSONS = '.github/review-lessons.json';
const SHOWN = 5;
const UNMATCHED = 90 * 86_400_000;
// from this many judged findings up, a lesson mostly refuted is proposed for removal
const JUDGED = 10;

const strings = (x) => Array.isArray(x) && x.length > 0 && x.every((s) => typeof s === 'string' && s !== '');
const COUNTS = ['shown', 'confirmed', 'refuted'];
const counted = (l) => COUNTS.every((k) => l[k] === undefined || (Number.isInteger(l[k]) && l[k] >= 0));
const usable = (l) => typeof l?.id === 'string' && /^[a-z0-9-]+$/.test(l.id) && counted(l) && strings(l.paths) && strings(l.sources) && typeof l.question === 'string' && /^[^\r\n]{1,300}$/.test(l.question) && !Number.isNaN(Date.parse(l.added));

/** The lessons of the file `text`; none without a file. A file that cannot be used throws. */
export function parse(text) {
  if (text === null || text === undefined) return [];
  const { lessons } = JSON.parse(text);
  if (!Array.isArray(lessons) || !lessons.every(usable) || new Set(lessons.map((l) => l.id)).size < lessons.length) throw new Error('lessons: the file cannot be used');
  return lessons;
}

/** `lesson` without its counts: a proposed one has none but what the run records give it. */
export const uncounted = (lesson) => Object.fromEntries(Object.entries(lesson).filter(([k]) => !COUNTS.includes(k)));

/** The lessons one review is shown: those whose paths change, the most often confirmed first. */
export const choose = (lessons, changed) => lessons.filter((l) => matches(l.paths, changed)).sort((a, b) => (b.confirmed ?? 0) - (a.confirmed ?? 0)).slice(0, SHOWN);

/** `lessons` with `shown`, `confirmed` and `refuted` counted anew from the run records. */
export function tally(lessons, records) {
  return lessons.map((l) => {
    const count = { shown: 0, confirmed: 0, refuted: 0 };
    for (const r of records) {
      if (r.finder?.lessons?.includes(l.id)) count.shown += 1;
      const ids = new Set((r.finder?.findings ?? []).filter((f) => f.lesson === l.id).map((f) => f.id));
      count.confirmed += (r.open ?? []).filter((f) => ids.has(f.id) && f.mark === 'confirmed').length;
      count.refuted += (r.closed ?? []).filter((f) => ids.has(f.id) && f.how === 'refuted').length;
    }
    return { ...l, ...count };
  });
}

/** `[{ id, why }]`: the lessons a person should consider removing. */
export function retire(lessons, records, now) {
  const recent = records.filter((r) => now - Date.parse(r.at) <= UNMATCHED).flatMap((r) => r.finder?.changed ?? []);
  const why = (l) => {
    if (l.check) return 'check';
    const judged = (l.confirmed ?? 0) + (l.refuted ?? 0);
    if (judged >= JUDGED && l.refuted * 2 > judged) return 'refuted';
    return now - Date.parse(l.added) > UNMATCHED && !matches(l.paths, recent) ? 'unmatched' : null;
  };
  return lessons.map((l) => ({ id: l.id, why: why(l) })).filter((p) => p.why);
}

export function main(argv, { api = ghApi, say = console.log, now = Date.now() } = {}) {
  try {
    const options = {};
    for (let i = 0; i < argv.length; i += 2) {
      const key = /^--(lessons|out)$/.exec(argv[i])?.[1];
      if (!key || argv[i + 1] === undefined) throw new Error('usage');
      options[key] = argv[i + 1];
    }
    if (!options.lessons || !options.out) throw new Error('usage');
    const { records, unreadable } = readRecords(api);
    // a record left out could make a lesson look unused
    if (unreadable) throw new Error('not all records can be read');
    const lessons = tally(parse(readFileSync(options.lessons, 'utf8')), records);
    const proposed = retire(lessons, records, now);
    writeFileSync(options.out, `${JSON.stringify({ lessons, retire: proposed }, null, 2)}\n`);
    say(`lessons ${lessons.length}, retirement proposed ${proposed.length}`);
    return 0;
  } catch {
    say('lessons: failed');
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv.slice(2));
