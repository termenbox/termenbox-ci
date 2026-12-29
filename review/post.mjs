// The posting job: `node review/post.mjs`, after the review job and also when it failed. It calls no model. It computes
// the verdict from the two records and the open findings of the pull request, and everything it writes goes to the
// private review repo: one issue per pull request holds the open findings, and a comment on it is the owner's card.
// `node review/post.mjs open` runs before the review and writes the stored open findings out for the referee.
// The verdict only advises: nothing is written to the source. What is printed is one line from a closed set of words.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openChange } from './change.mjs';
import { carriable, damaged, effects, judge, redact, verdict } from './verdict.mjs';

const REPO = 'termenbox/termenbox-security';
const ISSUES = `repos/${REPO}/issues`;
const FINDINGS = 'review-findings';
// set before a store is written and taken off only when all of it is there: a store still labelled counts as unreadable
const INCOMPLETE = 'review-incomplete';
const UNSTORED = 'review-unstored';
const MAX_BODY = 60_000;
const SHA = /^[0-9a-f]{40}$/;

export function ghApi(method, path, body) {
  const args = ['api', '-X', method, path, ...(body ? ['--input', '-'] : [])];
  const out = execFileSync('gh', args, { input: body ? JSON.stringify(body) : '', encoding: 'utf8', timeout: 60_000, maxBuffer: 1 << 26, stdio: ['pipe', 'pipe', 'ignore'] });
  return out.trim() ? JSON.parse(out) : {};
}

/** `x` with every string shaped like a model key replaced; `found()` is told of each. */
function scrub(x, found) {
  if (typeof x === 'string') {
    const out = redact(x);
    if (out !== x) found();
    return out;
  }
  if (Array.isArray(x)) return x.map((v) => scrub(v, found));
  if (x === null || typeof x !== 'object') return x;
  return Object.fromEntries(Object.entries(x).map(([k, v]) => [scrub(k, found), scrub(v, found)]));
}

const objects = (x) => Array.isArray(x) && x.every((v) => v !== null && typeof v === 'object');
const absentOr = (x, fits) => x === undefined || x === null || fits(x);

/** The two records as far as they can be trusted; `bad` says that one was there and cannot be used. */
function records(dir, pr) {
  let bad = false;
  let leaked = false;
  const found = () => { leaked = true; };
  const read = (name, fits) => {
    const path = join(dir, `${name}.json`);
    if (!existsSync(path)) return undefined;
    try {
      const value = scrub(JSON.parse(readFileSync(path, 'utf8')), found);
      if (fits(value)) {
        leaked ||= value.leaked === true;
        return value;
      }
    } catch { /* said below */ }
    bad = true;
    return undefined;
  };
  const finder = read('finder', (r) => r?.pr === pr && SHA.test(r.head) && SHA.test(r.base) && Array.isArray(r.changed) && (!!r.skipped || (objects(r.seats) && absentOr(r.findings, Array.isArray) && absentOr(r.asked, Array.isArray))));
  const referee = read('referee', (r) => !!finder && r?.head === finder.head && objects(r.seats) && absentOr(r.answers, Array.isArray) && absentOr(r.items, objects));
  return { finder, referee, bad, leaked };
}

/** `read` of the recorded change, or null when it cannot be opened: then no finding can be placed. */
function reader(finder, gitDir, work) {
  try {
    return openChange({ gitDir, scratch: work, baseTip: finder.base, head: finder.head }).read;
  } catch {
    return null;
  }
}

const CARD = 'Security card';
const NOT_STORED = 'Review findings not stored';

function list(api, query) {
  const all = [];
  for (let page = 1; ; page += 1) {
    const some = api('GET', `${ISSUES}?${query}&per_page=100&page=${page}`);
    all.push(...some);
    if (some.length < 100) return all;
  }
}

/**
 * The pull request's store: `{ issue, state }`, `state.open` null when it cannot be read, also while findings that did
 * not reach it wait in an issue of their own. Listed, not searched: a search can lag.
 */
function load(api, pr) {
  let issue;
  try {
    const found = list(api, `labels=${FINDINGS}&state=all`).filter((i) => i.title === `Review findings: source pull request ${pr}`);
    [issue] = found;
    const waiting = list(api, `labels=${UNSTORED}&state=open`).some((i) => [CARD, NOT_STORED].some((kind) => i.title === `${kind}: source pull request ${pr}`));
    if (waiting || found.length > 1 || issue?.labels.some((l) => l.name === INCOMPLETE)) return { issue, state: { open: null } };
    if (!issue) return { state: { open: [], closed: [], carded: [] } };
    const body = issue.body.replaceAll('\r', '');
    const state = JSON.parse(body.slice(body.indexOf('```json\n') + 8, body.lastIndexOf('\n```')));
    return { issue, state: [state.open, state.closed, state.carded].every(Array.isArray) ? state : { open: null } };
  } catch {
    return { issue, state: { open: null } };
  }
}

const render = (state) => `Written by the review job; the verdict is advice only.\n\n\`\`\`json\n${JSON.stringify(state, null, 1)}\n\`\`\``;

/** A new issue with all of `content`, in as many parts as it takes. */
function deliver(api, title, content) {
  const text = JSON.stringify(content, null, 1);
  const parts = Array.from({ length: Math.ceil(text.length / MAX_BODY) }, (_, i) => `\`\`\`json\n${text.slice(i * MAX_BODY, (i + 1) * MAX_BODY)}\n\`\`\``);
  const { number } = api('POST', ISSUES, { title, body: parts[0], labels: [UNSTORED] });
  for (const part of parts.slice(1)) api('POST', `${ISSUES}/${number}/comments`, { body: part });
}

/**
 * A head whose change was reviewed already: the stored verdict is moved to it, the findings stay as they are. False,
 * with nothing stored, when the store no longer holds what the review job was shown, or is damaged (no verdict).
 */
function carryOver({ api, issue, state, finder, out }) {
  const { last } = state;
  const record = (judged) => {
    try {
      writeFileSync(join(out, 'judged.json'), JSON.stringify(judged));
    } catch { /* the record then has no verdict */ }
  };
  if (damaged(state.open)) {
    record({ verdict: 'no-verdict', why: 'open-findings-unreadable' });
    return false;
  }
  if (!carriable(last) || last.head !== finder.from || ['patch', 'intent', 'inputs'].some((k) => last.carry[k] !== finder.carry?.[k])) return false;
  record({ verdict: last.verdict, why: last.why, open: state.open, nits: state.nits, closed: [] });
  try {
    api('PATCH', `${ISSUES}/${issue.number}`, { body: render({ ...state, last: { ...last, head: finder.head } }) });
    return true;
  } catch {
    return false;
  }
}

/** Judges and writes; false when a record is missing or unusable, or something was not stored. */
function post({ pr, out, gitDir, work, api }) {
  const title = `Review findings: source pull request ${pr}`;
  const { finder, referee, bad, leaked } = records(out, pr);
  const { issue, state } = load(api, pr);
  if (finder?.skipped === 'carried') return !bad && !leaked && carryOver({ api, issue, state, finder, out });
  const models = !finder?.skipped;
  const missing = !finder || (models && !referee);
  // a referee that was not shown the stored findings has not judged them
  const unshown = !!referee && referee.storeRead !== true;
  const head = finder?.head ?? 'unknown';
  // an answer decides only from a referee whose seat counts, and on a stored finding only if it was shown the store;
  // any other answer may still raise a finding, never settle one
  const counted = (referee?.seats ?? []).some((s) => s.seat === 'referee') && referee.seats.every((s) => s.seat !== 'referee' || s.ok === true);
  const stored = new Set((state.open ?? []).map((f) => f?.id));
  const settles = (a) => a?.mark === 'fixed' || a?.mark === 'refuted';
  const heard = (a) => (!settles(a) || (counted && !(unshown && stored.has(a?.id))) ? a : { ...a, mark: 'unsure' });
  const read = finder ? reader(finder, gitDir, work) : null;
  // judged without the trees, every finding would be stored as one only the owner clears
  const unplaced = !!finder && !read && [finder.findings, referee?.answers].some((l) => l?.length);
  const judged = judge({
    open: state.open,
    findings: finder?.findings ?? [],
    answers: (referee?.answers ?? []).map(heard),
    head,
    base: finder?.base,
    read: read ?? (() => null),
    intentText: finder?.intentText,
  });
  const seats = [...(finder?.seats ?? []).filter((s) => s.seat === 'finder'), ...(referee?.seats ?? []).filter((s) => s.seat === 'referee')];
  const items = referee?.items ?? [];
  // no model-free gate is run here yet, so none is wanted
  const context = { gates: {}, models, passes: finder?.passes ?? 1, items };
  const result = verdict({ ...context, open: judged.open, unreadable: judged.unreadable || unshown, malformed: judged.malformed, wanted: [], skipped: finder?.skipped, seats, changed: finder?.changed, asked: finder?.asked ?? [] });
  const { securityCard, ledger } = effects(result, { ...context, open: judged.open, nits: judged.nits });

  // for the run's record; without it the verdict is still written
  try {
    writeFileSync(join(out, 'judged.json'), JSON.stringify({ ...result, open: judged.open, nits: judged.nits, closed: judged.closed }));
  } catch { /* the record then has no verdict */ }

  // the cited code is read here, after the records were scrubbed
  let inCode = false;
  const clean = (x) => scrub(x, () => { inCode = true; });
  const open = clean(judged.open);
  const nits = clean(judged.nits);
  const keyed = leaked || inCode;
  const security = open.filter((f) => f.security);
  const due = [...(securityCard ? security.map((f) => f.id) : []), ...(keyed ? [`key:${head}`] : [])];
  const last = { head, verdict: result.verdict, why: result.why, ledger };
  // what a later head is compared with; only a review that was done in full may stand for one
  if (!bad && !missing && !unshown && carriable({ ...last, carry: finder.carry })) last.carry = finder.carry;
  const unstored = () => {
    deliver(api, `${due.length ? CARD : NOT_STORED}: source pull request ${pr}`, { last, leaked: keyed, open, nits, closed: judged.closed, items });
  };

  if (judged.unreadable || unplaced) {
    if (due.length || open.length || nits.length) unstored();
    return false;
  }

  // without a finder record there is nothing to apply: only the verdict is new
  const next = finder ? { v: 1, pr, last, open, nits, items, closed: [...state.closed, ...judged.closed], carded: state.carded } : { ...state, v: 1, pr, last };
  const fresh = due.filter((id) => !state.carded.includes(id));
  // a clean first review is stored only for its verdict to carry
  const changed = missing || bad || unshown || !!issue || !!last.carry || [open, nits, next.closed, items].some((l) => l.length);
  const done = !bad && !missing && !unshown;
  if (!changed && !fresh.length) return done;

  let number = issue?.number;
  try {
    if (number) api('POST', `${ISSUES}/${number}/labels`, { labels: [INCOMPLETE] });
    else number = api('POST', ISSUES, { title, body: render(state), labels: [FINDINGS, INCOMPLETE] }).number;
    const carded = { ...next, carded: [...next.carded, ...fresh] };
    if (render(carded).length > MAX_BODY) {
      unstored();
      return false;
    }
    const save = (value) => api('PATCH', `${ISSUES}/${number}`, { body: render(value) });
    save(next);
    if (fresh.length) {
      const what = [security.length ? `${security.length} open security finding(s)` : '', keyed ? 'a model key in an answer or in the code' : ''].filter(Boolean).join(' and ');
      api('POST', `${ISSUES}/${number}/comments`, { body: `${CARD}: ${what}, source pull request ${pr}, head ${head}. See the issue text.` });
      // marked only once the card is there, so a failed one is raised again
      save(carded);
    }
    api('DELETE', `${ISSUES}/${number}/labels/${INCOMPLETE}`);
  } catch {
    unstored();
    return false;
  }
  return done;
}

/** Before the review: the stored open findings as `stored.json`, `open` null when the store cannot be read. */
export function openStore(env = process.env, { api = ghApi, say = console.log } = {}) {
  let ok = false;
  try {
    const pr = Number(env.REVIEW_PR);
    if (Number.isInteger(pr) && pr > 0) {
      mkdirSync(env.REVIEW_OUT, { recursive: true });
      const { open, last } = load(api, pr).state;
      writeFileSync(join(env.REVIEW_OUT, 'stored.json'), JSON.stringify({ pr, open, ...(open && last?.carry ? { last } : {}) }));
      ok = open !== null;
    }
  } catch { /* no error text is printed */ }
  say(ok ? 'open: done' : 'open: failed');
  return ok ? 0 : 1;
}

/** The job from its environment; returns the exit code, which says whether all was delivered, never the verdict. */
export function main(env = process.env, { api = ghApi, say = console.log } = {}) {
  let work;
  let ok = false;
  try {
    const pr = Number(env.REVIEW_PR);
    if (Number.isInteger(pr) && pr > 0) {
      work = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'review-post-'));
      ok = post({ pr, out: env.REVIEW_OUT, gitDir: env.REVIEW_GIT_DIR, work, api });
    }
  } catch { /* no error text is printed */ } finally {
    if (work) rmSync(work, { recursive: true, force: true });
  }
  say(ok ? 'post: done' : 'post: failed');
  return ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = process.argv[2] === 'open' ? openStore() : main();
