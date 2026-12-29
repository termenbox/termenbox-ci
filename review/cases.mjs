// Proposes test cases for the reviewer from a source checkout's history:
// `node review/cases.mjs --source <checkout> --out <file> [--ref origin/develop] [--clean 30] [--traced <file>]
// [--planted <file> --planted-out <file>]`.
// A case is a base sha, a head sha, a label and where it came from: no source text, message or finding. A faulty case is
// a landed change that a later fix names (`Re-fixes: #N`) or a later revert undoes; a clean one is old enough and never
// named. All are unconfirmed: a person says whether the fault was visible in the change. Only counts are printed.
// A fix that names nothing is traced by hand: `--traced` holds `{ faulty: [{ pr, by: [pr] }], unclean: [pr] }`, `by`
// being the later fixes and `unclean` what may not be proposed as clean. A planted fault is a tier of its own, so it
// goes to its own file: `--planted` holds `{ planted: [{ base, from?, edits: [{ path, at, remove, insert: [line] }] }] }`,
// each made into a commit on `base` in the checkout (on no branch; the same input gives the same sha): the files of
// `from` (a later commit, so the fault sits in a real change) or else of `base`, with the edits. Its input files are
// private. About a third of the cases are held out, chosen by the head sha alone so that a new case moves no old one.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

export const heldOut = (head) => Number.parseInt(head.slice(0, 8), 16) % 3 === 0;

const part = (c) => (heldOut(c.head) ? { ...c, heldOut: true } : c);

/** The later fixes of the traced list, checked against history and added to `faults`; returns the numbers not found. */
function trace(traced, commits, faults, gitDir) {
  const at = new Map(commits.filter((c) => c.pr !== null && c.parent).map((c, i) => [c.pr, { ...c, i }]));
  const touched = (c) => execFileSync('git', ['--git-dir', gitDir, 'diff', '--name-only', '--no-renames', '-z', c.parent, c.sha, '--'], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0').filter(Boolean);
  const missing = [];
  for (const { pr, by } of traced) {
    const commit = at.get(pr);
    if (!commit || !by?.length || !by.every((n) => at.has(n))) { missing.push(pr); continue; }
    const paths = new Set(touched(commit));
    for (const n of by) {
      // a slip in the list is refused: a fix comes later and changes something the faulty change changed
      if (at.get(n).i <= commit.i || !touched(at.get(n)).some((p) => paths.has(p))) throw new Error(`traced: #${n} cannot be a fix of #${pr}`);
    }
    const fault = faults.get(pr) ?? { commit, kinds: new Set(), by: [] };
    fault.kinds.add('traced');
    for (const n of by) if (!fault.by.some((b) => b.pr === n)) fault.by.push({ pr: n, sha: at.get(n).sha });
    faults.set(pr, fault);
  }
  return missing;
}

/** The commit that makes `edits` on `base`, written to the objects of `gitDir`. */
function plant({ base, from = base, edits }, gitDir, work) {
  const env = { ...process.env, GIT_INDEX_FILE: join(work, 'index') };
  for (const who of ['AUTHOR', 'COMMITTER']) Object.assign(env, { [`GIT_${who}_NAME`]: 'planted', [`GIT_${who}_EMAIL`]: 'planted@localhost', [`GIT_${who}_DATE`]: '@0 +0000' });
  const git = (args, input) => execFileSync('git', ['--git-dir', gitDir, ...args], { env, input, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'ignore'] });
  git(['read-tree', from]);
  for (const path of new Set(edits.map((e) => e.path))) {
    const [mode] = git(['--literal-pathspecs', 'ls-tree', from, '--', path]).split(' ');
    if (!mode.startsWith('100')) throw new Error('planted: no such file to edit');
    const lines = git(['cat-file', 'blob', `${from}:${path}`]).split('\n');
    // bottom up, so that each line number is the base's
    for (const e of edits.filter((x) => x.path === path).sort((a, b) => b.at - a.at)) {
      if (!Number.isInteger(e.at) || !Number.isInteger(e.remove) || e.at < 1 || e.remove < 0 || e.at - 1 + e.remove > lines.length) throw new Error('planted: an edit outside the file');
      lines.splice(e.at - 1, e.remove, ...e.insert);
    }
    const oid = git(['hash-object', '-w', '--stdin', '--no-filters'], lines.join('\n')).trim();
    git(['update-index', '--cacheinfo', `${mode},${oid},${path}`]);
  }
  const tree = git(['write-tree']).trim();
  if (tree === git(['rev-parse', `${from}^{tree}`]).trim()) throw new Error('planted: the edits change nothing');
  return git(['commit-tree', tree, '-p', base, '-m', 'change']).trim();
}

/** The planted tier: a faulty case for each entry, judged for scope by the rules of the tip as history is. */
export function planted({ source, ref = 'origin/develop', list }) {
  const { gitDir, commits } = history(source, ref);
  const tip = commits.at(-1)?.sha;
  return list.map((entry, i) => {
    const work = mkdtempSync(join(tmpdir(), 'review-plant-'));
    try {
      const head = plant(entry, gitDir, work);
      const why = leftOut({ parent: entry.base, sha: head }, tip, gitDir);
      if (why) throw new Error(`planted: entry ${i + 1} is ${why}`);
      return { label: 'faulty', tier: 'planted', base: entry.base, head, confirmed: false, source: { kind: 'planted', n: i + 1 } };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
}

/** `{ cases, left, named }`, `named` being every pull request a later commit names, a case or not: at most `clean` clean proposals, newest first; age is counted back from the tip of `ref`. */
export function propose({ source, ref = 'origin/develop', clean = 30, traced = [], unclean = [] }) {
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

  for (const n of trace(traced, commits, faults, gitDir)) missing.add(n);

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
    add('faulty', commit, { kind: ['re-fix', 'revert'].find((k) => kinds.has(k)) ?? 'traced', pr: commit.pr, by });
  }
  const aged = commits.at(-1)?.at - AGE;
  let wanted = clean;
  for (const commit of [...landed.values()].reverse()) {
    if (wanted <= 0) break;
    if (commit.at > aged || faults.has(commit.pr) || undoes.has(commit.sha) || unclean.includes(commit.pr)) continue;
    if (add('clean', commit, { kind: 'history', pr: commit.pr })) wanted -= 1;
  }
  return { cases, left, named: new Set([...faults.keys(), ...missing]) };
}

function main(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = /^--(source|out|ref|clean|traced|planted|planted-out)$/.exec(argv[i])?.[1];
    if (!key || argv[i + 1] === undefined) throw new Error('usage: --source <checkout> --out <file> [--ref <ref>] [--clean <n>] [--traced <file>] [--planted <file> --planted-out <file>]');
    options[key] = argv[i + 1];
  }
  const { source, out, ref, clean } = options;
  if (!source || !out) throw new Error('--source and --out are required');
  if (clean !== undefined && !/^\d+$/.test(clean)) throw new Error('--clean takes a number');
  if (!options.planted !== !options['planted-out']) throw new Error('--planted and --planted-out go together');
  const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
  const { faulty: traced, unclean } = options.traced ? json(options.traced) : {};
  const found = propose({ source, ref, traced, unclean, ...(clean === undefined ? {} : { clean: Number(clean) }) });
  const write = (file, list) => writeFileSync(file, `${JSON.stringify({ cases: list }, null, 2)}\n`);
  const cases = found.cases.map(part);
  write(out, cases);
  const count = (list, label) => list.filter((c) => c.label === label).length;
  const held = (list, label) => count(list.filter((c) => c.heldOut), label);
  console.log(`faulty ${count(cases, 'faulty')}, clean ${count(cases, 'clean')}, left out: ${Object.entries(found.left).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  console.log(`held out: faulty ${held(cases, 'faulty')}, clean ${held(cases, 'clean')}`);
  if (options.planted) {
    const tier = planted({ source, ref, list: json(options.planted).planted }).map(part);
    write(options['planted-out'], tier);
    console.log(`planted ${tier.length}, held out ${held(tier, 'faulty')}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`cases: ${e.message.split('\n')[0]}`);
    process.exit(1);
  }
}
