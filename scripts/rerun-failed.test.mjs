// node --test scripts/rerun-failed.test.mjs : the second run of failed tests reports a flake and never a green.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const py = new URL("./rerun_failed.py", import.meta.url).pathname;
const SECRET = "s3cr3t-value-123456";
const call = (args, env = {}) => spawnSync("python3", ["-I", py, ...args], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
const names = (kind, log, extra = []) => {
  const d = mkdtempSync(join(tmpdir(), "rr-"));
  writeFileSync(join(d, "log"), log);
  const r = call(["names", "--kind", kind, "--log", join(d, "log"), "--out", join(d, "names"), ...extra]);
  return { r, list: readFileSync(join(d, "names"), "utf8").split("\n").filter(Boolean) };
};
const report = (kind, list, rerun, env = {}) => {
  const d = mkdtempSync(join(tmpdir(), "rr-"));
  writeFileSync(join(d, "names"), list.join("\n") + "\n");
  writeFileSync(join(d, "rerun"), rerun);
  const r = call(["report", "--kind", kind, "--names", join(d, "names"), "--rerun", join(d, "rerun"), "--job", "rust-test", "--sha", "a".repeat(40),
    "--run-url", "https://example.invalid/runs/7", "--summary", join(d, "sum"), "--comment", join(d, "com")], env);
  return { r, sum: r.status === 0 ? readFileSync(join(d, "sum"), "utf8") : null, com: r.status === 0 ? readFileSync(join(d, "com"), "utf8") : null };
};

test("cargo: the failed tests of the first run are listed once each, passing ones are not", () => {
  const { r, list } = names("cargo", "test a::ok ... ok\ntest a::flaky ... FAILED\ntest b::real ... FAILED\ntest a::flaky ... FAILED\n");
  assert.equal(r.stdout.trim(), "2 run");
  assert.deepEqual(list, ["a::flaky", "b::real"]);
});

test("vitest: the failing test files, not the test names inside them", () => {
  const { r, list } = names("vitest", "FAIL  src/a.test.ts > suite > case one\nFAIL  src/a.test.ts > suite > case two\n FAIL  src/b.spec.tsx > x\nFAIL  not a test file > y\n");
  assert.equal(r.stdout.trim(), "2 run");
  assert.deepEqual(list, ["src/a.test.ts", "src/b.spec.tsx"]);
});

test("nothing failed by name, or too many failures: nothing is re-run", () => {
  assert.equal(names("cargo", "error: could not compile\n").r.stdout.trim(), "0 skip");
  const many = Array.from({ length: 21 }, (_, i) => `test m::t${i} ... FAILED`).join("\n");
  const got = names("cargo", many);
  assert.equal(got.r.stdout.trim(), "21 skip");
  assert.deepEqual(got.list, []);
});

test("a test that passes on the re-run is flaked, one that fails again or is missing is real; the summary has counts only", () => {
  const { r, sum, com } = report("cargo", ["a::flaky", "b::real", "c::missing"], "test a::flaky ... ok\ntest b::real ... FAILED\n");
  assert.equal(r.status, 0);
  assert.match(sum, /^Re-run of the 3 failed tests \(once, report only\): 1 passed on re-run \(flaked\), 2 failed again\. The job stays red\.\n$/);
  assert.ok(!/a::flaky|b::real|c::missing/.test(sum), "the public summary names no test");
  assert.match(com, /Flaked \(passed on re-run\):\n- `a::flaky`/);
  assert.match(com, /Real \(failed again\):\n- `b::real`\n- `c::missing`/);
});

test("vitest: a file that passes on the re-run is flaked", () => {
  const { sum } = report("vitest", ["src/a.test.ts", "src/b.test.ts"], " ✓ src/a.test.ts (3 tests) 5ms\n FAIL  src/b.test.ts > x\n");
  assert.match(sum, /^Re-run of the 2 failed test files .*: 1 passed on re-run \(flaked\), 1 failed again\./);
});

test("a name holding a secret is left out of the comment; a bad kind writes nothing", () => {
  const { com } = report("cargo", [`a::${SECRET}`, "a::fine"], `test a::${SECRET} ... ok\ntest a::fine ... ok\n`, { TOKEN_VALUE: SECRET });
  assert.ok(!com.includes(SECRET));
  assert.match(com, /a::fine/);
  assert.notEqual(call(["names", "--kind", "go", "--log", "/dev/null", "--out", "/dev/null"]).status, 0);
});

test("a name that starts with a dash is never passed to the runner", () => {
  assert.deepEqual(names("vitest", "FAIL  --config=x.test.ts > a\nFAIL  src/ok.test.ts > b\n").list, ["src/ok.test.ts"]);
  assert.deepEqual(names("cargo", "test --exact ... FAILED\ntest a::b ... FAILED\n").list, ["a::b"]);
});

test("vitest: a suite that did not load is a file to re-run", () => {
  assert.deepEqual(names("vitest", "FAIL  src/a.test.ts [ src/a.test.ts ]\n").list, ["src/a.test.ts"]);
});

test("cargo: a name that passed in one binary and failed in another is not flaked", () => {
  const { sum } = report("cargo", ["shared::t"], "test shared::t ... ok\ntest shared::t ... FAILED\n");
  assert.match(sum, /0 passed on re-run \(flaked\), 1 failed again/);
});

test("a very long comment is cut, not refused", () => {
  const list = Array.from({ length: 20 }, (_, i) => `m::${"x".repeat(230)}${i}`);
  const { r, com } = report("cargo", list, "");
  assert.equal(r.status, 0);
  assert.ok(com.length <= 65536);
});

test("a re-run with no test line is a build error, never a count of real failures", () => {
  const { sum, com } = report("cargo", ["a::t", "b::u"], "error[E0432]: unresolved import\nerror: could not compile `x`\n");
  assert.match(sum, /^Re-run of the 2 failed tests \(once, report only\): build error, nothing ran\. The job stays red\.\n$/);
  assert.ok(!/failed again/.test(sum + com) && !/a::t/.test(com));
});

test("the cargo re-run passes --exact once, because libtest rejects it twice and two failed tests would all fail again", () => {
  const action = readFileSync(new URL("../.github/actions/rerun-failed/action.yml", import.meta.url), "utf8");
  const line = action.split("\n").find((l) => l.includes("cargo) args=("));
  assert.ok(line, "the cargo branch builds its argument list");
  assert.equal((line.split("#")[0].match(/--exact/g) || []).length, 1);
  assert.ok(!/--exact "\$n"/.test(line), "no --exact per name");
});
