// node scripts/client-test-job.test.mjs : the client unit tests run in shards of their own job of ci.yaml. Every test file
// must still run, and everything that waited on the client job's tests must wait on the new job.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ci = readFileSync(new URL("../.github/workflows/ci.yaml", import.meta.url), "utf8");
const job = (name) => {
  const at = ci.indexOf(`\n  ${name}:\n`);
  assert.ok(at > 0, `the ${name} job exists`);
  const rest = ci.slice(at + 1);
  const end = rest.slice(1).search(/\n  (?:# |[a-z0-9-]+:\n)/);
  return end < 0 ? rest : rest.slice(0, end + 1);
};

// vitest cuts the list of all test files into `count` parts: the legs must be exactly 1..job-total, with no other filter.
const tests = job("client-test");
const legs = tests.match(/\n        shard: \[([\d, ]+)\]\n/)[1].split(",").map(Number);
assert.deepEqual(legs, legs.map((_, i) => i + 1), "the legs are 1..n");
assert.equal(tests.match(/\n      matrix:\n((?:        .*\n)+)/)[1].trim().split("\n").length, 1, "one matrix key, so job-total is the shard count");
const runs = ci.match(/^.*(?:vitest run --shard|termenbox-client run test\b).*$/gm);
assert.deepEqual(runs, ["      - run: pnpm --filter termenbox-client exec vitest run --shard=${{ matrix.shard }}/${{ strategy.job-total }}"]);
assert.ok(tests.includes(runs[0]), "the run is in the client-test job");
assert.match(tests, /\n          results: 'true'\n/, "vitest failures are reported by name");

// It runs whenever the client job does.
const when = (name) => job(name).match(/\n    if: (.*)\n/)[1];
assert.equal(when("client-test"), when("client"));

// The result job and the media re-render count it like the client job.
assert.match(job("ci"), /\n    needs: \[[^\]]*\bclient, client-test,/);
assert.match(job("ci"), /name in \("client", "client-test"\) and out\.get\("media"\) != "false"/);
assert.match(job("media-stale"), /needs\.client-test\.result == 'success'/);
assert.match(job("cache-prune"), /\n    needs: \[[^\]]*\bclient-test,/);

console.log("client-test-job: ok");
