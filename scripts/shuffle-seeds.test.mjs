// node --test scripts/shuffle-seeds.test.mjs : the seeds and counts of the nightly shuffled run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seeds, counts } from "./shuffle-seeds.mjs";

const cli = new URL("./shuffle-seeds.mjs", import.meta.url).pathname;

test("a given seed is kept and the runs are consecutive, so one seed replays one run", () => {
  assert.deepEqual(seeds({ seed: "42", runs: "3" }), [42, 43, 44]);
  assert.deepEqual(seeds({ seed: "43", runs: "1" }), [43]);
  assert.deepEqual(seeds({ seed: "7" }), [7, 8, 9]);
});

test("without a seed the salt derives one: same salt same seeds, another salt other seeds", () => {
  const a = seeds({ salt: "49411473688", runs: "2" });
  assert.deepEqual(a, seeds({ salt: "49411473688", runs: "2" }));
  assert.notDeepEqual(a, seeds({ salt: "49411473689", runs: "2" }));
  assert.ok(a[0] >= 1 && a[1] === a[0] + 1);
});

test("a bad seed, a bad run count or no source of a seed is refused", () => {
  for (const bad of [{ seed: "0" }, { seed: "-1" }, { seed: "1e3" }, { seed: "abc" }, { seed: "99999999999999999" }, { seed: "5", runs: "0" }, { seed: "5", runs: "11" }, { seed: "5", runs: "x" }, {}])
    assert.throws(() => seeds(bad), Error, JSON.stringify(bad));
});

test("counts add up the cargo and vitest result lines and print no name", () => {
  const log = [
    "test a::one ... ok", "test result: ok. 10 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out",
    "test result: FAILED. 4 passed; 2 failed; 0 ignored;",
    "\x1b[2m      Tests \x1b[22m \x1b[31m1 failed\x1b[39m | \x1b[32m20 passed\x1b[39m (21)",
  ].join("\n");
  assert.equal(counts(log), "34 passed, 3 failed");
  assert.equal(counts("nothing here"), "0 passed, 0 failed");
});

test("the command line prints the seeds one per line and fails on a bad one", () => {
  const ok = spawnSync("node", [cli, "seeds", "--seed", "5", "--runs", "2", "--salt", ""], { encoding: "utf8" });
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout, "5\n6\n");
  // the scheduled run passes empty inputs: a salt alone gives three seeds
  const sched = spawnSync("node", [cli, "seeds", "--seed", "", "--runs", "", "--salt", "49411473688"], { encoding: "utf8" });
  assert.equal(sched.status, 0);
  assert.equal(sched.stdout.trim().split("\n").length, 3);
  const bad = spawnSync("node", [cli, "seeds", "--seed", "x", "--runs", "2"], { encoding: "utf8" });
  assert.equal(bad.status, 2);
  const d = mkdtempSync(join(tmpdir(), "shuf-"));
  writeFileSync(join(d, "o"), "test result: ok. 3 passed; 0 failed;\n");
  assert.equal(spawnSync("node", [cli, "counts", join(d, "o")], { encoding: "utf8" }).stdout, "3 passed, 0 failed\n");
});
