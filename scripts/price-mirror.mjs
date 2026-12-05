// The price mirror (termenbox-source decision 0195, plan status-line-forwarder 2.3): turns the two machine-readable
// price lists (LiteLLM, OpenRouter) into one file the server's `price_table::parse` reads unchanged, and a diff
// against the last published file. The normalising rules are a port of `price_table.rs`; keep them equal.
//
//   node scripts/price-mirror.mjs --litellm a.json --openrouter b.json [--prev last.json] --out prices.json --diff diff.md
//
// The output is LiteLLM-shaped (dollars per token, keyed by the normalised model id), so the server needs no new format.
import { readFileSync, writeFileSync } from 'node:fs';

const COPY_PREFIXES = ['anthropic.', 'us.', 'eu.', 'apac.', 'au.', 'jp.', 'global.', 'us-gov.', 'meta.', 'amazon.', 'mistral.', 'cohere.', 'ai21.', 'deepseek.', 'qwen.', 'openai.', 'writer.', 'moonshot.'];
export const MIN_MODELS = 10;
export const MAX_PRICE = 100_000;
/** An input or output price of one list more than this many times the other's is a unit mistake in one of them. */
export const MAX_RATIO = 10;
/** A new file with fewer models than this share of the last one is taken for a broken source. */
export const MIN_KEPT = 0.8;

const digits = (s) => s.length > 0 && /^[0-9]+$/.test(s);
const stripCopy = (id) => { const p = COPY_PREFIXES.find((p) => id.startsWith(p)); return p ? id.slice(p.length) : id; };

/** A model id the way a table and a lookup both write it (port of `price_table::normalise`). */
export function normalise(raw) {
  let id = raw.trim().toLowerCase();
  id = id.split('/').pop();
  id = id.split(/[:@]/)[0];
  const first = stripCopy(id);
  if (first !== id) id = stripCopy(first);
  for (;;) {
    const before = id.length;
    if (id.endsWith('-latest')) id = id.slice(0, -7);
    const v = id.lastIndexOf('-v');
    if (v >= 0 && digits(id.slice(v + 2))) id = id.slice(0, v);
    const d = id.lastIndexOf('-');
    if (d >= 0 && id.length - d - 1 === 8 && digits(id.slice(d + 1))) id = id.slice(0, d);
    const m = id.match(/^(.*)-(\d{4})-(\d{2})-(\d{2})$/);
    if (m) id = m[1];
    if (id.length === before) break;
  }
  return id.replaceAll('.', '-');
}

/** Dollars per million, or undefined for a value that is not a plausible price. */
function perMillion(perToken) {
  const m = perToken * 1e6;
  return Number.isFinite(m) && m >= 0 && m <= MAX_PRICE ? Math.round(m * 1e6) / 1e6 : undefined;
}
const num = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : undefined);

/** `{id: {input, output, cache_read, cache_write}}` in dollars per million tokens. */
export function parseLitellm(o) {
  const out = new Map();
  const keys = Object.keys(o).sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
  for (const k of keys) {
    if (k === 'sample_spec' || k.includes('/') || COPY_PREFIXES.some((p) => k.startsWith(p))) continue;
    const e = o[k];
    if (!e || typeof e !== 'object') continue;
    if (typeof e.mode === 'string' && !['chat', 'responses', 'completion'].includes(e.mode)) continue;
    const input = perMillion(num(e.input_cost_per_token));
    const output = perMillion(num(e.output_cost_per_token));
    if (input === undefined || output === undefined) continue;
    const id = normalise(k);
    if (!out.has(id)) out.set(id, { input, output, cache_read: perMillion(num(e.cache_read_input_token_cost)) ?? 0, cache_write: perMillion(num(e.cache_creation_input_token_cost)) ?? 0 });
  }
  return out;
}

export function parseOpenrouter(v) {
  const rows = (v.data ?? []).filter((m) => typeof m?.id === 'string' && m.pricing && !m.id.includes(':'));
  rows.sort((a, b) => a.id.length - b.id.length || (a.id < b.id ? -1 : 1));
  const out = new Map();
  for (const m of rows) {
    const p = m.pricing;
    const input = perMillion(num(p.prompt));
    const output = perMillion(num(p.completion));
    if (input === undefined || output === undefined) continue;
    const id = normalise(m.id);
    if (!out.has(id)) out.set(id, { input, output, cache_read: perMillion(num(p.input_cache_read)) ?? 0, cache_write: perMillion(num(p.input_cache_write)) ?? 0 });
  }
  return out;
}

const apart = (a, b) => (a === b ? 1 : a === 0 || b === 0 ? Infinity : Math.max(a, b) / Math.min(a, b));

/** One table from both lists. A model in both is taken from LiteLLM when its input and output prices are within
 *  `MAX_RATIO` of OpenRouter's, and dropped (and named in `dropped`) when not; a model in one list is taken as it is. */
export function crossCheck(litellm, openrouter) {
  const table = new Map();
  const dropped = [];
  for (const [id, p] of litellm) {
    const q = openrouter.get(id);
    if (q && (apart(p.input, q.input) > MAX_RATIO || apart(p.output, q.output) > MAX_RATIO)) { dropped.push({ id, litellm: p, openrouter: q }); continue; }
    table.set(id, p);
  }
  for (const [id, q] of openrouter) if (!litellm.has(id)) table.set(id, q);
  return { table, dropped };
}

/** The file the server reads: LiteLLM-shaped, dollars per token, keys sorted so a rerun with the same input is the same bytes. */
export function emit(table) {
  const o = {};
  for (const id of [...table.keys()].sort()) {
    const p = table.get(id);
    o[id] = { mode: 'chat', input_cost_per_token: p.input / 1e6, output_cost_per_token: p.output / 1e6, cache_read_input_token_cost: p.cache_read / 1e6, cache_creation_input_token_cost: p.cache_write / 1e6 };
  }
  return JSON.stringify(o, null, 1) + '\n';
}

/** The review text: what was added, removed, changed, and what the cross-check dropped. `prev` is a parsed earlier file or undefined. */
export function diff(prev, table, dropped) {
  const before = prev ? parseLitellm(prev) : new Map();
  const added = [], removed = [], changed = [];
  for (const [id, p] of table) {
    const b = before.get(id);
    if (!b) added.push(id);
    else if (['input', 'output', 'cache_read', 'cache_write'].some((f) => Math.abs(b[f] - p[f]) > 1e-9)) changed.push(`${id}: in ${b.input} -> ${p.input}, out ${b.output} -> ${p.output}, read ${b.cache_read} -> ${p.cache_read}, write ${b.cache_write} -> ${p.cache_write} (USD per million)`);
  }
  for (const id of before.keys()) if (!table.has(id)) removed.push(id);
  const list = (t, xs) => (xs.length ? `### ${t} (${xs.length})\n${xs.map((x) => `- ${x}`).join('\n')}\n\n` : '');
  const drops = dropped.map((d) => `${d.id}: LiteLLM in ${d.litellm.input} out ${d.litellm.output}, OpenRouter in ${d.openrouter.input} out ${d.openrouter.output}`);
  return `## Price mirror diff: ${table.size} models (was ${before.size})\n\n` + list('Changed', changed) + list('Added', added) + list('Removed', removed) + list(`Dropped by the cross-check (more than ${MAX_RATIO}x apart)`, drops) + (changed.length + added.length + removed.length + drops.length ? '' : 'No change.\n');
}

/** Throws when the result must not be published: too few models, or far fewer than the last file had. */
export function guard(table, prev) {
  if (table.size < MIN_MODELS) throw new Error(`only ${table.size} models; not publishing`);
  const was = prev ? parseLitellm(prev).size : 0;
  if (was && table.size < was * MIN_KEPT) throw new Error(`${table.size} models against ${was} in the last file; not publishing`);
}

function main(argv) {
  const a = Object.fromEntries(argv.slice(2).reduce((r, x, i, all) => (x.startsWith('--') ? [...r, [x.slice(2), all[i + 1]]] : r), []));
  for (const k of ['litellm', 'openrouter', 'out', 'diff']) if (!a[k]) throw new Error(`--${k} is required`);
  const read = (f) => JSON.parse(readFileSync(f, 'utf8'));
  const prev = a.prev ? read(a.prev) : undefined;
  const { table, dropped } = crossCheck(parseLitellm(read(a.litellm)), parseOpenrouter(read(a.openrouter)));
  guard(table, prev);
  writeFileSync(a.out, emit(table));
  writeFileSync(a.diff, diff(prev, table, dropped));
  console.log(`price-mirror: ${table.size} models, ${dropped.length} dropped by the cross-check`);
}
if (import.meta.url === `file://${process.argv[1]}`) main(process.argv);
