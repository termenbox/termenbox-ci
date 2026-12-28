import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { problems, optOuts } from "./check-no-key-after-pr-code.mjs";
import { readdirSync } from "node:fs";

const fx = (n) => new URL(`./fixtures/no-key-after-pr-code/${n}`, import.meta.url).pathname;
const script = new URL("./check-no-key-after-pr-code.mjs", import.meta.url).pathname;
const head = "on:\n  repository_dispatch:\n    types: [source-pushed]\njobs:\n  j:\n    steps:\n";
const checkout = "      - uses: x/y/.github/actions/checkout-private@abc\n        with:\n          app-key: ${{ secrets.K }}\n";

test("the fixture fails: a secret after a step that runs source code", () => {
  const p = problems(readFileSync(fx("fails.yaml"), "utf8"), "fails.yaml");
  assert.equal(p.length, 1);
  assert.match(p[0][2], /after a step that runs source code/);
  assert.equal(spawnSync("node", [script, fx("fails.yaml")]).status, 1);
});
test("a flow job that writes $GITHUB_ENV fails", () => {
  const p = problems(readFileSync(fx("flow-env.yaml"), "utf8"), "flow-decide.yaml");
  assert.deepEqual(p.map((x) => x[2]), ["a flow job writes $GITHUB_ENV or $GITHUB_PATH"]);
});
test("a secret before the code, in the checkout, passes", () => {
  assert.deepEqual(problems(head + checkout + "      - run: make test\n"), []);
});
test("a job with no source code step may hold a secret", () => {
  assert.deepEqual(problems(head + checkout + "      - uses: x/y/.github/actions/post-status@abc\n        with:\n          app-key: ${{ secrets.K }}\n"), []);
});
test("a local action counts as source code", () => {
  assert.equal(problems(head + checkout + "      - uses: ./.github/actions/build\n      - env:\n          T: ${{ secrets.K }}\n        run: echo\n").length, 1);
});
test("a comment or a name that says secrets. is not a reference", () => {
  assert.deepEqual(problems(head + checkout + "      - run: node sweep/check-workflow-secrets.mjs\n      # ${{ secrets.K }}\n"), []);
});
test("a workflow no pull request can start is left alone", () => {
  assert.deepEqual(problems("on:\n  workflow_dispatch:\njobs:\n  j:\n    steps:\n" + checkout + "      - run: make\n      - env:\n          T: ${{ secrets.K }}\n        run: echo\n"), []);
});
test("every workflow of this repository passes", () => {
  execFileSync("node", [script], { stdio: "pipe" });
});

// The cases the cold review of the first version named: the check must not pass what it cannot clear.
test("a first step that runs code and holds its own secret fails", () => {
  assert.equal(problems(head + checkout + "      - env:\n          T: ${{ secrets.K }}\n        run: make test\n").length, 1);
});
test("an action that builds the source counts as source code", () => {
  const p = problems(head + checkout + "      - uses: docker/build-push-action@abc\n      - uses: docker/login-action@abc\n        with:\n          password: ${{ secrets.REGISTRY_KEY }}\n");
  assert.equal(p.length, 1);
});
test("a token another step minted counts as a key after the code", () => {
  const p = problems(head + checkout + "      - run: make\n      - env:\n          GH_TOKEN: ${{ steps.files-token.outputs.token }}\n        uses: x/y@abc\n");
  assert.equal(p.length, 1);
  assert.deepEqual(problems(head + checkout + "      - run: make\n      - uses: x/y@abc\n        with:\n          key: ${{ steps.apt-key.outputs.key }}\n"), []);
});
test("github.token after the code is a key", () => {
  assert.equal(problems(head + checkout + "      - run: make\n      - env:\n          T: ${{ github.token }}\n        run: gh x\n").length, 1);
});
test("a job-level env secret, secrets: inherit, an environment or a workflow-level secret in a job that checks out the source fails", () => {
  const job = (h) => "on:\n  repository_dispatch:\n    types: [source-pushed]\njobs:\n  j:\n" + h + "    steps:\n" + checkout + "      - run: make\n";
  assert.equal(problems(job("    env:\n      T: ${{ secrets.K }}\n")).length, 1);
  assert.equal(problems(job("    secrets: inherit\n")).length, 1);
  assert.equal(problems(job("    environment: beta\n")).length, 1);
  assert.equal(problems("on:\n  repository_dispatch:\n    types: [source-pushed]\nenv:\n  T: ${{ secrets.K }}\njobs:\n  j:\n    steps:\n" + checkout + "      - run: make\n").length, 1);
});
test("a job that never checks out the source may name an environment", () => {
  assert.deepEqual(problems("on:\n  repository_dispatch:\n    types: [source-pushed]\njobs:\n  j:\n    environment: beta\n    steps:\n      - run: echo ok\n"), []);
});
test("a workflow it cannot read fails instead of passing", () => {
  const on = "on:\n  repository_dispatch:\n    types: [source-pushed]\n";
  assert.match(problems(on + "steps:\n  - run: x\n")[0][2], /cannot read/);
  assert.match(problems(on + "jobs:\n  j:\n    steps:\n        - run: x\n")[0][2], /cannot read/);
  assert.match(problems(on + "jobs:\n    j:\n      steps:\n        - run: x\n")[0][2], /cannot read/);
  assert.match(problems(on + "jobs:\n  j:\n\tsteps:\n")[0][2], /cannot read/);
});
test("the trigger forms are read: draft, ready and an inline pull_request", () => {
  const body = "jobs:\n  j:\n    steps:\n" + checkout + "      - run: make\n      - env:\n          T: ${{ secrets.K }}\n        run: echo\n";
  for (const on of ["on:\n  repository_dispatch:\n    types: [source-draft]\n", "on:\n  repository_dispatch:\n    types: [source-ready]\n", "on: [pull_request]\n", "on:\n  pull_request:\n"]) assert.equal(problems(on + body).length, 1, on);
});
test("a flow job that writes $GITHUB_PATH fails too", () => {
  assert.equal(problems("on:\n  workflow_dispatch:\njobs:\n  j:\n    steps:\n      - run: echo x >> $GITHUB_PATH\n", "flow-x.yaml").length, 1);
});
test("an opted-out step or job is skipped, and the list of them is pinned", () => {
  const w = head + checkout + "      - name: inline  # no-key-check: reads a list with a read-only token, no source file runs\n        env:\n          T: ${{ secrets.K }}\n        run: gh api x\n";
  assert.deepEqual(problems(w), []);
  assert.deepEqual(optOuts(w), ["step j:" + (w.split("\n").findIndex((l) => /no-key-check/.test(l)) + 1)]);
  const dir = new URL("../.github/workflows/", import.meta.url);
  const found = readdirSync(dir).flatMap((f) => optOuts(readFileSync(new URL(f, dir), "utf8")).map((o) => `${f}: ${o.replace(/:\d+$/, "")}`)).sort();
  assert.deepEqual(found, [
    "ci.yaml: job cache-prune",
    "ci.yaml: job media-stale",
    "ci.yaml: step changes",
    "ci.yaml: step changes",
    "ci.yaml: step security-surface",
  ]);
});
test("a job marker sits on its own comment line under the header", () => {
  const w = "on:\n  repository_dispatch:\n    types: [source-pushed]\njobs:\n  j:\n    # no-key-check: runs on a push only\n    environment: beta\n    steps:\n" + checkout + "      - run: make\n";
  assert.deepEqual(problems(w), []);
  assert.deepEqual(optOuts(w), ["job j"]);
  assert.equal(problems(w.replace("    # no-key-check: runs on a push only\n", "")).length, 1);
});

// The ready flow's scheduled and chained workflow hands a job the pull request by the commit it checks out (the lander's gates job).
const lander = readFileSync(new URL("../.github/workflows/auto-land.yaml", import.meta.url), "utf8");
const gatesRun = "      - name: The gates of land.sh on the pull request's tree\n";
test("the scheduled fixture fails: another app's secret after pull request code", () => {
  const p = problems(readFileSync(fx("scheduled/auto-land.yaml"), "utf8"), "auto-land.yaml");
  assert.deepEqual(p.map((x) => x[1]), ["gates"]);
  assert.equal(spawnSync("node", [script, fx("scheduled/auto-land.yaml")]).status, 1);
});
test("the lander's gates job may take neither the reporter's nor the recorder's key after the pull request's code", () => {
  assert.deepEqual(problems(lander, "auto-land.yaml"), []);
  const added = (name) => `\n      - uses: x/y/.github/actions/app-token@abc\n        with:\n          app-key: \${{ secrets.${name} }}\n\n  merge:\n`;
  for (const [from, to] of [
    ["\n  merge:\n", added("REPORTER_APP_KEY")],
    ["\n  merge:\n", added("RECORDER_APP_KEY")],
    ["          LAND_NO_LEDGER: '1'\n", "          LAND_NO_LEDGER: '1'\n          K: ${{ secrets.RECORDER_APP_KEY }}\n"],
    ["  gates:\n", "  gates:\n    environment: ledger-record\n"],
    // the token the code gets must stay a read token of the source
    ['{"contents":"read","pull_requests":"read","statuses":"read"}', '{"contents":"write","pull_requests":"read","statuses":"read"}'],
    [`permissions: '{"contents":"read","pull_requests":"read","statuses":"read"}'`, `repository: termenbox/termenbox-ledger\n          permissions: '{"contents":"read"}'`],
  ]) {
    assert.ok(lander.includes(from) && lander.includes(gatesRun), from);
    const p = problems(lander.replace(from, to), "auto-land.yaml");
    assert.ok(p.some((x) => x[1] === "gates"), to);
  }
});
