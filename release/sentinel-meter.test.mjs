import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatLine } from "./sentinel-result.mjs";
import { meter, readSource, table } from "./sentinel-meter.mjs";

const NOW = 1_800_000_000_000;
const MIN = 60e3;
const H = 3600e3;
const DAY = 24 * H;
const SCRIPT = fileURLToPath(new URL("./sentinel-meter.mjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "sentinel-meter-"));
const ok = (ago, o = {}) => ({ journey: "j1", channel: "beta", kind: "standing", build: "0.2.5-beta.1", result: "pass", started: NOW - ago - 1000, ended: NOW - ago, rerun: false, ...o });
let files = 0;
const file = (text) => { const p = join(dir, `state-${files++}`); writeFileSync(p, text); return p; };
const lines = (...rs) => file(rs.map(formatLine).join("\n") + "\n");
const read = (path, windowMs = DAY) => meter({ ...readSource(path), now: NOW, windowMs });
const row = (m, journey = "j1", channel = "beta", kind = "standing") => m.rows.find((r) => r.journey === journey && r.channel === channel && r.kind === kind);

test("every journey, channel and kind has a row with its name", () => {
  const m = read(lines(ok(MIN)));
  assert.equal(m.rows.length, 12);
  assert.deepEqual([...new Set(m.rows.map((r) => `${r.journey} ${r.name}`))], ["j1 install-and-pair", "j2 open-a-session", "j3 answer-a-prompt"]);
  assert.deepEqual([...new Set(m.rows.map((r) => r.channel))], ["beta", "stable"]);
});

test("shares and the last pass age over the window", () => {
  const m = read(lines(ok(20 * MIN), ok(10 * MIN), ok(5 * MIN, { result: "fail" })), H);
  assert.equal(m.source, "ok");
  assert.deepEqual([row(m).recordedShare, row(m).passShare, row(m).lastPassAgeS, row(m).verdict], [0.25, 0.666, 600, "fail"]);
});

test("a fresh run is expected once per 6 hours and the recorded share never passes 1", () => {
  const fresh = (ago) => ok(ago, { kind: "fresh" });
  assert.equal(row(read(lines(fresh(H))), "j1", "beta", "fresh").recordedShare, 0.25);
  assert.equal(row(read(lines(...[1, 7, 13, 19, 23].map((n) => fresh(n * H)))), "j1", "beta", "fresh").recordedShare, 1);
});

test("an unknown result is not a recorded run", () => {
  const r = row(read(lines(ok(MIN, { result: "unknown" })), H));
  assert.deepEqual([r.recordedShare, r.passShare, r.lastPassAgeS, r.verdict], [0, "unknown", "unknown", "unknown"]);
});

test("a rerun is the same scheduled run and gives its outcome", () => {
  const m = read(lines(ok(10 * MIN, { result: "fail" }), ok(9 * MIN, { rerun: true }), ok(4 * MIN, { result: "fail" })), H);
  assert.equal(row(m).recordedShare, 0.166);
  assert.equal(row(m).passShare, 0.5);
});

test("a rerun joins the line of its own journey, channel and kind", () => {
  const m = read(lines(ok(10 * MIN, { result: "fail" }), ok(9 * MIN, { journey: "j2" }), ok(8 * MIN, { rerun: true })), H);
  assert.equal(row(m).passShare, 1);
  assert.equal(row(m).recordedShare, 0.083);
  assert.equal(row(m, "j2").passShare, 1);
});

test("a stale reading is unknown", () => {
  const r = row(read(lines(ok(16 * MIN))));
  assert.deepEqual([r.recordedShare, r.passShare, r.lastPassAgeS, r.verdict], ["unknown", "unknown", "unknown", "unknown"]);
});

test("an empty window has no pass share and no last pass age", () => {
  const r = row(read(lines(ok(2 * H, { kind: "fresh" })), H), "j1", "beta", "fresh");
  assert.deepEqual([r.recordedShare, r.passShare, r.lastPassAgeS, r.verdict], [0, "unknown", "unknown", "pass"]);
});

test("a line from the future is not counted", () => {
  const r = row(read(lines(ok(-MIN))));
  assert.deepEqual([r.recordedShare, r.passShare, r.verdict], ["unknown", "unknown", "unknown"]);
});

test("a missing, unreadable, empty or malformed source reads unknown", () => {
  for (const [path, source, refused] of [[join(dir, "absent"), "missing", 0], [dir, "unreadable", 0], [file("\n"), "empty", 0], [file("secret words\n{}\n"), "malformed", 2]]) {
    const m = read(path);
    assert.deepEqual([m.source, m.refused], [source, refused]);
    for (const r of m.rows) assert.deepEqual([r.recordedShare, r.passShare, r.lastPassAgeS, r.verdict], ["unknown", "unknown", "unknown", "unknown"]);
  }
});

test("a malformed line is counted and its content never printed", () => {
  const path = file(`${formatLine(ok(MIN))}\nsecret words\n`);
  const m = read(path);
  assert.equal(m.refused, 1);
  assert.equal(row(m).verdict, "unknown");
  for (const flags of [[], ["--report"], ["--json"]]) {
    const out = execFileSync(process.execPath, [SCRIPT, "--file", path, ...flags], { encoding: "utf8" });
    assert.equal(out.includes("secret"), false);
    for (const word of ["beta", "stable", "install-and-pair", "refused"]) assert.ok(out.includes(word), `${flags} ${word}`);
  }
});

test("the table has a header and a line per row", () => {
  const out = table(read(lines(ok(MIN)))).split("\n");
  assert.match(out[1], /^journey +name +channel +kind +recorded_share +pass_share +last_pass_age_s +verdict$/);
  assert.equal(out.length, 14);
});

test("an unknown reading exits 0, bad arguments do not and are not echoed", () => {
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
  const none = run("--file", join(dir, "absent"), "--window", "14d", "--json");
  assert.equal(none.status, 0);
  assert.equal(JSON.parse(none.stdout).source, "missing");
  const path = join(dir, "absent");
  for (const args of [["--file"], ["--file", path, "--window", "secret"], ["--file", path, "--window", "0h"], ["--file", path, "--window"], ["--file", path, "secret"]]) {
    const r = run(...args);
    assert.equal(r.status, 2, args.join(" "));
    assert.equal((r.stdout + r.stderr).includes("secret"), false);
  }
});

const fail = (ago, o = {}) => ok(ago, { result: "fail", ...o });
const again = (ago, o = {}) => ok(ago, { rerun: true, ...o });

test("a rerun only replaces a run it can answer for, otherwise the fail stays", () => {
  const cases = {
    "unknown result": [[fail(10 * MIN), again(9 * MIN, { result: "unknown" })], 0],
    "dated after now": [[fail(MIN), again(-MIN)], "unknown"],
    "started too late": [[fail(20 * MIN), again(10 * MIN)], 0.5],
    "started before the run": [[fail(8 * MIN), again(10 * MIN)], 0.5],
    "second rerun": [[fail(10 * MIN), again(9 * MIN, { result: "fail" }), again(8 * MIN)], 0.5],
    "rerun of a rerun with no first run": [[again(9 * MIN, { result: "fail" }), again(8 * MIN)], 0.5],
  };
  for (const [name, [rs, passShare]] of Object.entries(cases)) assert.equal(row(read(lines(...rs), H)).passShare, passShare, name);
  assert.equal(row(read(lines(again(MIN)), H)).passShare, 1, "no earlier run");
});

test("a row with a stale, missing or future reading shows no shares", () => {
  for (const [name, r] of [["stale", ok(16 * MIN)], ["missing", ok(MIN, { journey: "j2" })], ["future", ok(-MIN)]]) {
    const got = row(read(lines(ok(20 * MIN, name === "missing" ? { journey: "j2" } : {}), r), H));
    assert.deepEqual([got.recordedShare, got.passShare, got.lastPassAgeS, got.verdict], ["unknown", "unknown", "unknown", "unknown"], name);
  }
});

test("a refused line after a row's newest line makes its verdict unknown, an older one does not", () => {
  const good = formatLine(ok(5 * MIN));
  const later = formatLine(ok(MIN, { journey: "j2" }));
  const cut = read(file(`${good}\n${later.slice(0, 40)}`));
  assert.equal(row(cut).verdict, "unknown");
  assert.deepEqual([row(cut).recordedShare, row(cut).passShare, row(cut).lastPassAgeS], ["unknown", "unknown", "unknown"]);
  const mixed = read(file(`${good}\nbroken\n${later}\n`));
  assert.equal(row(mixed).verdict, "unknown");
  assert.equal(row(mixed, "j2").verdict, "pass");
  assert.equal(row(read(file(`broken\n${good}\n`))).verdict, "pass");
});

test("lines clustered in one schedule slot count once", () => {
  assert.equal(row(read(lines(...[1, 2, 3, 4].map(() => ok(MIN))), H)).recordedShare, 0.083);
  assert.equal(row(read(lines(ok(3 * MIN), ok(2 * MIN), ok(MIN)), H)).recordedShare, 0.083);
});

test("without --file the state path comes from SENTINEL_STATE, else the default", () => {
  const run = (env) => spawnSync(process.execPath, [SCRIPT, "--json"], { encoding: "utf8", cwd: dir, env: { PATH: process.env.PATH, ...env } });
  const none = run({});
  assert.equal(none.status, 0);
  assert.equal(JSON.parse(none.stdout).source, "missing");
  assert.equal(JSON.parse(run({ SENTINEL_STATE: file("\n") }).stdout).source, "empty");
  mkdirSync(join(dir, "release"));
  writeFileSync(join(dir, "release", "sentinel-state.jsonl"), "broken\n");
  assert.equal(JSON.parse(run({}).stdout).source, "malformed");
});

test("the JSON output names each journey's rule", () => {
  const m = read(lines(ok(MIN)));
  assert.deepEqual([...new Set(m.rows.map((r) => r.rule))], ["func.journey.install-and-pair", "func.journey.open-a-session", "func.journey.answer-a-prompt"]);
});

test("--report changes the output", () => {
  const path = lines(ok(MIN));
  const run = (...flags) => execFileSync(process.execPath, [SCRIPT, "--file", path, ...flags], { encoding: "utf8" });
  assert.notEqual(run("--report"), run());
  assert.match(run("--report"), /^journey +name +channel/m);
});
