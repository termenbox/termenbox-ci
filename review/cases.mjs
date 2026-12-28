// Proposes test cases for the reviewer from a source checkout's history:
// `node review/cases.mjs --source <checkout> --out <file> [--ref origin/develop] [--clean 30]`.
// A case is a base sha, a head sha, a label and where it came from: no source text, message or finding. A faulty case is
// a landed change that a later fix names (`Re-fixes: #N`) or a later revert undoes; a clean one is old enough and never
// named. All are unconfirmed: a person says whether the fault was visible in the change. Only counts are printed.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openChange } from './change.mjs';
import { outOfScope } from './hardstop.mjs';

const AGE = 14 * 86_400_000; // as long as a fix is watched for a re-fix

const FIX = /^fix(\([a-z0-9-]+\))?!?:/;
const numbers = (text) => [...text.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));

/** The pull requests a commit says did not hold, and how it says so. */
function named({ subject, body }) {
  if (FIX.test(subject)) return { kind: 're-fix', prs: body.split('\n').flatMap((l) => numbers(/^Re-fixes:(.*)$/.exec(l.trim())?.[1] ?? '')) };
  if (!/^revert\b/i.test(subject)) return { kind: null, prs: [] };
  const all = [...subject.matchAll(/\(#(\d+)\)/g)].map((m) => Number(m[1]));
  if (all.length > 1 && /\(#\d+\)\s*$/.test(subject)) all.pop(); // the revert's own number
  return { kind: 'revert', prs: all };
}

/**
 * Why the review would not look at this landed change, or null when it would. The rules are the ones the tip of the
 * history records today, so a change older than them is judged too.
 */
function leftOut(commit, tip, gitDir) {
  const work = mkdtempSync(join(tmpdir(), 'review-cases-'));
  try {
    const change = openChange({ gitDir, scratch: work, baseTip: commit.parent, head: commit.sha });
    const { owner_login: login } = JSON.parse(execFileSync('git', ['--git-dir', gitDir, 'cat-file', 'blob', `${tip}:.github/process.json`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    // history does not say who opened it, so the author is taken to be a listed one
    const scope = outOfScope({ pr: { user: { login }, base: { ref: 'develop' } }, tip, change, gitDir, work });
    if (scope) return scope === 'hard-stop' ? scope : 'unreadable';
    // as the finder stage in run.mjs has it
    return change.changed.every((p) => p.endsWith('.md')) ? 'docs-only' : null;
  } catch {
    return 'unreadable';
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function history(source, ref) {
  const git = (...args) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8', maxBuffer: 1 << 29 }).trim();
  const log = git('log', '--first-parent', '--reverse', '--format=%H%x00%P%x00%ct%x00%s%x00%b%x00', ref, '--').split('\0');
  const commits = [];
  for (let i = 0; i + 4 < log.length; i += 5) {
    const [sha, parents, time, subject, body] = log.slice(i, i + 5);
    const pr = /\(#(\d+)\)\s*$/.exec(subject)?.[1];
    commits.push({ sha: sha.trim(), parent: parents.split(' ')[0], at: Number(time) * 1000, subject, body, pr: pr ? Number(pr) : null });
  }
  return { gitDir: git('rev-parse', '--absolute-git-dir'), commits };
}

/** `{ cases, left, named }`, `named` being every pull request a later commit names, a case or not: at most `clean` clean proposals, newest first; age is counted back from the tip of `ref`. */
export function propose({ source, ref = 'origin/develop', clean = 30 }) {
  const { gitDir, commits } = history(source, ref);
  const landed = new Map();
  const faults = new Map(); // pr -> { commit, kinds, by }
  const missing = new Set();
  const undoes = new Set();
  for (const c of commits) {
    const { kind, prs } = named(c);
    if (kind === 'revert') undoes.add(c.sha);
    for (const n of new Set(prs)) {
      if (n === c.pr) continue;
      const commit = landed.get(n);
      if (!commit) { missing.add(n); continue; }
      const fault = faults.get(n) ?? { commit, kinds: new Set(), by: [] };
      fault.kinds.add(kind);
      fault.by.push({ pr: c.pr, sha: c.sha });
      faults.set(n, fault);
    }
    if (c.pr !== null && c.parent) landed.set(c.pr, c);
  }

  const cases = [];
  const left = { 'hard-stop': 0, 'docs-only': 0, unreadable: 0, 'not-found': missing.size };
  const tip = commits.at(-1)?.sha;
  const add = (label, commit, from) => {
    const why = leftOut(commit, tip, gitDir);
    if (why) left[why] += 1;
    else cases.push({ label, base: commit.parent, head: commit.sha, confirmed: false, source: from });
    return !why;
  };

  for (const { commit, kinds, by } of [...faults.values()].sort((a, b) => a.commit.at - b.commit.at)) {
    add('faulty', commit, { kind: kinds.has('re-fix') ? 're-fix' : 'revert', pr: commit.pr, by });
  }
  const aged = commits.at(-1)?.at - AGE;
  let wanted = clean;
  for (const commit of [...landed.values()].reverse()) {
    if (wanted <= 0) break;
    if (commit.at > aged || faults.has(commit.pr) || undoes.has(commit.sha)) continue;
    if (add('clean', commit, { kind: 'history', pr: commit.pr })) wanted -= 1;
  }
  return { cases, left, named: new Set([...faults.keys(), ...missing]) };
}

function main(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = /^--(source|out|ref|clean)$/.exec(argv[i])?.[1];
    if (!key || argv[i + 1] === undefined) throw new Error('usage: --source <checkout> --out <file> [--ref <ref>] [--clean <n>]');
    options[key] = argv[i + 1];
  }
  const { source, out, ref, clean } = options;
  if (!source || !out) throw new Error('--source and --out are required');
  if (clean !== undefined && !/^\d+$/.test(clean)) throw new Error('--clean takes a number');
  const { cases, left } = propose({ source, ref, ...(clean === undefined ? {} : { clean: Number(clean) }) });
  writeFileSync(out, `${JSON.stringify({ cases }, null, 2)}\n`);
  const count = (label) => cases.filter((c) => c.label === label).length;
  console.log(`faulty ${count('faulty')}, clean ${count('clean')}, left out: ${Object.entries(left).map(([k, v]) => `${k} ${v}`).join(', ')}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`cases: ${e.message.split('\n')[0]}`);
    process.exit(1);
  }
}
