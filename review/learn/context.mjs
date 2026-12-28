// The context map: when these paths change, the finder is also given those files. It is data of the source's trusted
// base, `{ "entries": [{ "when": [path], "read": [file] }] }`; a path ending in `/` stands for all below it. The head's
// copy is never read.

import { track } from '../records.mjs';

export const MAP = '.github/review-context.json';
const MAX_CHARS = 100_000;

const strings = (x) => Array.isArray(x) && x.every((s) => typeof s === 'string' && s !== '');

/** Whether one of `changed` is one of `paths`, or lies below one that ends in a slash. */
export const matches = (paths, changed) => paths.some((when) => changed.some((p) => (when.endsWith('/') ? p.startsWith(when) : p === when)));

/** The files the map `text` asks for when `changed` change; none without a map. A map that cannot be used throws. */
export function mapped(text, changed) {
  if (text === null || text === undefined) return [];
  const { entries } = JSON.parse(text);
  if (!Array.isArray(entries) || !entries.every((e) => strings(e?.when) && strings(e?.read))) throw new Error('context: the map cannot be used');
  return [...new Set(entries.filter((e) => matches(e.when, changed)).flatMap((e) => e.read))];
}

/**
 * The head's copy of each of `paths`, whole or named as not included. An included one is read through the seat's
 * `reader` and added to `calls`, so it counts as received; `probe` is a reader of its own, to look first.
 */
export function readContext({ reader, probe, calls, paths }) {
  let size = 0;
  return paths.map((path) => {
    const input = { side: 'head', path };
    const r = probe.run('read_file', input);
    // a cut read ends in a note, so it is longer than the limit
    if (r.is_error || size + r.content.length > MAX_CHARS) return { path, note: 'not included' };
    size += r.content.length;
    return { path, text: track(reader.run, calls)('read_file', input).content };
  });
}
