// The two seats of a review: what each one is told, and the only tools it gets. The prompts are files beside this
// module, so they come from the harness's own checkout; anything else a seat is told comes from the base tree. What a
// tree or a diff says reaches a model as data only. No shell, no network, no token.

import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, posix, sep } from 'node:path';

import { ANSWERS_SCHEMA, FINDINGS_SCHEMA } from './verdict.mjs';

const SIDES = ['base', 'head'];
const MAX_CHARS = 100_000;
const MAX_FILE = 1_000_000;
const MAX_MATCHES = 100;
const MAX_LINE = 300;

const prompt = (seat) => readFileSync(new URL(`./prompts/${seat}.md`, import.meta.url), 'utf8');

const SIDE = { type: 'string', enum: SIDES };
const tool = (name, description, properties, required) => ({ name, description, input_schema: { type: 'object', properties, required, additionalProperties: false } });
export const TOOLS = [
  tool('read_file', 'Read a text file of the base or head tree, whole or from line `from` to line `to`.', { side: SIDE, path: { type: 'string' }, from: { type: 'integer' }, to: { type: 'integer' } }, ['side', 'path']),
  tool('search', 'Find the lines of the base or head tree that hold this exact text.', { side: SIDE, text: { type: 'string' } }, ['side', 'text']),
];

const no = (why) => ({ ok: false, why });

/** A path inside the tree at `root`, reached through no symlink; `{ rel, full, stat }` or why not. */
function inside(root, path) {
  if (typeof path !== 'string' || path === '' || path.includes('\0') || isAbsolute(path)) return no('path');
  const parts = path.split('/');
  // a tree's git directory can hold credentials
  if (parts.includes('..') || parts.some((p) => p.toLowerCase() === '.git')) return no('path');
  const rel = posix.normalize(path);
  const full = join(root, rel);
  try {
    // any symlink on the way makes the real path differ, also one that stays inside the tree
    if (realpathSync(full) !== full || !full.startsWith(root + sep)) return no('link');
    return { ok: true, rel, full, stat: lstatSync(full) };
  } catch {
    return no('absent');
  }
}

const text = (full) => {
  const s = readFileSync(full, 'utf8');
  return s.includes('\0') ? null : s;
};

/**
 * The confined tools of one seat over `trees` (`{ base, head }` directories). `received` lists the files handed over
 * whole, per side; a partial or cut read is not one.
 */
export function createReader(trees) {
  const roots = Object.fromEntries(SIDES.map((s) => [s, realpathSync(trees[s])]));
  const whole = { base: new Set(), head: new Set() };

  function read(side, path, from, to) {
    if (!SIDES.includes(side)) return no('side');
    const at = inside(roots[side], path);
    if (!at.ok) return at;
    if (!at.stat.isFile()) return no('not-a-file');
    if (at.stat.size > MAX_FILE) return no('too-large');
    const all = text(at.full);
    if (all === null) return no('not-text');
    const ranged = from !== undefined || to !== undefined;
    if (ranged && ![from ?? 1, to ?? 1].every((n) => Number.isInteger(n) && n >= 1)) return no('range');
    const part = ranged ? all.split('\n').slice((from ?? 1) - 1, to).join('\n') : all;
    const truncated = part.length > MAX_CHARS;
    if (!ranged && !truncated) whole[side].add(at.rel);
    return { ok: true, text: part.slice(0, MAX_CHARS), truncated };
  }

  function search(side, needle) {
    if (!SIDES.includes(side)) return no('side');
    if (typeof needle !== 'string' || needle === '') return no('text');
    const matches = [];
    let truncated = false;
    const walk = (dir) => {
      for (const e of readdirSync(join(roots[side], dir), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (matches.length >= MAX_MATCHES) { truncated = true; return; }
        const rel = dir ? `${dir}/${e.name}` : e.name;
        // a symlink is neither, so it is never followed
        if (e.isDirectory()) { if (e.name.toLowerCase() !== '.git') walk(rel); continue; }
        if (!e.isFile()) continue;
        const full = join(roots[side], rel);
        if (lstatSync(full).size > MAX_FILE) { truncated = true; continue; }
        const lines = text(full)?.split('\n') ?? [];
        for (const [n, line] of lines.entries()) {
          if (!line.includes(needle)) continue;
          if (matches.length >= MAX_MATCHES) { truncated = true; break; }
          matches.push(`${rel}:${n + 1}: ${line.slice(0, MAX_LINE)}`);
        }
      }
    };
    walk('');
    return { ok: true, text: matches.join('\n'), truncated };
  }

  /** One tool call of the model, as the content of its result. A refusal names no path of the machine. */
  function run(name, input) {
    let r;
    try {
      r = name === 'read_file' ? read(input?.side, input?.path, input?.from, input?.to) : name === 'search' ? search(input?.side, input?.text) : no('tool');
    } catch {
      r = no('unreadable');
    }
    if (!r.ok) return { content: `refused: ${r.why}`, is_error: true };
    return { content: r.truncated ? `${r.text}\n[cut: not all of it is shown]` : r.text, is_error: false };
  }

  return { run, received: () => ({ base: [...whole.base], head: [...whole.head] }) };
}

/** The seat's prompt, then the review brief as the base tree has it. The head's copy is never read here. */
function system(seat, reader, brief) {
  if (brief === undefined) return prompt(seat);
  const r = reader.run('read_file', { side: 'base', path: brief });
  // absent or cut instructions are not silently left out
  if (r.is_error || r.content.length >= MAX_CHARS) throw new Error('seats: the review brief cannot be read from the base');
  return `${prompt(seat)}\nThe review brief of this repository:\n\n${r.content}`;
}

// JSON, so that nothing in a diff can close its field and pose as another
const user = (parts) => [{ role: 'user', content: JSON.stringify(parts) }];

/** What one finder pass is asked. It takes nothing the author says about the change. `brief` is a path in the base. */
export function finderRequest({ reader, brief, changed, diff, intentText = '' }) {
  return { system: system('finder', reader, brief), messages: user({ changed, diff, intent: intentText }), tools: TOOLS, schema: FINDINGS_SCHEMA };
}

/**
 * The finder passes' lists as one, under ids the harness gives, unique across heads. A model's own id is dropped. Null
 * when a pass gave no list, which the verdict core reads as malformed.
 */
export function numberFindings(passes, head) {
  if (!Array.isArray(passes) || !passes.every(Array.isArray)) return null;
  return passes.flat().map((f, n) => ({ ...f, id: `${head}-${n}` }));
}

// nothing about who raised a finding, or what was answered before
const SHOWN = ['id', 'severity', 'security', 'file', 'line', 'base', 'failure', 'missing', 'intent', 'code'];

/** What the referee is asked: the open and the new findings without their authors, and the acceptance items. */
export function refereeRequest({ reader, brief, changed, diff, intentText = '', findings, asked = [] }) {
  const shown = findings.map((f) => Object.fromEntries(SHOWN.filter((k) => f[k] !== undefined).map((k) => [k, f[k]])));
  return { system: system('referee', reader, brief), messages: user({ changed, diff, intent: intentText, findings: shown, asked }), tools: TOOLS, schema: ANSWERS_SCHEMA };
}

/**
 * A seat's answer made safe to seal: every string holding the model key, also spaced out or encoded, is replaced, so
 * the finding itself survives. `leaked` says that one was.
 */
export function scrub(value, key) {
  if (typeof key !== 'string' || key.length < 16) throw new Error('seats: no model key to scan for');
  const bytes = Buffer.from(key);
  const forms = [key, bytes.toString('base64').replace(/=+$/, ''), bytes.toString('base64url'), bytes.toString('hex'), [...key].reverse().join('')];
  let leaked = false;
  const holds = (s) => {
    const packed = s.replace(/\s+/g, '');
    return forms.some((f) => packed.includes(f));
  };
  const walk = (x) => {
    if (typeof x === 'string') {
      if (!holds(x)) return x;
      leaked = true;
      return '[removed]';
    }
    if (Array.isArray(x)) return x.map(walk);
    if (x === null || typeof x !== 'object') return x;
    return Object.fromEntries(Object.entries(x).map(([k, v]) => [walk(k), walk(v)]));
  };
  return { value: walk(value), leaked };
}
