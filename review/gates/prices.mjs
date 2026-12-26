// The model-free check of a pull request on the public price table. Pure: the trees are reached only through
// `read(sha, path)`, which gives the file text, `false` for a file that is not there and null when unreadable.
// Returns `{ result: 'pass' | 'fail' | 'hold' | 'unreadable', why: [] }`. A broken table fails; a dropped model or a
// big price move holds for the owner.

export const TABLE = 'prices.json';
/** The table drift is measured against. It moves only by a change here. */
export const ANCHOR = 'd1fba4efbaa33df66dc1c2baa7b1c3f05a34877c';
export const MAX_JUMP = 2; // one change, against the base
export const MAX_DRIFT = 4; // all changes together, against the anchor
export const MAX_ADDED = 0.2; // new models, as a share of the base table
export const MAX_PER_TOKEN = 0.001; // dollars, also for a model with nothing to compare with

const PRICES = ['input_cost_per_token', 'output_cost_per_token', 'cache_read_input_token_cost', 'cache_creation_input_token_cost'];
const isMap = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const apart = (a, b) => (a === b ? 1 : a > 0 && b > 0 ? Math.max(a, b) / Math.min(a, b) : Infinity);

/** A key written twice in one object, or null. `text` must already parse as JSON. */
function duplicateKey(text) {
  const open = [];
  let last = null;
  for (const [t] of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:]/g)) {
    if (t === '{' || t === '[') open.push(new Set());
    else if (t === '}' || t === ']') open.pop();
    else if (t === ':') {
      const key = JSON.parse(last);
      if (open.at(-1).has(key)) return key;
      open.at(-1).add(key);
    }
    last = t;
  }
  return null;
}

/** `{ table: Map }` of a table text, or `{ error }`. */
function load(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { error: 'does not parse' };
  }
  const twice = duplicateKey(text);
  if (twice !== null) return { error: `duplicate key ${twice}` };
  if (!isMap(value) || !Object.keys(value).length || !Object.values(value).every(isMap)) return { error: 'is not a table' };
  return { table: new Map(Object.entries(value)) };
}

function check({ changed, base, head, read, anchor }) {
  const unreadable = (why) => ({ result: 'unreadable', why: [why] });
  const fail = (...why) => ({ result: 'fail', why });
  if (!Array.isArray(changed) || !changed.length) return unreadable('no change list');
  const extra = changed.filter((p) => p !== TABLE);
  if (extra.length) return fail(`only ${TABLE} may change, also changed: ${extra.join(', ')}`);
  const text = read(head, TABLE);
  if (text === false) return fail(`${TABLE} is removed`);
  if (typeof text !== 'string') return unreadable('head table');
  const now = load(text);
  if (now.error) return fail(`${TABLE} ${now.error}`);
  const trusted = [base, anchor].map((sha) => {
    const t = read(sha, TABLE);
    return typeof t === 'string' ? load(t).table : undefined;
  });
  if (trusted.some((t) => !t)) return unreadable('base or anchor table');
  const [before, fixed] = trusted;

  const why = [];
  const held = [];
  for (const id of before.keys()) if (!now.table.has(id)) held.push(`${id}: dropped`);
  const added = [...now.table.keys()].filter((id) => !before.has(id)).length;
  if (added > before.size * MAX_ADDED) held.push(`${added} new models against ${before.size}`);
  for (const [id, entry] of now.table) {
    if (entry.mode !== 'chat' || Object.keys(entry).length !== PRICES.length + 1 || !PRICES.every((f) => Object.hasOwn(entry, f))) {
      why.push(`${id}: wrong fields`);
      continue;
    }
    for (const f of PRICES) {
      const x = entry[f];
      if (!Number.isFinite(x) || x < 0) why.push(`${id} ${f}: not a price`);
      else if (x > MAX_PER_TOKEN) why.push(`${id} ${f}: above the ceiling`);
      else if (before.has(id) && !(apart(x, before.get(id)[f]) <= MAX_JUMP)) held.push(`${id} ${f}: jump`);
      else if (fixed.has(id) && !(apart(x, fixed.get(id)[f]) <= MAX_DRIFT)) held.push(`${id} ${f}: drift`);
      else if (before.has(id) && !fixed.has(id) && x !== before.get(id)[f]) held.push(`${id} ${f}: not in the anchor`);
    }
  }
  if (why.length) return fail(...why, ...held);
  return { result: held.length ? 'hold' : 'pass', why: held };
}

export function prices({ anchor = ANCHOR, ...input }) {
  try {
    return check({ anchor, ...input });
  } catch {
    return { result: 'unreadable', why: ['the check did not finish'] };
  }
}
