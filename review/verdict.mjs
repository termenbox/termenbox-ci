// The verdict core of the pull request review harness. Pure: the trees
// are reached only through `read(sha, path)`: the file text, `false` for a file removed (a renamed one is not), null
// when unreadable. No model output sets a verdict; everything
// unreadable, missing or malformed ends away from `pass`.

export const VERDICTS = ['pass', 'block', 'hold', 'no-verdict'];
const SEVERITIES = ['important', 'nit'];
const MARKS = ['confirmed', 'refuted', 'unsure', 'fixed'];

const str = (x) => typeof x === 'string' && x.trim() !== '';
const serious = (f) => f.severity === 'important' || f.security === true;

/** The structured answers asked of the two seats. */
const PLACE = { file: { type: 'string' }, line: { type: 'integer' }, base: { type: 'boolean' } };
const object = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
const list = (name, item) => object({ [name]: { type: 'array', items: item } }, [name]);
const WEIGHT = { severity: { type: 'string', enum: SEVERITIES }, security: { type: 'boolean' } };
export const FINDINGS_SCHEMA = list('findings', object({ ...WEIGHT, ...PLACE, failure: { type: 'string' }, missing: { type: 'string' }, intent: { type: 'string' } }, ['severity', 'security']));
const ANSWER = object({ id: { type: 'string' }, mark: { type: 'string', enum: MARKS }, ...WEIGHT, cite: object(PLACE, ['file', 'line']) }, ['id', 'mark']);
const ITEM = object({ item: { type: 'string' }, state: { type: 'string', enum: ['met', 'unmet', 'unverified'] }, evidence: { type: 'string' } }, ['item', 'state']);
export const ANSWERS_SCHEMA = object({ answers: { type: 'array', items: ANSWER }, items: { type: 'array', items: ITEM } }, ['answers', 'items']);

/** The cited line at `sha`, trimmed; null when the place does not exist. */
function cited(read, sha, file, line) {
  if (!str(file) || !Number.isInteger(line) || line < 1) return null;
  const text = read(sha, file);
  if (typeof text !== 'string') return null;
  const l = text.split('\n')[line - 1];
  return l === undefined ? null : l.trim();
}

const KEY = /sk-ant-[A-Za-z0-9_-]{8,}/g;
/** A string shaped like a model key replaced; what is stored went through this, so it is compared through it too. */
export const redact = (text) => text.replace(KEY, '[removed]');

// blank and comment-only lines: adding one next to the cited code changes nothing
const NOISE = /^(\/\/|#(\s|$)|\/\*(?!.*\*\/.*\S)|\{\/\*.*\*\/\}$|\*\/$|\*(\s(?!.*\*\/.*\S)|$)|<!--|--\s|$)/;
const trimmed = (text) => text.split('\n').map((l) => l.trim());

/** The next code line from `i` in the direction `step`, or null at the end of the file. */
function near(lines, i, step) {
  for (let j = i + step; j >= 0 && j < lines.length; j += step) if (!NOISE.test(lines[j])) return lines[j];
  return null;
}

/** The cited line with its code neighbours, so that a repeated line or a lone brace is told apart. */
function around(read, sha, file, line) {
  const lines = trimmed(read(sha, file));
  return [near(lines, line - 1, -1), lines[line - 1], near(lines, line - 1, 1)];
}

const holds = (text, [before, at, after]) => {
  const lines = trimmed(text);
  return lines.some((l, i) => l === at && (before === null || near(lines, i, -1) === before) && (after === null || near(lines, i, 1) === after));
};

/**
 * A finding the finder raised, checked at the head that raised it. `intentText` is the intent recorded on the base
 * branch, which a quoted intent must come from. `valid: false` findings are kept when serious.
 */
export function raise(f, { head, base, read, intentText }) {
  // an unknown severity is read as serious
  const out = { ...f, severity: SEVERITIES.includes(f.severity) ? f.severity : 'important', security: f.security !== undefined && f.security !== false, raisedAt: head, mark: 'unanswered' };
  const at = f.base === true ? base : head;
  const placed = cited(read, at, f.file, f.line) !== null && str(f.failure);
  const absent = str(f.missing) && str(f.intent) && str(intentText) && intentText.includes(f.intent);
  out.valid = placed || absent;
  if (placed) out.code = around(read, at, f.file, f.line);
  return out;
}

/** Whether a later head shows the cited code gone. Unreadable is not gone. Never asked about removed code. */
function changedSince(f, { head, base, read }) {
  if (head === f.raisedAt) return false;
  if (f.code === undefined) return true; // missing behaviour: the referee's head citation is the evidence
  const now = read(head, f.file);
  if (now === false) return true;
  if (typeof now !== 'string') return false;
  return !holds(redact(now), f.code.map((l) => l && redact(l)));
}

/** An entry as `judge` wrote it; anything else means the store is damaged. */
const isStored = (f) => !!f && str(f.id) && SEVERITIES.includes(f.severity) && typeof f.security === 'boolean' && typeof f.valid === 'boolean' && str(f.raisedAt) && (!f.valid || (Array.isArray(f.code) && f.code.length === 3) || str(f.missing));

/** Whether the stored open set cannot be trusted: not a list, a bad entry, or one id twice. */
export const damaged = (open) => !Array.isArray(open) || !open.every(isStored) || new Set(open.map((f) => f.id)).size < open.length;

/**
 * One head's findings and referee answers applied to the open set. `open` is the stored set (not mutated), `findings` the
 * finder's (ids assigned by the harness), `answers` `[{ id, mark, severity?, security?, cite?: { file, line, base? } }]`.
 * Returns `{ open, nits, closed, unreadable, malformed }`. With an unreadable store (or one bad entry in it) this head's
 * findings are still judged, so a security finding is routed, and the store must not be written. `malformed` says that
 * the finder's or the referee's answer was not a list.
 */
export function judge({ open, findings, answers, head, base, read, intentText }) {
  const stored = Array.isArray(open) ? open : [];
  const entries = stored.filter(isStored);
  const unreadable = damaged(open);
  const all = new Map();
  for (const f of entries) {
    let id = f.id;
    while (all.has(id)) id = `${id}+`;
    all.set(id, { ...f, id });
  }
  const malformed = !Array.isArray(findings) || !Array.isArray(answers);
  const raised = Array.isArray(findings) ? findings : [];
  for (const [n, f] of raised.entries()) {
    const r = raise(f ?? {}, { head, base, read, intentText });
    let id = str(r.id) ? r.id : `${head}-${n}`;
    const old = all.get(id);
    // the same finding again only strengthens: it never resets a mark or lowers a severity
    if (old && ['file', 'line', 'base', 'failure', 'missing'].every((k) => old[k] === r[k])) {
      if (r.severity === 'important') old.severity = 'important';
      if (r.security) old.security = true;
      continue;
    }
    while (all.has(id)) id = `${id}+`; // one id for two findings would let one close the other
    all.set(id, { ...r, id });
  }
  const byId = new Map();
  // two answers for one id decide nothing
  for (const a of Array.isArray(answers) ? answers : []) {
    const first = byId.get(a?.id);
    // what either of them raises stays raised
    byId.set(a?.id, first ? { id: a?.id, mark: 'unsure', security: first.security === true || a?.security === true, severity: [first.severity, a?.severity].includes('important') ? 'important' : 'nit' } : a);
  }
  const out = { open: [], nits: [], closed: [], unreadable, malformed };
  for (const f of all.values()) {
    const a = byId.get(f.id);
    if (a) {
      if (a.severity === 'important') f.severity = 'important';
      if (a.security === true) f.security = true;
      const c = a.cite;
      const real = !!c && cited(read, c.base === true ? base : head, c.file, c.line) !== null;
      // a finding that failed validation is only ever cleared by the owner
      let mark = f.valid && MARKS.includes(a.mark) ? a.mark : 'unsure';
      if (mark !== 'unsure' && !real) mark = 'unsure';
      if (mark === 'fixed') {
        // text cannot tell that removed code is back, so only the owner clears such a finding
        if (!f.security && f.base !== true && c.base !== true && changedSince(f, { head, base, read })) { out.closed.push({ id: f.id, how: 'fixed', head }); continue; }
      } else if (mark === 'refuted') {
        if (!f.confirmed && !f.security) { out.closed.push({ id: f.id, how: 'refuted', head }); continue; }
        f.mark = f.confirmed ? 'confirmed' : 'refuted';
      } else {
        if (mark === 'confirmed') f.confirmed = true;
        f.mark = f.confirmed ? 'confirmed' : mark;
      }
    }
    if (serious(f)) out.open.push(f);
    else if (f.valid) out.nits.push(f); // an invalid nit is discarded
  }
  return out;
}

/** The owner's attested word closes what is open at that head; the next head is reviewed in full. */
export function clear(open, { head, attestation }) {
  if (!Array.isArray(open) || !str(head) || !str(attestation)) throw new Error('clear: needs a readable store, a head and an attestation');
  return { open: [], closed: open.map((f) => ({ id: f.id, how: 'owner', head, attestation })) };
}

/** Why a required finder pass or the referee does not count, or null. */
function seatGap(seats, changed, passes) {
  if (!Array.isArray(seats) || !Array.isArray(changed)) return 'unreadable';
  const finders = seats.filter((s) => s?.seat === 'finder');
  if (!Number.isInteger(passes) || passes < 1 || finders.length < passes) return 'finder-missing';
  for (const s of finders) {
    if (s.ok !== true) return 'finder-failed';
    if (!Array.isArray(s.covered) || changed.some((p) => !s.covered.includes(p))) return 'finder-coverage';
  }
  const ref = seats.filter((s) => s?.seat === 'referee');
  return ref.length && ref.every((s) => s.ok === true) ? null : 'referee-failed';
}

/**
 * The verdict of one head, by the first rule that applies. `models: false` is a head no model reviews: its open findings
 * and gates still count, and `skipped` says why when the profile has no gate either. `gates` is
 * `{ name: 'pass' | 'fail' | 'hold' | ... }`, `wanted` the gate names the profile expects. `asked` names the acceptance items
 * given to the referee (empty when there is no recorded intent); one it did not answer holds the head.
 */
/** The stored last review, when its verdict may stand for another head: it has one and says what it was given. */
export const carriable = (last) => ['pass', 'block', 'hold'].includes(last?.verdict) && [last.carry?.patch, last.carry?.intent, last.carry?.inputs].every((x) => typeof x === 'string');

export function verdict({ open, unreadable, gates = {}, wanted, models, skipped, seats, changed, passes = 1, items = [], asked, malformed }) {
  const readable = Array.isArray(open);
  if (readable && open.some((f) => f.security)) return { verdict: 'hold', why: 'security' };
  if (Object.values(gates).includes('fail')) return { verdict: 'block', why: 'gate' };
  if (!readable || unreadable) return { verdict: 'no-verdict', why: 'open-findings-unreadable' };
  if (!Array.isArray(wanted) || wanted.some((g) => !['pass', 'hold'].includes(gates[g])) || Object.values(gates).some((v) => !['pass', 'hold'].includes(v))) return { verdict: 'no-verdict', why: 'gate-missing' };
  if (malformed || (models !== false && malformed !== false)) return { verdict: 'no-verdict', why: 'answer-malformed' };
  if (models === false) {
    if (!wanted.length && !['docs-only', 'hard-stop'].includes(skipped)) return { verdict: 'no-verdict', why: 'nothing-checked' };
  } else {
    if (!Array.isArray(changed) || !changed.length) return { verdict: 'no-verdict', why: 'no-diff' };
    const gap = seatGap(seats, changed, passes);
    if (gap) return { verdict: 'no-verdict', why: gap };
  }
  if (!Array.isArray(items) || (models !== false && !Array.isArray(asked))) return { verdict: 'no-verdict', why: 'items-unreadable' };
  // an unmet item is the referee's word alone, so it holds below; missing behaviour blocks as a finding the referee confirmed
  if (open.some((f) => f.mark === 'confirmed' && f.valid)) return { verdict: 'block', why: 'finding' };
  if (Object.values(gates).includes('hold')) return { verdict: 'hold', why: 'gate' };
  const unproven = (i) => !(i.state === 'met' && str(i.evidence));
  const unanswered = (asked ?? []).some((name) => !items.some((i) => i.item === name));
  if (open.length || items.some(unproven) || unanswered) return { verdict: 'hold', why: 'unsure' };
  return { verdict: 'pass', why: 'clean' };
}

/**
 * What a verdict does. Records have the shape the source side reads, one per finder pass. While advisory nothing reaches the
 * flow; a security finding still raises the owner's card. `ledger` is the one value recorded for the head, null for
 * `no-verdict` until the harness gives up (`NONE`).
 */
export function effects({ verdict: v }, { open, nits = [], items = [], gates = {}, models, passes = 1, advisory = true, gaveUp = false }) {
  const securityCard = Array.isArray(open) && open.some((f) => f.security);
  const findings = [
    ...(Array.isArray(open) ? open : []).map((f) => ({ severity: 'important', security: f.security, id: f.id })),
    ...items.filter((i) => i.state === 'unmet').map((i) => ({ severity: 'important', security: false, item: i.item })),
    ...Object.entries(gates).filter(([, r]) => r === 'fail' || r === 'hold').map(([gate]) => ({ severity: 'important', security: false, gate })),
    ...nits.map((f) => ({ severity: 'nit', security: false, id: f.id })),
  ];
  const word = { pass: nits.length ? 'NOTES' : 'PASS', block: 'BLOCK', hold: 'HOLD' }[v];
  const ledger = word ?? (gaveUp ? 'NONE' : null);
  // a head no model reviews passes by needing no record at all
  const silent = advisory || !word || (models === false && v === 'pass');
  return { records: silent ? [] : Array.from({ length: passes }, () => ({ verdict: word, findings })), securityCard, ledger };
}
