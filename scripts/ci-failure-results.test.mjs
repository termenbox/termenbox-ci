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

test("many unterminated OSC openers are read in linear time, and the same sequences are still stripped", () => {
  const r = spawnSync("python3", ["-I", "-c", `
import sys
sys.path.insert(0, sys.argv[1])
from ci_failure import ANSI
strip = lambda t: ANSI.sub("", t)
e, bel = chr(27), chr(7)
assert strip("a" + e + "[1;31mred" + e + "[0m") == "ared"
assert strip("a" + e + "]0;title" + bel + "b") == "ab"
assert strip("a" + e + "]8;;http://x" + e + chr(92) + "link" + bel + "b") == "ab"
assert strip("a" + e + "]open " + e + "[31mred") == "a" + e + "]open red"
many = (e + "]") * 500000
assert strip(many) == many
assert strip(many + bel) == (e + "]") * 499999
print("ok")
`, new URL(".", import.meta.url).pathname], { encoding: "utf8", timeout: 20000 });
  assert.equal(r.stdout, "ok\n", r.stderr || "timed out");
});

test("the job output names the job and its step only; the private comment still names the tests", () => {
  const dir = mkdtempSync(join(tmpdir(), "summary-"));
  const log = join(dir, "quiet.log"), out = join(dir, "comment.md");
  const script = new URL("ci_failure.py", import.meta.url).pathname;
  const py = (...args) => spawnSync("python3", ["-I", script, ...args], { encoding: "utf8", env: { PATH: process.env.PATH } });
  const failing = "test area::some_case ... FAILED\nerror during build:\n  cannot read a thing\n  FAIL: Error: a value differs\n";
  writeFileSync(log, failing + "::termenbox-step-failed:: id=build_1 exit=1 cmd=make\n");
  assert.equal(py("summary", "--job", "unit", "--log", log).stdout, "unit failed at build_1\n");
  for (const id of ["__run_3", "", "free text", "a.b(c)"]) {
    writeFileSync(log, failing + `::termenbox-step-failed:: id=${id} exit=1 cmd=make\n`);
    assert.equal(py("summary", "--job", "unit", "--log", log).stdout, "unit failed\n", id);
  }
  writeFileSync(log, failing);
  assert.equal(py("comment", "--sha", "a".repeat(40), "--job", "unit", "--run-url", "u", "--log", log, "--out", out).status, 0);
  const body = readFileSync(out, "utf8");
  assert.match(body, /- `area::some_case`/);
  assert.match(body, /- `build error: cannot read a thing`/);
  assert.match(body, /- `assertion: a value differs`/);
});
