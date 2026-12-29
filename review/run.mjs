// The review job's two stages over one pull request: `node review/run.mjs finder` and, once its record is sealed,
// `node review/run.mjs referee`. Each writes one record to REVIEW_OUT, which the workflow encrypts. What is printed is
// one line from a closed set of words: no path, no finding, no error text.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ask, createClient, startReview } from './anthropic.mjs';
import { chooseIntent, covered, diffText, onlyBaseMerges, openChange } from './change.mjs';
import { outOfScope } from './hardstop.mjs';
import { mapped, MAP, readContext } from './learn/context.mjs';
import { choose, LESSONS, parse } from './learn/lessons.mjs';
import { hunks, track } from './records.mjs';
import { createReader, finderRequest, numberFindings, refereeRequest, scrub } from './seats.mjs';
import { carriable, redact } from './verdict.mjs';

export const SOURCE = 'termenbox/termenbox-source';
const provider = JSON.parse(readFileSync(new URL('./provider.json', import.meta.url), 'utf8'));

/** Start times of the reviews so far, from this workflow's run list; every attempt of a run is one. */
export function startsOf(list, runId) {
  if (!Array.isArray(list?.workflow_runs)) return null;
  return list.workflow_runs.flatMap((r) => Array(Math.max(0, r.run_attempt - (String(r.id) === String(runId) ? 1 : 0))).fill(Date.parse(r.run_started_at)));
}

/**
 * The commit of the base branch the change is read against. For a merged pull request it is the one it landed on: the
 * recorded base can be older than what the branch took in, which would count others' changes as its own.
 */
function baseTip(pr, gitDir) {
  if (pr?.merged !== true) return pr?.base?.sha;
  if (!/^[0-9a-f]{40}$/.test(pr.merge_commit_sha ?? '')) throw new Error('review: no merge commit');
  return execFileSync('git', ['--git-dir', gitDir, 'rev-parse', '--verify', `${pr.merge_commit_sha}^1`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

// kept for the run's record; a key-shaped string of the change is not a leak of the job's key
const sentOf = ({ system, messages }) => ({ system: redact(system), message: redact(messages[0].content) });

const open = (pr, gitDir, work) => openChange({ gitDir, scratch: work, baseTip: baseTip(pr, gitDir), head: pr?.head?.sha });

/** Passes the size asks for, by the tiers the base records; a size it cannot tell takes two. */
function passesFor(change, rules) {
  try {
    const { small } = JSON.parse(rules).auto_land.size;
    return change.lines <= small.lines && change.entries.length <= small.files ? 1 : 2;
  } catch {
    return 2;
  }
}

/** The file `path` of commit `tip`; null where there is none. One that is there and cannot be read throws. */
export function fileAt(gitDir, tip, path) {
  const git = (...args) => execFileSync('git', ['--git-dir', gitDir, '--literal-pathspecs', ...args], { encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'] });
  const entry = git('ls-tree', '--full-tree', tip, '--', path);
  if (!entry) return null;
  // a directory, a symlink or a submodule is no file to read
  if (!entry.startsWith('100')) throw new Error('review: not a file');
  return git('cat-file', 'blob', `${tip}:${path}`);
}

/**
 * The finder's record, or `{ refused }` before any model call. `rulesTip` is the replay's: an old change is judged by
 * the rules of that commit, not of its own base. `lessons` is the replay's too: a set to try in place of the merged one.
 * The live job gives neither. `last` is the stored review of an earlier head: the same patch, intent and base-side inputs,
 * with only base merges in between, asks no model and takes its verdict.
 */
export async function finderStage({ pr, gitDir, work, starts, now, client, key, rulesTip, lessons, last }) {
  if (pr?.head?.repo?.full_name !== SOURCE) return { refused: 'foreign-head' };
  // a field that cannot be read refuses as the bad value does
  // merged ones are reviewed by hand, to price a review
  if (pr.state !== 'open' && !(pr.state === 'closed' && pr.merged === true)) return { refused: 'closed' };
  if (pr.draft !== false) return { refused: 'draft' };
  const change = open(pr, gitDir, work);
  if (!change.entries.length) return { refused: 'no-change' };
  const record = { pr: pr.number, head: change.head, base: change.base, changed: change.changed, deleted: change.entries.filter((e) => e.status === 'D').map((e) => e.path), nonText: change.entries.filter((e) => !e.text).map((e) => e.path) };
  let scope;
  try {
    scope = outOfScope({ pr, tip: rulesTip ?? baseTip(pr, gitDir), change, gitDir, work });
  } catch {
    return { refused: 'hard-stop-unreadable' };
  }
  if (scope === 'unlisted-author') return { refused: scope };
  if (scope) return { ...record, skipped: scope };
  if (change.changed.every((p) => p.endsWith('.md'))) return { ...record, skipped: 'docs-only' };
  const { intentText, asked, left } = chooseIntent(change, pr.head.ref);
  const passes = passesFor(change, rulesTip ? execFileSync('git', ['--git-dir', gitDir, 'cat-file', 'blob', `${rulesTip}:.github/process.json`], { encoding: 'utf8' }) : change.read(change.base, '.github/process.json'));
  const paths = mapped(fileAt(gitDir, rulesTip ?? change.base, MAP), change.changed);
  const asking = choose(lessons ?? parse(fileAt(gitDir, rulesTip ?? change.base, LESSONS)), change.changed);
  const digest = (s) => createHash('sha256').update(s).digest('hex');
  // what the base gives the review of this change; a lesson's counts are no part of it, nor is their order
  const inputs = digest(JSON.stringify([passes, paths, asking.map((l) => [l.id, l.question]).sort()]));
  const carry = { patch: change.patchId(), intent: digest(intentText), inputs };
  if (carriable(last) && ['patch', 'intent', 'inputs'].every((k) => last.carry[k] === carry[k]) && onlyBaseMerges({ gitDir, scratch: work, from: last.head, to: change.head, tip: baseTip(pr, gitDir) })) {
    return { ...record, skipped: 'carried', from: last.head, carry };
  }
  const cap = startReview(starts, now);
  if (cap.state !== 'start') return { refused: cap.state };

  const trees = change.writeTrees(join(work, 'trees'));
  const { diff, included } = diffText(change);
  const ids = asking.map((l) => l.id);
  // only a lesson that was shown can be named
  const known = ({ lesson, ...f }) => (ids.includes(lesson) ? { ...f, lesson } : f);
  let leaked = false;
  let sent;
  const results = await Promise.all(Array.from({ length: passes }, async () => {
    const reader = createReader(trees);
    const calls = [];
    const alsoRead = readContext({ reader, probe: createReader(trees), calls, paths });
    const request = finderRequest({ reader, changed: change.changed, diff, intentText, alsoRead, lessons: asking });
    sent ??= sentOf(request);
    const from = Date.now();
    const answer = await ask({ client, provider, dataClass: 'private', run: track(reader.run, calls), ...request });
    const received = reader.received();
    const looked = scrub(calls, key);
    leaked ||= looked.leaked;
    const seat = { seat: 'finder', ok: false, received, covered: covered(change.entries, included, received), usage: answer.usage, ms: Date.now() - from, calls: looked.value };
    // a reply that cannot be used is kept for the record
    const clean = scrub(answer.ok ? answer.value : answer.text, key);
    leaked ||= clean.leaked;
    if (!answer.ok) return { seat: { ...seat, why: answer.why, reply: clean.value } };
    if (!Array.isArray(clean.value?.findings)) return { seat: { ...seat, why: 'bad-answer', reply: JSON.stringify(clean.value) } };
    return { seat: { ...seat, ok: true }, findings: clean.value.findings.map((f) => known(f ?? {})) };
  }));
  const lists = results.filter((r) => r.seat.ok).map((r) => r.findings);
  const diffed = [...included].map((e) => ({ path: e.path, from: e.from, ...hunks(change.patch(e)) }));
  return { ...record, carry, ...(ids.length ? { lessons: ids } : {}), sent, diffed, passes, intentText, asked, left, seats: results.map((r) => r.seat), findings: lists.length ? numberFindings(lists, change.head) : null, leaked };
}

/** The referee's record. `stored` is the open set of earlier heads; it is listed first, so its entry of an id stays. */
export async function refereeStage({ finder, pr, gitDir, work, client, key, stored = [] }) {
  const change = open(pr, gitDir, work);
  if (change.head !== finder.head || change.base !== finder.base) throw new Error('review: the record is of another change');
  const reader = createReader(change.writeTrees(join(work, 'trees')));
  const request = refereeRequest({ reader, changed: change.changed, diff: diffText(change).diff, intentText: finder.intentText, findings: [...stored, ...finder.findings], asked: finder.asked });
  const calls = [];
  const from = Date.now();
  const answer = await ask({ client, provider, dataClass: 'private', run: track(reader.run, calls), ...request });
  const looked = scrub(calls, key);
  const seat = { seat: 'referee', ok: false, received: reader.received(), usage: answer.usage, ms: Date.now() - from, calls: looked.value };
  const record = { head: change.head, sent: sentOf(request), answers: null, items: null, leaked: looked.leaked };
  const { value, leaked } = scrub(answer.ok ? answer.value : answer.text, key);
  record.leaked ||= leaked;
  if (!answer.ok) return { ...record, seats: [{ ...seat, why: answer.why, reply: value }] };
  if (!Array.isArray(value?.answers) || !Array.isArray(value?.items)) return { ...record, seats: [{ ...seat, why: 'bad-answer', reply: JSON.stringify(value) }] };
  return { ...record, answers: value.answers, items: value.items, seats: [{ ...seat, ok: true }] };
}

/** The open findings of earlier heads as the job before wrote them; `storeRead` false when they are not all there. */
function storedFindings(path, pr) {
  try {
    const s = JSON.parse(readFileSync(path, 'utf8'));
    if (s.pr === pr && Array.isArray(s.open) && s.open.every((f) => typeof f?.id === 'string')) return { stored: s.open, storeRead: true, last: s.last };
  } catch { /* none to show */ }
  return { stored: [], storeRead: false };
}

/** One stage from the job's environment; returns the exit code. `makeClient` is replaced in tests. */
export async function main(stage, env = process.env, { makeClient = createClient, say = console.log, now = Date.now(), rulesTip, lessons } = {}) {
  let work;
  try {
    const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
    const out = env.REVIEW_OUT;
    mkdirSync(out, { recursive: true });
    work = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'review-work-'));
    const common = { pr: json(env.REVIEW_PR_FILE), gitDir: env.REVIEW_GIT_DIR, work, key: env.ANTHROPIC_API_KEY };
    // without a key to scan for, nothing may be asked
    if (!common.key || common.key.length < 16) { say('review: refused (no-key)'); return 1; }
    let record;
    if (stage === 'finder') {
      const { last } = storedFindings(join(out, 'stored.json'), common.pr.number);
      record = await finderStage({ ...common, client: await makeClient(), starts: startsOf(json(env.REVIEW_RUNS_FILE), env.GITHUB_RUN_ID), now, rulesTip, lessons, last });
    } else if (stage === 'referee') {
      const finder = json(join(out, 'finder.json'));
      if (finder.skipped) { say('review: skipped'); return 0; }
      if (!finder.findings) { say('review: failed'); return 1; }
      const { stored, storeRead } = storedFindings(join(out, 'stored.json'), common.pr.number);
      record = { ...(await refereeStage({ ...common, finder, stored, client: await makeClient() })), storeRead };
      record.seats.push(...finder.seats.filter((s) => !s.ok).map(({ seat, ok, why }) => ({ seat, ok, why })));
    } else {
      say('review: failed');
      return 1;
    }
    if (record.refused) { say(`review: refused (${record.refused})`); return 1; }
    writeFileSync(join(out, `${stage}.json`), JSON.stringify(record));
    // the finder goes on while one pass counts; the referee's end says whether every seat did
    const ok = record.skipped || (stage === 'finder' ? record.findings !== null : record.seats.every((s) => s.ok));
    say(ok ? 'review: done' : 'review: failed');
    return ok ? 0 : 1;
  } catch {
    say('review: failed');
    return 1;
  } finally {
    if (work) rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main(process.argv[2]);
