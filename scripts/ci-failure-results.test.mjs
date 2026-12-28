// node --test scripts/ci-failure-results.test.mjs : the per-test results a test job posts and keeps encrypted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const py = new URL("./ci_failure.py", import.meta.url).pathname;
const SECRET = "s3cr3t-value-123456";
const run = (log, env = {}) => {
  const d = mkdtempSync(join(tmpdir(), "res-"));
  writeFileSync(join(d, "log"), log);
  const r = spawnSync("python3", ["-I", py, "results", "--sha", "a".repeat(40), "--job", "rust-test", "--run-url", "https://example.invalid/runs/7",
    "--log", join(d, "log"), "--out", join(d, "out.md"), "--json", join(d, "out.json")], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
  return { r, out: existsSync(join(d, "out.md")) ? readFileSync(join(d, "out.md"), "utf8") : null, json: existsSync(join(d, "out.json")) ? JSON.parse(readFileSync(join(d, "out.json"), "utf8")) : null };
};
const blob = (md) => JSON.parse(gunzipSync(Buffer.from(/```\n([\s\S]*?)\n```/.exec(md)[1].replace(/\n/g, ""), "base64")).toString());

test("cargo, script and tap results: passed and failed names with counts", () => {
  const log = [
    "test a::one ... ok", "test a::two ... FAILED", "test a::three ... ignored",
    "=== mux-host: passed in 4 s ===", "=== tabs-real: FAILED in 9 s ===", "ok 1 - parses a line", "not ok 2 - rejects a bad line # SKIP",
  ].join("\n");
  const { r, out, json } = run(log);
  assert.equal(r.status, 0);
  assert.deepEqual(json.pass, ["a::one", "mux-host", "parses a line"]);
  assert.deepEqual(json.fail, ["a::two", "tabs-real", "rejects a bad line"]);
  assert.match(out, /^\*\*rust-test\*\* results on `a{40}`/);
  assert.match(out, /Results: 3 passed, 3 failed/);
  assert.deepEqual(blob(out), { v: 1, pass: json.pass, fail: json.fail });
});

test("a test that failed in one attempt and passed in another is listed failed once", () => {
  const { json } = run("test a::x ... FAILED\ntest a::x ... ok\ntest a::y ... ok\n");
  assert.deepEqual(json.fail, ["a::x"]);
  assert.deepEqual(json.pass, ["a::y"]);
});

test("a name holding a secret, or log text, is dropped; no results writes nothing", () => {
  const { out, json } = run(`test a::${SECRET} ... ok\ntest a::fine ... ok\n`, { TOKEN_VALUE: SECRET });
  assert.deepEqual(json.pass, ["a::fine"]);
  assert.ok(!out.includes(SECRET));
  const none = run("step output without any test line\n");
  assert.equal(none.r.status, 0);
  assert.equal(none.out, null);
});

test("a long list is cut to fit one comment and says so", () => {
  const log = Array.from({ length: 9000 }, (_, i) => `test m${i % 97}::case_${i}_${Math.random().toString(36).slice(2)} ... ok`).join("\n");
  const { out } = run(log);
  assert.ok(out.length <= 65536);
  assert.match(out, /list cut/);
});

const summarize = (log, env = {}) => {
  const d = mkdtempSync(join(tmpdir(), "sum-"));
  writeFileSync(join(d, "log"), log);
  const r = spawnSync("python3", ["-I", py, "summary", "--job", "e2e", "--log", join(d, "log")], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
  assert.equal(r.status, 0);
  return r.stdout.trim();
};

test("the summary keeps the name of what a script waited for", () => {
  // The sealed log may not be kept, and then this line is all there is.
  const wait = "timed out waiting for the workspace to show the agent's reply (20000 ms)";
  assert.equal(summarize(`FAIL: Error: ${wait}\n=== acp: FAILED in 33 s ===\n`),
    "e2e: acp, assertion: timed out waiting for the workspace to show the agent?s reply");
  // What a wait appends in parentheses is what it read: it stays out of the public log.
  assert.equal(summarize("FAIL: timed out waiting for a shell in the folder (screen: $ cat notes) (20000 ms)\n"),
    "e2e: assertion: timed out waiting for a shell in the folder");
});

test("another assertion, which may carry page text, stays short", () => {
  assert.equal(summarize(`FAIL: the page reads ${"word ".repeat(20)}\n`), "e2e: assertion: the page reads word word w...");
});

test("a long summary is cut to what a commit status takes", () => {
  const log = `=== ${"a".repeat(30)}-one: FAILED in 1 s ===\n=== ${"b".repeat(30)}-two: FAILED in 1 s ===\nFAIL: timed out waiting for ${"the row ".repeat(30)}\n`;
  const line = summarize(log);
  assert.equal(line.length, 140);
  assert.ok(line.endsWith("..."));
});

test("a secret inside a wait's name is removed, also across the cut", () => {
  for (const pad of [0, 70]) {
    const line = summarize(`FAIL: timed out waiting for ${"x ".repeat(pad / 2)}${SECRET} to show\n`, { TOKEN_VALUE: SECRET });
    assert.ok(!line.includes(SECRET.slice(0, 8)), line);
  }
});
