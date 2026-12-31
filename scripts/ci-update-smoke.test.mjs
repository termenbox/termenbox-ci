// node scripts/ci-update-smoke.test.mjs : the "Read the shape of the update" step of ci.yaml, run against a fake `gh`.
// A pull request push that only merges the base into a green head, where the base brought in nothing the pull request touches,
// runs the smoke set; every other shape, and every failed lookup, runs in full.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const text = readFileSync(new URL("../.github/workflows/ci.yaml", import.meta.url), "utf8");
const at = text.indexOf("name: Read the shape of the update");
assert.ok(at > 0, "the step exists");
const run = text.slice(at).match(/\n        run: \|\n((?:          .*\n|\n)+)/)[1].replace(/^ {10}/gm, "");

const h = (c) => c.repeat(40);
const SHA = h("c"), BEFORE = h("a"), BASE = h("b"), P2 = h("d");
const files = (...names) => ({ files: names.map((filename) => ({ filename })) });

// scenario: what the fake gh returns, keyed by the endpoint suffix
function shape(over = {}, paths = ["packages/client/src/a.ts"]) {
  const s = {
    status: "success",
    parents: [BEFORE, P2],
    onBase: "ahead",
    head: files("packages/server/src/x.rs"),
    base: files("packages/server/src/x.rs"),
    ...over,
  };
  const dir = mkdtempSync(join(tmpdir(), "shape-"));
  writeFileSync(join(dir, "paths.txt"), paths.join("\n") + "\n");
  writeFileSync(join(dir, "out"), "");
  writeFileSync(join(dir, "s.json"), JSON.stringify(s));
  writeFileSync(join(dir, "gh"), `#!/bin/bash
S=${join(dir, "s.json")}
url=$2
case "$url" in
  *"/commits/${BEFORE}/status"*) [ "$(jq -r .status "$S")" = fail ] && exit 1; echo "$(jq -r '.status' "$S") $(jq -r '.desc // "ci result"' "$S")" ;;
  *"/commits/${SHA}"*) jq -r '.parents | join(" ")' "$S" ;;
  *"/compare/${P2}...${BASE}"*) jq -r .onBase "$S" ;;
  *"/compare/${BEFORE}...${SHA}"*) jq .head "$S" ;;
  *"/compare/${BEFORE}...${P2}"*) jq .base "$S" ;;
  *) exit 1 ;;
esac
`);
  chmodSync(join(dir, "gh"), 0o755);
  const env = { PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: join(dir, "out"), SHA, BEFORE, BASE };
  const stdout = execFileSync("bash", ["-e", "-c", run], { cwd: dir, env, encoding: "utf8" });
  const out = readFileSync(join(dir, "out"), "utf8");
  return { smoke: /update_smoke=true/.test(out), stdout };
}
// The fake serves `.statuses[]`-filtered output already: the jq filter of the real call is applied by gh, so it prints the state.
const full = (r, why) => { assert.equal(r.smoke, false, why); };

// only a full run's `ci` vouches for the previous head: a head that has `ci-quick` alone reads as not green
assert.match(run, /select\(\.context == "ci"\)/);
full(shape({ status: "", desc: "" }), "a previous head with no ci status");

assert.equal(shape().smoke, true, "a disjoint update runs the smoke set");
assert.match(shape().stdout, /none shared/);
full(shape({ status: "failure" }), "a red previous head");
full(shape({ status: "fail" }), "a failed status lookup");
full(shape({ desc: "update-smoke: ci result" }), "a previous head that ran update-smoke only");
full(shape({ base: files("rust-toolchain.toml"), head: files("rust-toolchain.toml") }), "a root file");
full(shape({ head: { files: null }, base: files("packages/server/x.rs") }), "a missing file list");
full(shape({ parents: [P2] }), "one parent is not a merge");
full(shape({ parents: [P2, BEFORE] }), "the base is not the second parent");
full(shape({ parents: [BEFORE, P2, h("e")] }), "an octopus merge");
full(shape({ onBase: "diverged" }), "the merged commit is off the base");
full(shape({ head: files("packages/server/src/x.rs", "packages/client/src/mine.ts") }), "the merge changed a file the base did not");
full(shape({ base: files() , head: files() }), "the base brought nothing");
full(shape({ base: files("packages/client/src/a.ts"), head: files("packages/client/src/a.ts") }), "one path in common");
full(shape({ base: files("packages/client/src/other.ts"), head: files("packages/client/src/other.ts") }), "one package in common");
full(shape({ base: files("Cargo.lock"), head: files("Cargo.lock") }), "a lockfile");
full(shape({ base: files("pnpm-lock.yaml"), head: files("pnpm-lock.yaml") }), "a lockfile");
full(shape({ base: files(".github/workflows/x.yml"), head: files(".github/workflows/x.yml") }), "a workflow file");
full(shape({ base: { files: Array.from({ length: 300 }, (_, i) => ({ filename: `packages/server/f${i}.rs` })) }, head: { files: Array.from({ length: 300 }, (_, i) => ({ filename: `packages/server/f${i}.rs` })) } }), "a list at its limit");
full(shape({}, []), "an empty path list");
// docs and plans: the same folder is one package, another folder is not
assert.equal(shape({ base: files("docs/plans/a.md"), head: files("docs/plans/a.md") }, ["docs/skills/b.md"]).smoke, true);
full(shape({ base: files("docs/plans/a.md"), head: files("docs/plans/a.md") }, ["docs/plans/b.md"]), "one docs folder");
// a rename counts by both names
assert.equal(shape({ base: { files: [{ filename: "packages/server/new.rs", previous_filename: "packages/client/old.ts" }] }, head: { files: [{ filename: "packages/server/new.rs", previous_filename: "packages/client/old.ts" }] } }).smoke, false);
console.log("update-smoke: ok");
