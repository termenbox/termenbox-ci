// The posting job: `node review/post.mjs`, after the review job and also when it failed. It calls no model. It computes
// the verdict from the two records and the open findings of the pull request, and everything it writes goes to the
// private review repo: one issue per pull request holds the open findings, and a comment on it is the owner's card.
// The verdict only advises: nothing is written to the source. What is printed is one line from a closed set of words.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openChange } from './change.mjs';
import { effects, judge, verdict } from './verdict.mjs';

const REPO = 'termenbox/termenbox-security';
const ISSUES = `repos/${REPO}/issues`;
const FINDINGS = 'review-findings';
// a store labelled so did not hold all of its findings once, so it counts as unreadable
const OVERFLOW = 'review-overflow';
const UNSTORED = 'review-unstored';
const MAX_BODY = 60_000;
const SHA = /^[0-9a-f]{40}$/;
const KEY = /sk-ant-[A-Za-z0-9_-]{8,}/g;

function ghApi(method, path, body) {
  const args = ['api', '-X', method, path, ...(body ? ['--input', '-'] : [])];
  const out = execFileSync('gh', args, { input: body ? JSON.stringify(body) : '', encoding: 'utf8', timeout: 60_000, maxBuffer: 1 << 26, stdio: ['pipe', 'pipe', 'ignore'] });
  return out.trim() ? JSON.parse(out) : {};
}

/** The two records as far as they can be trusted; `bad` says that one was there and cannot be used. */
function records(dir, pr) {
  let bad = false;
  let leaked = false;
  const scrub = (x) => {
    if (typeof x === 'string') {
      const out = x.replace(KEY, '[removed]');
      leaked ||= out !== x;
      return out;
    }
    if (Array.isArray(x)) return x.map(scrub);
    if (x === null || typeof x !== 'object') return x;
    return Object.fromEntries(Object.entries(x).map(([k, v]) => [scrub(k), scrub(v)]));
  };
  const read = (name, fits) => {
    const path = join(dir, `${name}.json`);
    if (!existsSync(path)) return undefined;
    try {
      const value = scrub(JSON.parse(readFileSync(path, 'utf8')));
      if (fits(value)) {
        leaked ||= value.leaked === true;
        return value;
      }
    } catch { /* said below */ }
    bad = true;
    return undefined;
  };
  const finder = read('finder', (r) => r?.pr === pr && SHA.test(r.head) && SHA.test(r.base));
  const referee = read('referee', (r) => !!finder && r?.head === finder.head);
  return { finder, referee, bad, leaked };
}

/** `read` of the recorded change; when it cannot be opened nothing can be told, and a finding only the owner clears. */
function reader(finder, gitDir, work) {
  try {
    return openChange({ gitDir, scratch: work, baseTip: finder.base, head: finder.head }).read;
  } catch {
    return () => null;
  }
}

/** The pull request's store: `{ issue, state }`, `state.open` null when it cannot be read. Listed, not searched: a search can lag. */
function load(api, title) {
  try {
    const found = [];
    for (let page = 1; ; page += 1) {
      const list = api('GET', `${ISSUES}?labels=${FINDINGS}&state=all&per_page=100&page=${page}`);
      found.push(...list.filter((i) => i.title === title));
      if (list.length < 100) break;
    }
    if (!found.length) return { state: { open: [], closed: [], carded: [] } };
    const [issue] = found;
    if (found.length > 1 || issue.labels.some((l) => l.name === OVERFLOW)) return { issue, state: { open: null } };
    const body = issue.body.replaceAll('\r', '');
    const state = JSON.parse(body.slice(body.indexOf('```json\n') + 8, body.lastIndexOf('\n```')));
    return { issue, state: [state.open, state.closed, state.carded].every(Array.isArray) ? state : { open: null } };
  } catch {
    return { state: { open: null } };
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

/** Judges and writes; false when something was not stored or a record could not be used. */
function post({ pr, out, gitDir, work, api }) {
  const title = `Review findings: source pull request ${pr}`;
  const { finder, referee, bad, leaked } = records(out, pr);
  const { issue, state } = load(api, title);
  const models = !finder?.skipped;
  const head = finder?.head ?? 'unknown';
  const judged = judge({
    open: state.open,
    findings: finder?.findings ?? [],
    answers: referee?.answers ?? [],
    head,
    base: finder?.base,
    read: finder ? reader(finder, gitDir, work) : () => null,
    intentText: finder?.intentText,
  });
  const seats = [...(finder?.seats ?? []).filter((s) => s.seat === 'finder'), ...(referee?.seats ?? []).filter((s) => s.seat === 'referee')];
  const items = referee?.items ?? [];
  // no model-free gate is run here yet, so none is wanted
  const context = { gates: {}, models, passes: finder?.passes ?? 1, items };
  const result = verdict({ ...context, open: judged.open, unreadable: judged.unreadable, malformed: judged.malformed, wanted: [], skipped: finder?.skipped, seats, changed: finder?.changed, asked: finder?.asked ?? [] });
  const { securityCard, ledger } = effects(result, { ...context, open: judged.open, nits: judged.nits });

  const security = judged.open.filter((f) => f.security);
  const due = [...(securityCard ? security.map((f) => f.id) : []), ...(leaked ? [`key:${head}`] : [])];
  const last = { head, verdict: result.verdict, why: result.why, ledger };
  const unstored = () => {
    const kind = due.length ? 'Security card' : 'Review findings not stored';
    deliver(api, `${kind}: source pull request ${pr}`, { last, leaked, open: judged.open, nits: judged.nits, closed: judged.closed, items });
  };

  if (judged.unreadable) {
    if (due.length || judged.open.length || judged.nits.length) unstored();
    return false;
  }

  const next = { v: 1, pr, last, open: judged.open, nits: judged.nits, items, closed: [...state.closed, ...judged.closed], carded: state.carded };
  const fresh = due.filter((id) => !state.carded.includes(id));
  // without a record nothing has changed; a clean first review needs no issue
  const changed = !!finder && (!!issue || [next.open, next.nits, next.closed, items].some((l) => l.length));
  if (!changed && !fresh.length) return !bad;

  let number = issue?.number;
  const save = (value) => {
    if (number) api('PATCH', `${ISSUES}/${number}`, { body: render(value) });
    else number = api('POST', ISSUES, { title, body: render(value), labels: [FINDINGS] }).number;
  };
  const stored = changed ? next : { ...state, v: 1, pr };
  try {
    if (render({ ...stored, carded: [...stored.carded, ...fresh] }).length > MAX_BODY) {
      number ??= api('POST', ISSUES, { title, body: 'The findings did not fit here.', labels: [FINDINGS] }).number;
      api('POST', `${ISSUES}/${number}/labels`, { labels: [OVERFLOW] });
      unstored();
      return false;
    }
    save(stored);
    if (fresh.length) {
      const what = [security.length ? `${security.length} open security finding(s)` : '', leaked ? 'a model key in an answer' : ''].filter(Boolean).join(' and ');
      api('POST', `${ISSUES}/${number}/comments`, { body: `Security card: ${what}, source pull request ${pr}, head ${head}. See the issue text.` });
      // marked only once the card is there, so a failed one is raised again
      save({ ...stored, carded: [...stored.carded, ...fresh] });
    }
  } catch {
    unstored();
    return false;
  }
  return !bad;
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

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main();
