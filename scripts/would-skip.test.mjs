// node scripts/would-skip.test.mjs : the report of which jobs had passed before on the same inputs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { NARROWED, NEVER, REPORTERS, SKIPPABLE, evaluate, parseJobs, recordKey, recordsFrom, report, runKind, treeWithout } from "./would-skip.mjs";

const ci = readFileSync(new URL("../.github/workflows/ci.yaml", import.meta.url), "utf8");
const jobs = parseJobs(ci);
const job = (id) => jobs.find((j) => j.id === id);
const sample = (id) => job(id).name.replace(/\$\{\{.*?\}\}/g, "x");

// Every job is classified, none twice, and each name points back to one job.
for (const j of jobs) {
  assert.ok(SKIPPABLE.includes(j.id) !== j.id in NEVER, `${j.id}: list it in SKIPPABLE or in NEVER`);
  assert.deepEqual(jobs.filter((o) => o.pattern.test(sample(j.id))).map((o) => o.id), [j.id], `${j.id}: its name is not its own`);
}
for (const id of ["changes", "commit-ids", "supply-chain", "security-surface", "sbom", "go-getter", "installer"]) assert.ok(id in NEVER, id);
// A shard leg of a job of its own for the client tests is classified, whether or not ci.yaml has it yet.
assert.ok(SKIPPABLE.includes("client-test"));

// The report waits for every job it records, and the artifact edges are `needs` edges of jobs that are not reporters.
const waited = [...job("ci").needs, ...job("would-skip").needs];
for (const j of jobs) if (SKIPPABLE.includes(j.id)) assert.ok(waited.includes(j.id), `${j.id}: would-skip does not wait for it`);
const made = new Map();
for (const j of jobs) for (const m of j.text.matchAll(/actions\/upload-artifact@.*\n\s+with:\n\s+name: (.*)/g)) made.set(m[1].split("$")[0], j.id);
let edges = 0;
for (const j of jobs) {
  for (const m of j.text.matchAll(/actions\/download-artifact@.*\n\s+with:\n(?:\s+merge-multiple: .*\n)?\s+(?:name|pattern): (.*)/g)) {
    const from = [...made].filter(([prefix]) => m[1].startsWith(prefix)).sort((a, b) => b[0].length - a[0].length)[0];
    assert.ok(from, `${j.id}: no uploader of ${m[1]}`);
    assert.ok(j.needs.includes(from[1]) && !REPORTERS.includes(j.id), `${j.id} takes ${m[1]} from ${from[1]}`);
    edges++;
  }
}
assert.ok(edges >= 8, "the artifact edges were read");

// Each part of the key changes it.
const inputs = { tree: "t", image: "i", toolchain: "r", ci: "c" };
const base = recordKey("e2e", "leg 1", inputs);
for (const other of [recordKey("pages", "leg 1", inputs), recordKey("e2e", "leg 2", inputs),
  ...Object.keys(inputs).map((k) => recordKey("e2e", "leg 1", { ...inputs, [k]: "changed" }))]) assert.notEqual(other, base);

// A leg with a record, per job; what keeps a producer running.
const leg = (id, conclusion = "success", name = sample(id)) => ({ name, conclusion, id });
const skips = (legs, recorded) => evaluate({ jobs, legs, inputs, records: new Set(recorded.map((l) => recordKey(l.id, l.name, inputs))) })
  .filter((l) => l.skip).map((l) => l.job);
for (const id of Object.keys(NEVER)) if (job(id)) assert.deepEqual(skips([leg(id)], [leg(id)]), [], `${id} is never skippable`);
assert.deepEqual(skips([{ name: "A job nobody listed", conclusion: "success" }], []), []);
assert.deepEqual(skips([leg("native")], [leg("native")]), ["native"]);
assert.deepEqual(skips([leg("native")], []), []);
const chain = [leg("rust-build"), leg("pages"), leg("e2e")];
assert.deepEqual(skips(chain, [chain[0], chain[1]]), [], "a consumer without a record runs, so its producers run");
assert.deepEqual(skips(chain, chain), ["rust-build", "pages", "e2e"]);
assert.deepEqual(skips([leg("static"), leg("installer")], [leg("static")]), [], "a never-skippable consumer keeps its producer");
assert.deepEqual(skips([leg("static"), leg("installer", "skipped")], [leg("static")]), ["static"], "a skipped consumer takes nothing");
const two = [leg("e2e", "success", "Browser end-to-end and resource gates (1/4)"), leg("e2e", "success", "Browser end-to-end and resource gates (2/4)"), leg("browser-host")];
assert.deepEqual(skips(two, [two[0], two[2]]), ["e2e"], "one leg without a record keeps the producer");

// A narrowed job removes what is left out of its inputs before anything of the source runs, on every run, and only
// compiles: a new command in it has to be shown to fail on a missing file before it is added here.
assert.deepEqual(NARROWED, { "rust-lint": ["docs"] });
const lint = job("rust-lint").text;
assert.deepEqual([...lint.matchAll(/^      (?:- |  )run: (.*)$/gm)].map((m) => m[1]),
  ["rm -rf docs", "cargo fmt --all -- --check", "cargo clippy --workspace --all-targets"]);
assert.match(lint, /checkout-private@.*\n(?:        .*\n)+\n(?:      #.*\n)*      - run: rm -rf docs\n\n/, "straight after the checkout, with no condition");
assert.doesNotMatch(lint, /upload-artifact|uses: \.\//);

// A change under docs/ alone keeps a narrowed job's key and changes every other; a change elsewhere changes both.
const entry = (path, sha, type = "tree") => ({ path, sha, type, mode: "040000" });
const keys = (top, tree) => ["rust-lint", "rust-test"].map((id) =>
  recordKey(id, "leg", { ...inputs, tree, without: { "rust-lint": treeWithout(top, NARROWED["rust-lint"]) } }));
const before = keys([entry("docs", "1"), entry("packages", "1")], "t1");
const docsOnly = keys([entry("docs", "2"), entry("packages", "1")], "t2");
const code = keys([entry("docs", "1"), entry("packages", "2")], "t3");
assert.deepEqual([docsOnly[0] === before[0], docsOnly[1] === before[1]], [true, false]);
assert.deepEqual([code[0] === before[0], code[1] === before[1]], [false, false]);
assert.notEqual(treeWithout([entry("docs", "1", "blob")], ["docs"]), treeWithout([], ["docs"]), "only a folder is left out");

// Records of other runs, written by the workflow's own token, only.
const d = (login, run, keys) => ({ creator: { login }, environment: "would-skip-record", payload: { run, keys } });
assert.deepEqual([...recordsFrom([d("github-actions[bot]", "1", ["a"]), d("someone", "2", ["b"]), d("github-actions[bot]", "9", ["c"])], "9")], ["a"]);

// Which runs skip and which record.
assert.deepEqual(runKind("repository_dispatch", "pull_request"), { writes: true, maySkip: true });
assert.deepEqual(runKind("repository_dispatch", "push"), { writes: true, maySkip: false });
for (const event of ["", "push", "pull_request"]) assert.deepEqual(runKind("workflow_dispatch", event), { writes: false, maySkip: false });

// The whole report against a fake API.
const tree = "f".repeat(40);
async function run(over, store, conclusion = "success") {
  const lines = [], posts = [];
  const env = { EVENT_NAME: "repository_dispatch", EVENT: "pull_request", SHA: "a".repeat(40), ImageOS: "os", ImageVersion: "1",
    SOURCE: "o/s", GITHUB_REPOSITORY: "o/c", GITHUB_RUN_ID: "7", GITHUB_RUN_ATTEMPT: "1", GITHUB_SHA: "b".repeat(40), ...over };
  const gh = (args, opts = {}) => {
    const path = args.find((a) => a.startsWith("repos/"));
    if (args.includes("POST")) return posts.push(JSON.parse(opts.input).payload);
    if (path.includes("/git/trees/")) return JSON.stringify({ tree: [{ path: "packages", type: "tree", mode: "040000", sha: "p" }] });
    if (path.includes("/commits/")) return JSON.stringify({ commit: { tree: { sha: tree } } });
    if (path.includes("/jobs")) return JSON.stringify({ name: sample("native"), conclusion, started_at: "2026-01-01T00:00:00Z", completed_at: "2026-01-01T00:03:00Z" }) + "\n";
    return JSON.stringify(store);
  };
  await report({ env, ci, gh, git: () => "w\n", toolchain: async () => "r", log: (l) => lines.push(l) });
  return { lines, posts };
}
const first = await run({}, []);
assert.equal(first.posts.length, 1);
assert.match(first.lines.at(-1), /summary legs=1 skips=0 /);
const stored = [d("github-actions[bot]", "1", first.posts[0].keys)];
assert.match((await run({}, stored)).lines.join("\n"), /minutes=3\.0 result=success\n.*skips=1 minutes=3\.0 not-passed=0$/);
const red = await run({}, stored, "failure");
assert.match(red.lines.at(-1), /skips=1 .*not-passed=1$/);
assert.deepEqual(red.posts, [], "a failed job is not recorded");
for (const c of ["cancelled", null]) assert.deepEqual((await run({}, [], c)).posts, []);
assert.doesNotMatch((await run({ EVENT: "push" }, stored)).lines.join(), /minutes=/);
assert.equal((await run({ EVENT: "push" }, stored)).posts.length, 1, "a push run records");
assert.deepEqual((await run({ EVENT_NAME: "workflow_dispatch" }, stored)).posts, []);
assert.deepEqual((await run({ ImageVersion: "" }, stored)).posts, []);

// The job: started by the source repo's events only, runs no code of the source, and is the one that may write records.
const own = job("would-skip").text;
assert.match(own, /\n    if: .*!cancelled\(\) && github\.event_name == 'repository_dispatch' /);
assert.doesNotMatch(own, /checkout-private|uses: \.\/|actions\/cache/);
assert.match(own, /\n    continue-on-error: true\n/);
assert.deepEqual(jobs.filter((j) => /deployments: write/.test(j.text)).map((j) => j.id), ["would-skip"]);
assert.ok(!job("ci").needs.includes("would-skip"), "a report gates nothing");

console.log("would-skip: ok");
