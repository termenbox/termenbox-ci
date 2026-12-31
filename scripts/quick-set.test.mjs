// node scripts/quick-set.test.mjs : a pull request push runs the quick set (build, lint, unit tests, security checks) and posts
// `ci-quick`, never `ci`; every other run keeps all its jobs and `ci`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ci = readFileSync(new URL("../.github/workflows/ci.yaml", import.meta.url), "utf8");
const job = (name) => {
  const at = ci.indexOf(`\n  ${name}:\n`);
  assert.ok(at > 0, `the ${name} job exists`);
  const rest = ci.slice(at + 1);
  const end = rest.slice(1).search(/\n  (?:# |[a-z0-9-]+:\n)/);
  return end < 0 ? rest : rest.slice(0, end + 1);
};
const when = (name) => job(name).match(/\n    if: (.*)\n/)?.[1] ?? "";

const PR = "github.event.client_payload.event != 'pull_request'";
const LEFT_OUT = ["pages", "e2e", "decision-speed", "browsers", "browsers-real", "static", "e2e-static", "installer"];
for (const name of LEFT_OUT) assert.ok(when(name).endsWith(` && ${PR}`), `${name} is left out of a pull request run`);
for (const name of ["client", "client-test", "native", "android", "browser-host", "rust-lint", "rust-test", "edition-proofs", "security-surface", "supply-chain", "sbom", "commit-ids", "go-getter"])
  assert.ok(!when(name).includes(PR), `${name} stays in the quick set`);
// The server binary of a pull request is read by the edition proofs only, which run for a server change.
assert.ok(when("rust-build").endsWith(` && (${PR} || needs.changes.outputs.server != 'false')`));

// Both statuses, the pending one at the start and the verdict, take the name from the event, so no failed step can change it.
const context = "context: ${{ github.event.client_payload.event == 'pull_request' && 'ci-quick' || 'ci' }}";
assert.ok(job("changes").includes(context), "the pending status of a quick run is ci-quick");
assert.ok(job("ci").includes(context), "the verdict of a quick run is ci-quick");
assert.doesNotMatch(ci, /\n          context: ci\n/);

// The verdict step, run as written.
const step = job("ci");
assert.match(step, /\n          QUICK: \$\{\{ github\.event\.client_payload\.event == 'pull_request' \}\}\n/);
const script = step.match(/name: Fail unless every job succeeded[\s\S]*?\n        run: \|\n((?:          .*\n|\n)+)/)[1].replace(/^ {10}/gm, "");
const names = step.match(/\n    needs: \[(.*)\]\n/)[1].split(", ");
const green = (quick, skipped, outputs = {}) => {
  const needs = Object.fromEntries(names.map((n) => [n, { result: skipped.includes(n) ? "skipped" : "success" }]));
  needs.changes.outputs = { code: "true", scripted: "true", media: "true", server: "true", client: "true", installer: "true", smoke: "false", ...outputs };
  try {
    execFileSync("bash", ["-e", "-c", script], { env: { PATH: process.env.PATH, NEEDS: JSON.stringify(needs), QUICK: String(quick) }, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
};
const skips = LEFT_OUT.filter((n) => names.includes(n));
assert.ok(green(true, skips), "a quick run is green without the jobs it leaves out");
assert.ok(green(true, [...skips, "rust-build"], { server: "false" }), "a client-only quick run builds no server");
assert.ok(!green(true, [...skips, "rust-build"]), "a quick run of a server change builds it");
for (const n of ["client-test", "rust-test", "browser-host", "security-surface", "edition-proofs"])
  assert.ok(!green(true, [...skips, n]), `a quick run does not excuse ${n}`);
for (const n of skips) assert.ok(!green(false, [n]), `a full run does not excuse ${n}`);
// The slow tests the source lists are left out only by a quick run that says nothing they test changed.
const tests = job("rust-test");
assert.match(tests, /\n          QUICK_SHIP: \$\{\{ github\.event\.client_payload\.event == 'pull_request' && needs\.changes\.outputs\.ship \|\| '' \}\}\n/);
assert.ok(job("changes").includes("\n      ship: ${{ steps.scope.outputs.ship }}\n"));
const run = tests.match(/name: Run tests\n[\s\S]*?\n        run: \|\n((?:          .*\n|\n)+)/)[1].replace(/^ {10}/gm, "");
const source = mkdtempSync(join(tmpdir(), "quick-set-"));
mkdirSync(join(source, ".github/scripts"), { recursive: true });
writeFileSync(join(source, ".github/scripts/quick-skip-rust.txt"), "# comment\na::tests::slow\nb::tests::slower\n");
const args = (ship) =>
  execFileSync("bash", ["-e", "-c", `cargo() { echo "$*"; }\n${run}`], { cwd: source, env: { PATH: process.env.PATH, QUICK_SHIP: ship } }).toString().trim().replace(/ +/g, " ");
assert.equal(args("false"), "test --workspace -- --skip a::tests::slow --skip b::tests::slower");
for (const ship of ["true", ""]) assert.equal(args(ship), "test --workspace --", `QUICK_SHIP=${ship} runs every test`);
rmSync(source, { recursive: true });
console.log("quick-set: ok");
