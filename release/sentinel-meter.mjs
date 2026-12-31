// Meter reader for the sentinel result lines: per journey, channel and kind, how many of the expected scheduled runs were
// recorded, how many of those passed, how old the last pass is and what the newest result says. A source that cannot be read,
// is stale or was cut off gives "unknown", never a pass. Output is enums, numbers and fixed names only: no line of the source is ever printed.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseWindow } from "./meters.mjs";
import { CHANNELS, JOURNEYS, KINDS, parseLines, reading } from "./sentinel-result.mjs";

const NAMES = { j1: "install-and-pair", j2: "open-a-session", j3: "answer-a-prompt" };
const EVERY_MS = { standing: 5 * 60e3, fresh: 6 * 3600e3 };
const DEFAULT_STATE = "release/sentinel-state.jsonl";
const NO_READING = ["missing", "stale", "from the future"];
const USAGE = "usage: sentinel-meter.mjs [--file <state file>] [--window 24h|14d] [--report] [--json]";

// `source` is ok, missing, unreadable, empty or malformed (no line was accepted). `at` maps each accepted result to its line
// number and `lastRefused` is the number of the last refused line, -1 when there is none.
export function readSource(path) {
  const at = new Map();
  const results = [];
  let skipped = 0;
  let lastRefused = -1;
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    return { source: e.code === "ENOENT" ? "missing" : "unreadable", results, skipped, at, lastRefused };
  }
  text.split("\n").forEach((line, n) => {
    const one = parseLines(line);
    if (one.skipped) {
      skipped++;
      lastRefused = n;
    }
    for (const r of one.results) {
      at.set(r, n);
      results.push(r);
    }
  });
  const source = results.length ? "ok" : skipped ? "malformed" : "empty";
  return { source, results, skipped, at, lastRefused };
}

// A rerun stands for the run before it only if it has an outcome, is not dated after now, started within one interval of that
// run, and that run is not itself a rerun. Anything else is a run of its own, so an earlier fail stays.
function replaces(r, before, now) {
  const gap = r.started - before.started;
  return r.rerun && !before.rerun && r.result !== "unknown" && r.ended <= now && gap >= 0 && gap <= EVERY_MS[r.kind];
}

// One entry per scheduled run, in file order. `scheduled` stays the start of the first attempt.
function scheduledRuns(results, now) {
  const runs = [];
  const latest = new Map();
  for (const r of results) {
    const key = `${r.journey} ${r.channel} ${r.kind}`;
    const i = latest.get(key);
    if (i !== undefined && replaces(r, runs[i], now)) runs[i] = { ...r, scheduled: runs[i].scheduled };
    else latest.set(key, runs.push({ ...r, scheduled: r.started }) - 1);
  }
  return runs;
}

// Schedule slots of the window, counted back from now, that hold at least one of the runs.
function slots(runs, kind, now, windowMs) {
  const of = windowMs / EVERY_MS[kind];
  const held = new Set(runs.map((r) => Math.floor((now - r.scheduled) / EVERY_MS[kind])).filter((n) => n < of));
  return held.size;
}

// Rounded down, so a share short of 1 is never shown as 1.
const share = (n, of) => Math.floor((n * 1000) / of) / 1000;

export function meter({ source, results, skipped, at, lastRefused, now, windowMs }) {
  const runs = scheduledRuns(results, now).filter((r) => r.ended <= now && r.ended >= now - windowMs);
  const rows = [];
  for (const journey of JOURNEYS) {
    for (const channel of CHANNELS) {
      for (const kind of KINDS) {
        const recorded = runs.filter((r) => r.journey === journey && r.channel === channel && r.kind === kind && r.result !== "unknown");
        const passes = recorded.filter((r) => r.result === "pass");
        const current = reading({ results, journey, channel, kind, now });
        // A refused line after the newest accepted one may be the newer result of this row.
        const cutOff = current.last !== undefined && lastRefused > at.get(current.last);
        const known = !cutOff && !NO_READING.includes(current.why);
        rows.push({
          journey,
          name: NAMES[journey],
          rule: `func.journey.${NAMES[journey]}`,
          channel,
          kind,
          recordedShare: known ? Math.min(1, share(slots(recorded, kind, now, windowMs), windowMs / EVERY_MS[kind])) : "unknown",
          passShare: known && recorded.length ? share(passes.length, recorded.length) : "unknown",
          lastPassAgeS: known && passes.length ? Math.floor((now - Math.max(...passes.map((r) => r.ended))) / 1000) : "unknown",
          verdict: cutOff ? "unknown" : current.result,
        });
      }
    }
  }
  return { source, refused: skipped, windowHours: windowMs / 3600e3, rows };
}

const COLUMNS = [["journey", "journey"], ["name", "name"], ["channel", "channel"], ["kind", "kind"], ["recorded_share", "recordedShare"], ["pass_share", "passShare"], ["last_pass_age_s", "lastPassAgeS"], ["verdict", "verdict"]];

const head = (m) => `sentinel source=${m.source} refused=${m.refused} window_h=${m.windowHours}`;

export function format(m) {
  return [head(m), ...m.rows.map((r) => `sentinel ${COLUMNS.map(([title, key]) => `${title}=${r[key]}`).join(" ")}`)].join("\n");
}

export function table(m) {
  const cells = [COLUMNS.map(([title]) => title), ...m.rows.map((r) => COLUMNS.map(([, key]) => String(r[key])))];
  const widths = COLUMNS.map((_, i) => Math.max(...cells.map((c) => c[i].length)));
  return [head(m), ...cells.map((c) => c.map((v, i) => v.padEnd(widths[i])).join("  ").trimEnd())].join("\n");
}

// Throws on any argument it does not know; the message is never built from the argument.
function parseArgs(args) {
  const o = { window: "24h", report: false, json: false };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--report") o.report = true;
    else if (args[i] === "--json") o.json = true;
    else if ((args[i] === "--file" || args[i] === "--window") && args[i + 1]) o[args[i].slice(2)] = args[++i];
    else throw new Error(USAGE);
  }
  const windowMs = parseWindow(o.window);
  if (!Number.isSafeInteger(windowMs)) throw new Error(USAGE);
  return { ...o, windowMs };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let o;
  try {
    o = parseArgs(process.argv.slice(2));
  } catch {
    console.error(USAGE);
    process.exit(2);
  }
  const m = meter({ ...readSource(o.file || process.env.SENTINEL_STATE || DEFAULT_STATE), now: Date.now(), windowMs: o.windowMs });
  console.log(o.json ? JSON.stringify(m) : o.report ? table(m) : format(m));
}
