// The change under review, read from the objects of a clone: the change list, the diff, `read` for the verdict core,
// the two trees the seats may look at, and the intent recorded on the base. Nothing is checked out, so no attribute,
// filter or symlink of either tree has a say in what is shown.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MAX_DIFF = 300_000;
const SHA = /^[0-9a-f]{40}$/;

/**
 * `{ base, head, entries, changed, lines, patch, read, writeTrees }` of `baseTip...head` in the git directory `gitDir`;
 * `scratch` is an empty directory of the caller's.
 */
export function openChange({ gitDir, scratch, baseTip, head }) {
  if (![baseTip, head].every((s) => SHA.test(s ?? ''))) throw new Error('change: bad sha');
  const empty = join(scratch, 'empty');
  mkdirSync(empty, { recursive: true });
  // an empty work tree and no index: `.gitattributes` of the change cannot hide a hunk
  const env = { ...process.env, GIT_INDEX_FILE: join(scratch, 'no-index') };
  const git = (args, input) => execFileSync('git', ['--git-dir', gitDir, '--work-tree', empty, '--literal-pathspecs', ...args], { env, input, cwd: empty, maxBuffer: 1 << 29, stdio: ['pipe', 'pipe', 'ignore'] });
  const out = (args) => git(args).toString('utf8');
  const base = out(['merge-base', baseTip, head]).trim();
  const diff = (args, paths = []) => out(['diff', '-M', '--no-color', '--no-ext-diff', '--no-textconv', ...args, base, head, '--', ...paths]);

  // a name that is not UTF-8 would be asked for under other bytes, answering with an empty diff: refused
  const names = git(['diff', '-M', '--no-ext-diff', '--name-status', '-z', base, head, '--']);
  if (!Buffer.from(names.toString('utf8')).equals(names)) throw new Error('change: a changed file name is not UTF-8');
  const fields = names.toString('utf8').split('\0');
  const entries = [];
  for (let i = 0; fields[i];) {
    const status = fields[i++][0];
    const from = status === 'R' || status === 'C' ? fields[i++] : undefined;
    entries.push({ status, path: fields[i++], ...(from === undefined ? {} : { from }) });
  }
  const both = (e) => (e.from === undefined ? [e.path] : [e.from, e.path]);
  let lines = 0;
  for (const e of entries) {
    const stat = diff(['--numstat'], both(e));
    // every entry of the list has a line here; none means the file was not found, so nothing of it would be shown
    if (!stat) throw new Error('change: a changed file has no diff');
    const [added, removed] = stat.split('\t');
    e.text = added !== '-';
    if (e.text) lines += Number(added) + Number(removed);
  }
  const removed = new Set(entries.filter((e) => e.status === 'D').map((e) => e.path));

  const listing = (sha, args) => out(['ls-tree', '-z', ...args]).split('\0').filter(Boolean).map((l) => {
    const tab = l.indexOf('\t');
    const [mode, , oid] = l.slice(0, tab).split(' ');
    return { mode, oid, path: l.slice(tab + 1) };
  });

  /** As the verdict core asks: the text, `false` for a file removed and not renamed, null when it cannot tell. */
  function read(sha, path) {
    if ((sha !== base && sha !== head) || typeof path !== 'string' || path === '' || path.includes('\0')) return null;
    try {
      const found = listing(sha, [sha, '--', path]).find((f) => f.path === path);
      if (!found) return sha === head && removed.has(path) ? false : null;
      if (!found.mode.startsWith('100')) return null;
      const s = git(['cat-file', 'blob', found.oid]).toString('utf8');
      return s.includes('\0') ? null : s;
    } catch {
      return null;
    }
  }

  /**
   * A digest of the whole diff but for blob names and line numbers, which a merge of the base branch moves. White space
   * and context count, unlike in `git patch-id`.
   */
  function patchId() {
    const text = git(['diff', '-M', '--binary', '--full-index', '--no-color', '--no-ext-diff', '--no-textconv', base, head, '--']).toString('latin1');
    // split on `\n` alone: a bare carriage return is text of a line, not the start of one
    const kept = text.split('\n').filter((l) => !l.startsWith('index ')).map((l) => (l.startsWith('@@ ') ? '@@' : l));
    return createHash('sha256').update(kept.join('\n'), 'latin1').digest('hex');
  }

  /** The regular files of both commits under `dir/base` and `dir/head`; symlinks and submodules are left out. */
  function writeTrees(dir) {
    const trees = {};
    for (const [side, sha] of [['base', base], ['head', head]]) {
      const root = (trees[side] = join(dir, side));
      mkdirSync(root, { recursive: true });
      const files = listing(sha, ['-r', '--full-tree', sha]).filter((f) => f.mode.startsWith('100') && !f.path.split('/').some((p) => p === '..' || p.toLowerCase() === '.git'));
      if (!files.length) continue;
      const blobs = git(['cat-file', '--batch'], `${files.map((f) => f.oid).join('\n')}\n`);
      let at = 0;
      for (const f of files) {
        const eol = blobs.indexOf(10, at);
        const size = Number(blobs.toString('utf8', at, eol).split(' ')[2]);
        if (!Number.isInteger(size)) throw new Error('change: a file of the tree cannot be read');
        const full = join(root, f.path);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, blobs.subarray(eol + 1, eol + 1 + size));
        at = eol + 1 + size + 1;
      }
    }
    return trees;
  }

  /** The Markdown files of `sha` that hold this exact text. */
  function holding(sha, needle) {
    try {
      return out(['grep', '-l', '-z', '-F', '-e', needle, sha]).split('\0').filter(Boolean).map((l) => l.slice(sha.length + 1)).filter((p) => p.endsWith('.md'));
    } catch (e) {
      if (e.status === 1) return []; // no match
      throw e;
    }
  }

  return { base, head, entries, lines, changed: [...new Set(entries.flatMap(both))], read, writeTrees, patchId, patch: (e) => diff([], both(e)), holding };
}

const MAX_MERGES = 10;

/**
 * Whether `to` is `from` with nothing but merges of the base branch at `tip` on it, each the tree git merges by itself:
 * a conflict or a hand-edited merge is not. Anything that cannot be told is false. Works in `scratch`.
 */
export function onlyBaseMerges({ gitDir, scratch, from, to, tip }) {
  if (![from, to, tip].every((s) => SHA.test(s ?? '')) || from === to) return false;
  const tree = join(scratch, 'merge');
  mkdirSync(tree, { recursive: true });
  const env = { ...process.env, GIT_INDEX_FILE: join(scratch, 'merge-index') };
  const git = (...args) => execFileSync('git', ['--git-dir', gitDir, '--work-tree', tree, ...args], { env, cwd: tree, encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    let at = to;
    for (let n = 0; n < MAX_MERGES && at !== from; n += 1) {
      const [, first, second, ...more] = git('rev-list', '--parents', '-n', '1', at).split(' ');
      if (!second || more.length) return false;
      // each throws on no: not on the base branch, or a conflict
      git('merge-base', '--is-ancestor', second, tip);
      git('read-tree', '-i', '-m', '--aggressive', git('merge-base', first, second), first, second);
      if (git('ls-files', '-u')) git('merge-index', '-o', 'git-merge-one-file', '-a');
      if (git('write-tree') !== git('rev-parse', `${at}^{tree}`)) return false;
      at = first;
    }
    return at === from;
  } catch {
    return false;
  }
}

/** The diff as a finder gets it: each file whole or not at all. `included` holds the entries whose diff is in it. */
export function diffText(change, max = MAX_DIFF) {
  const included = new Set();
  const parts = [];
  let size = 0;
  for (const e of change.entries) {
    if (!e.text) { parts.push(`[not text, no diff: ${e.path}]\n`); continue; }
    const patch = change.patch(e);
    if (size + patch.length > max) { parts.push(`[diff too large to include, read both trees: ${e.path}]\n`); continue; }
    size += patch.length;
    included.add(e);
    parts.push(patch);
  }
  return { diff: parts.join(''), included };
}

/**
 * The changed paths one finder pass was given or read whole: its diff was included, the file has no text to show, or
 * every side that exists was received.
 */
export function covered(entries, included, received) {
  const sides = (e) => [
    ...(e.status === 'A' ? [] : [received.base.includes(e.from ?? e.path)]),
    ...(e.status === 'D' ? [] : [received.head.includes(e.path)]),
  ];
  return entries.filter((e) => !e.text || included.has(e) || sides(e).every(Boolean)).flatMap((e) => (e.from === undefined ? [e.path] : [e.from, e.path]));
}

const STEP = /^#{2,4} +(\d+(?:\.\d+)*[a-z]?) .*\[(.)\]\s*$/;

/** The steps of a plan by number: `{ mark, block }`. */
export function steps(text) {
  const found = new Map();
  let cur = null;
  for (const line of (text ?? '').split('\n')) {
    if (/^#{1,6} /.test(line)) {
      const m = STEP.exec(line);
      cur = null;
      if (m) found.set(m[1], (cur = { mark: m[2], block: line }));
    } else if (cur) cur.block += `\n${line}`;
  }
  return found;
}

const planBranch = (text) => /^branch:[ \t]*(\S+)/m.exec(/<!--\s*plan\b([\s\S]*?)-->/.exec(text)?.[1] ?? '')?.[1];

/**
 * Which intent the change is judged against; the harness picks it, never the pull request text. The steps whose marker
 * the change moves in a plan of the base, else the open steps of the base plans that name the head branch. The wording is
 * the base's. A step whose owner is not an agent is not asked, and is listed in `left`.
 */
export function chooseIntent(change, headBranch) {
  // a plan is a document with a plan header, wherever it lives
  const plans = change.holding(change.base, '<!-- plan')
    .map((path) => ({ path, text: change.read(change.base, path) })).filter((p) => typeof p.text === 'string');
  const moved = [];
  const open = [];
  for (const { path, text } of plans) {
    const after = change.changed.includes(path) ? steps(change.read(change.head, path) || '') : new Map();
    for (const [id, step] of steps(text)) {
      const item = { name: `${path} step ${id}`, block: step.block.trim() };
      if (after.has(id) && after.get(id).mark !== step.mark) moved.push(item);
      if (headBranch && planBranch(text) === headBranch && [' ', '~'].includes(step.mark)) open.push(item);
    }
  }
  const chosen = moved.length ? moved : open;
  const person = (i) => /Owner kind:(?!\s*agent\b)/i.test(i.block);
  const asked = chosen.filter((i) => !person(i));
  return { intentText: asked.map((i) => `Item: ${i.name}\n${i.block}`).join('\n\n'), asked: asked.map((i) => i.name), left: chosen.filter(person).map((i) => i.name) };
}
