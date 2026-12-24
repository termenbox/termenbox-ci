// The result of one sentinel run: one JSON line per run, enum and number fields only, so a log line, an agent's text or a
// secret can never reach the job that reads it. The writer refuses any field outside the shape; the reader treats a missing,
// malformed or stale result as "unknown", never as a pass.
export const JOURNEYS = ["j1", "j2", "j3"]; // install and pair, open a session, answer a prompt
export const CHANNELS = ["beta", "stable"];
export const KINDS = ["fresh", "standing"];
export const RESULTS = ["pass", "fail", "unknown"];
export const FRESH_FOR_MS = { standing: 15 * 60e3, fresh: 8 * 3600e3 };

const BUILD = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;
const KEYS = ["journey", "channel", "kind", "build", "result", "started", "ended", "rerun"];
const isMs = (n) => Number.isSafeInteger(n) && n > 0;

// Returns null when `r` is a valid result, otherwise the reason.
export function problem(r) {
  if (r === null || typeof r !== "object" || Array.isArray(r)) return "not an object";
  const keys = Object.keys(r);
  if (keys.length !== KEYS.length || !KEYS.every((k) => keys.includes(k))) return "fields differ from the shape";
  if (!JOURNEYS.includes(r.journey)) return "journey";
  if (!CHANNELS.includes(r.channel)) return "channel";
  if (!KINDS.includes(r.kind)) return "kind";
  if (typeof r.build !== "string" || !BUILD.test(r.build)) return "build";
  if (!RESULTS.includes(r.result)) return "result";
  if (!isMs(r.started) || !isMs(r.ended) || r.ended < r.started) return "times";
  if (typeof r.rerun !== "boolean") return "rerun";
  return null;
}

// One line, fields in a fixed order. Throws on anything outside the shape.
export function formatLine(r) {
  const why = problem(r);
  if (why) throw new Error(`sentinel result refused: ${why}`);
  return JSON.stringify(Object.fromEntries(KEYS.map((k) => [k, r[k]])));
}

// Valid results of a state file, in order; `skipped` counts the lines that were refused.
export function parseLines(text) {
  const results = [];
  let skipped = 0;
  for (const line of String(text).split("\n")) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { skipped++; continue; }
    if (problem(r)) skipped++; else results.push(r);
  }
  return { results, skipped };
}

// The reading for one journey, channel and kind: the newest result by `ended`, as "unknown" when none exists or it is older
// than its freshness. A reading after `now` (a clock that ran ahead) is "unknown" too. `build` narrows it to one build.
export function reading({ results, journey, channel, kind, now, build }) {
  const mine = results.filter((r) => r.journey === journey && r.channel === channel && r.kind === kind && (!build || r.build === build));
  if (!mine.length) return { result: "unknown", why: "missing" };
  const last = mine.reduce((a, b) => (b.ended >= a.ended ? b : a));
  if (last.ended > now) return { result: "unknown", why: "from the future", last };
  if (now - last.ended > FRESH_FOR_MS[kind]) return { result: "unknown", why: "stale", last };
  return { result: last.result, why: last.result === "pass" ? "fresh" : "reported", last };
}
