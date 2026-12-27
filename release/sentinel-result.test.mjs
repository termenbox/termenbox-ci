import test from "node:test";
import assert from "node:assert/strict";
import { formatLine, parseLines, problem, reading } from "./sentinel-result.mjs";

const NOW = 1_800_000_000_000;
const ok = (o = {}) => ({ journey: "j1", channel: "beta", kind: "fresh", build: "0.2.5-beta.1", result: "pass", started: NOW - 60e3, ended: NOW - 30e3, rerun: false, ...o });

test("a valid result round-trips through one line", () => {
  const line = formatLine(ok());
  assert.equal(line.includes("\n"), false);
  assert.deepEqual(parseLines(line).results, [ok()]);
});

test("a field with free text, or an extra field, is refused", () => {
  assert.throws(() => formatLine(ok({ build: "0.2.5 token=abc" })), /build/);
  assert.throws(() => formatLine({ ...ok(), log: "hello" }), /fields/);
  assert.throws(() => formatLine(ok({ result: "passed" })), /result/);
  assert.throws(() => formatLine(ok({ ended: 1, started: 2 })), /times/);
  assert.equal(problem(null), "not an object");
});

test("a malformed line is skipped and counted, never read as a pass", () => {
  const { results, skipped } = parseLines(`${formatLine(ok())}\nnot json\n{"journey":"j1"}\n\n`);
  assert.equal(results.length, 1);
  assert.equal(skipped, 2);
});

test("a missing reading is unknown", () => {
  assert.deepEqual(reading({ results: [], journey: "j1", channel: "beta", kind: "fresh", now: NOW }), { result: "unknown", why: "missing" });
});

test("a stale reading is unknown, a fresh one is read, per kind", () => {
  const fresh = ok({ ended: NOW - 7 * 3600e3 });
  assert.equal(reading({ results: [fresh], journey: "j1", channel: "beta", kind: "fresh", now: NOW }).result, "pass");
  const stale = ok({ ended: NOW - 9 * 3600e3 });
  assert.equal(reading({ results: [stale], journey: "j1", channel: "beta", kind: "fresh", now: NOW }).why, "stale");
  const probe = ok({ kind: "standing", ended: NOW - 16 * 60e3 });
  assert.equal(reading({ results: [probe], journey: "j1", channel: "beta", kind: "standing", now: NOW }).result, "unknown");
});

test("the newest result wins and a failure is reported, not hidden by an older pass", () => {
  const older = ok({ ended: NOW - 120e3, started: NOW - 130e3 });
  const newer = ok({ result: "fail", ended: NOW - 10e3 });
  assert.equal(reading({ results: [older, newer], journey: "j1", channel: "beta", kind: "fresh", now: NOW }).result, "fail");
});

test("a result from the future and a result of another build are unknown", () => {
  assert.equal(reading({ results: [ok({ ended: NOW + 5e3 })], journey: "j1", channel: "beta", kind: "fresh", now: NOW }).why, "from the future");
  assert.equal(reading({ results: [ok()], journey: "j1", channel: "beta", kind: "fresh", now: NOW, build: "0.2.6" }).result, "unknown");
});

test("another journey or channel is never read as this one", () => {
  assert.equal(reading({ results: [ok()], journey: "j2", channel: "beta", kind: "fresh", now: NOW }).result, "unknown");
  assert.equal(reading({ results: [ok()], journey: "j1", channel: "stable", kind: "fresh", now: NOW }).result, "unknown");
});
