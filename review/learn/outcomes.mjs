// Joins the records of review runs with what happened later into candidate test cases for the reviewer:
// `node review/learn/outcomes.mjs --source <checkout> --out <file> [--ref origin/develop]`.
// A candidate has the shape of the cases of `review/cases.mjs` and is unconfirmed until a person says so: nothing here
// changes the reviewer. The private review repo is only read. No finding text goes into a case; only counts are printed.

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { propose } from '../cases.mjs';
import { ghApi } from '../post.mjs';
import { assemble, WRONG } from '../records.mjs';

const ISSUES = 'repos/termenbox/termenbox-security/issues';
// as records.mjs and post.mjs label what they write; the tests read back what those two write
const RECORD = 'review-record';
const PARTIAL = 'review-record-partial';
const FINDINGS = 'review-findings';

function pages(api, path) {
  const all = [];
  for (let page = 1; ; page += 1) {
    const some = api('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    all.push(...some);
    if (some.length < 100) return all;
  }
}

const labelled = (api, label) => pages(api, `${ISSUES}?labels=${label}&state=all`);
const has = (issue, label) => issue.labels.some((l) => l.name === label);

/** The records, oldest first, and how many cannot be used. */
export function readRecords(api) {
  const records = [];
  let unreadable = 0;
  for (const issue of labelled(api, RECORD).sort((a, b) => a.number - b.number)) {
    try {
      if (has(issue, PARTIAL)) throw new Error('not all of it is there');
      const more = issue.comments ? pages(api, `${ISSUES}/${issue.number}/comments`) : [];
      // anyone may comment on a record; only the parts of it are fenced
      const record = assemble([issue.body, ...more.map((c) => c.body).filter((t) => t.startsWith('```json'))]);
      if (!Number.isInteger(record.pr) || !record.base || !record.head) throw new Error('no change named');
      records.push({ ...record, issue: issue.number, at: issue.created_at, wrong: has(issue, WRONG) });
    } catch {
      unreadable += 1;
    }
  }
  return { records, unreadable };
}

/** The heads on which the owner overruled a finding, as `<pr> <head>`. */
function readOverrides(api) {
  const found = new Set();
  let unreadable = 0;
  for (const issue of labelled(api, FINDINGS)) {
    try {
      const pr = Number(/source pull request (\d+)$/.exec(issue.title)[1]);
      const body = issue.body.replaceAll('\r', '');
      const { closed } = JSON.parse(body.slice(body.indexOf('```json\n') + 8, body.lastIndexOf('\n```')));
      for (const c of closed) if (c.how === 'owner') found.add(`${pr} ${c.head}`);
    } catch {
      unreadable += 1;
    }
  }
  return { found, unreadable };
}

/** Makes every read of the review repo that `outcomes` makes, so that a caller can keep the answers. */
export function readAll(api) {
  readRecords(api);
  readOverrides(api);
}

/** What one run's own outcome says about its change, or null. */
function judged(record, overrides) {
  const stopped = record.verdict === 'block' || record.verdict === 'hold';
  const passed = record.verdict === 'pass';
  // in this order: the owner's word over the referee's
  if (record.wrong && (stopped || passed)) return { label: passed ? 'faulty' : 'clean', kind: 'review-wrong' };
  if (stopped && overrides.has(`${record.pr} ${record.head}`)) return { label: 'clean', kind: 'override' };
  if (passed && record.closed?.some((c) => c.how === 'refuted')) return { label: 'clean', kind: 'refuted' };
  return null;
}

/**
 * The records with each carried one read as the review it carries, at its own head: that review's finder and record
 * number, where its record is there. What was closed stays with the record that closed it.
 */
function reviews(records) {
  const found = new Map();
  return records.map((r) => {
    let out = r;
    if (r.finder?.skipped === 'carried') {
      const origin = found.get(`${r.pr} ${r.finder.from}`);
      out = { ...r, finder: origin?.finder, issue: origin?.issue ?? r.issue, closed: [] };
    }
    found.set(`${r.pr} ${r.head}`, out);
    return out;
  });
}

/**
 * `{ cases, left }`. A later re-fix or revert makes a change whose last run passed a faulty candidate. The wrong mark,
 * an override and a refutation each speak of the head that was reviewed; a change that a later fix names is never
 * proposed as clean.
 */
export function outcomes({ api = ghApi, source, ref }) {
  const { records: stored, unreadable } = readRecords(api);
  const records = reviews(stored);
  const overrides = readOverrides(api);
  const last = new Map(records.map((r) => [r.pr, r]));
  const left = { 'no-record': 0, 'not-passed': 0, 'no-model': 0, unreadable: unreadable + overrides.unreadable };

  const { cases: later, named } = propose({ source, ref, clean: 0 });
  const byHead = new Map();
  for (const c of later) {
    const record = last.get(c.source.pr);
    if (!record) left['no-record'] += 1;
    else if (record.verdict !== 'pass') left['not-passed'] += 1;
    // a head no model looked at is no fault the reviewer missed
    else if (record.finder?.skipped) left['no-model'] += 1;
    else byHead.set(record.head, { ...c, source: { ...c.source, record: record.issue } });
  }

  const missed = new Set([...byHead.values()].map((c) => c.source.pr));
  // newest first, so the latest run of a head speaks for it
  for (const record of [...records].reverse()) {
    const said = judged(record, overrides.found);
    if (!said || (said.label === 'faulty' && record.finder?.skipped) || byHead.has(record.head) || missed.has(record.pr) || (said.label === 'clean' && named.has(record.pr))) continue;
    byHead.set(record.head, { label: said.label, base: record.base, head: record.head, confirmed: false, source: { kind: said.kind, pr: record.pr, record: record.issue } });
  }

  const cases = [...byHead.values()].sort((a, b) => a.source.record - b.source.record);
  return { cases, left };
}

export function main(argv, { api = ghApi, say = console.log } = {}) {
  try {
    const options = {};
    for (let i = 0; i < argv.length; i += 2) {
      const key = /^--(source|out|ref)$/.exec(argv[i])?.[1];
      if (!key || argv[i + 1] === undefined) throw new Error('usage');
      options[key] = argv[i + 1];
    }
    const { source, out, ref } = options;
    if (!source || !out) throw new Error('usage');
    const { cases, left } = outcomes({ api, source, ref });
    writeFileSync(out, `${JSON.stringify({ cases }, null, 2)}\n`);
    const count = (label) => cases.filter((c) => c.label === label).length;
    say(`faulty ${count('faulty')}, clean ${count('clean')}, left out: ${Object.entries(left).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    return 0;
  } catch {
    say('outcomes: failed');
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv.slice(2));
