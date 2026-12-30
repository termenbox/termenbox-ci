// node --test scripts/log-collect.test.mjs : the log collector run for real with openssl and a stand-in `gh`, and the
// workflow's list of followed workflows checked against the workflows that seal or finish a log.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const script = join(root, "scripts/log_collect.py");
const tmp = mkdtempSync(join(tmpdir(), "collect-"));
const priv = join(tmp, "priv.pem"), pub = join(tmp, "pub.pem");
const ok = (cmd, args, opts) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  assert.equal(r.status, 0, r.stderr);
  return r;
};
ok("openssl", ["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:3072", "-out", priv]);
ok("openssl", ["pkey", "-in", priv, "-pubout", "-out", pub]);

// The files of one sealed artifact, sealed the way the seal action does it.
let seq = 0;
function sealed(log, key = pub) {
  const d = join(tmp, "seal-" + seq++);
  mkdirSync(d);
  const k = ok("openssl", ["rand", "-hex", "32"]).stdout.trim();
  writeFileSync(join(d, "plain"), log);
  ok("openssl", ["pkeyutl", "-encrypt", "-pubin", "-inkey", key, "-pkeyopt", "rsa_padding_mode:oaep", "-out", join(d, "key.enc")], { input: k });
  ok("openssl", ["enc", "-aes-256-cbc", "-pbkdf2", "-salt", "-pass", "stdin", "-in", join(d, "plain"), "-out", join(d, "quiet.log.enc")], { input: k });
  return { "key.enc": join(d, "key.enc"), "quiet.log.enc": join(d, "quiet.log.enc") };
}
function zip(path, members) {
  ok("python3", ["-I", "-c", `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    for name, src in json.loads(sys.argv[2]).items():
        z.write(src, name)`, path, JSON.stringify(members)]);
}

// A stand-in gh over a state directory: state.json holds the artifacts, releases and the logs repo's visibility.
const FAKE_GH = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const dir = process.env.FAKE_GH, a = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
fs.appendFileSync(path.join(dir, "calls"), JSON.stringify({ token: process.env.GH_TOKEN, args: a }) + "\\n");
const lines = (xs) => xs.forEach((x) => console.log(JSON.stringify(x)));
const keep = (files) => files.forEach((f) => fs.copyFileSync(f, path.join(dir, "assets", path.basename(f))));
if (a[0] === "api") {
  const url = a.find((x) => x.startsWith("repos/"));
  let m;
  if ((m = /artifacts\\/(\\d+)\\/zip$/.exec(url))) process.stdout.write(fs.readFileSync(path.join(dir, m[1] + ".zip")));
  else if (/\\/artifacts\\?/.test(url)) lines(state.artifacts);
  else if (/\\/releases\\?/.test(url)) lines(state.releases);
  else console.log(String(state.private));
} else if (a[1] === "view") process.exit(state.releases.some((r) => r.tag_name === a[2]) ? 0 : 1);
else if (a[1] === "create" || a[1] === "upload") {
  const files = a.slice(3).filter((x) => x.startsWith("/"));
  if (state.fail === a[1] || files.some((f) => path.basename(f) === state.fail)) { console.log("secret-looking output of gh"); console.error("LOG TEXT in gh stderr"); process.exit(1); }
  keep(files);
  if (a[1] === "create") {
    state.releases.push({ tag_name: a[2], published_at: new Date().toISOString(), assets: [] });
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
  }
}
`;
const bin = join(tmp, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "gh"), FAKE_GH);
chmodSync(join(bin, "gh"), 0o755);

const KEY = readFileSync(priv, "utf8");
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();

// Runs the collector. `artifacts` maps an artifact name to its zip members (or [members, overrides]).
function collect({ artifacts = {}, releases = [], isPrivate = true, fail = "", env = {} } = {}) {
  const dir = join(tmp, "gh-" + seq++);
  mkdirSync(join(dir, "assets"), { recursive: true });
  const list = Object.entries(artifacts).map(([name, value], i) => {
    const [members, over] = Array.isArray(value) ? value : [value, {}];
    const id = over.id ?? 100 + i;
    zip(join(dir, id + ".zip"), members);
    return { id, name, size_in_bytes: 1000, expired: false, ...over };
  });
  writeFileSync(join(dir, "state.json"), JSON.stringify({ artifacts: list, releases, private: isPrivate, fail }));
  const runner = join(dir, "runner");
  mkdirSync(runner);
  const r = spawnSync("python3", ["-I", "-B", script], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`, FAKE_GH: dir, RUNNER_TEMP: runner, GH_TOKEN: "actions-token-value", LOGS_TOKEN: "logs-token-value",
      LOG_OPEN_KEY: KEY, RUN_ID: "42", SOURCE_REPO: "termenbox/termenbox-ci", ...env,
    },
  });
  const calls = existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n").map(JSON.parse) : [];
  const assets = Object.fromEntries(readdirSync(join(dir, "assets")).map((f) => [f, readFileSync(join(dir, "assets", f), "utf8")]));
  return { r, out: r.stdout + r.stderr, calls, assets, runner, of: (verb) => calls.filter((c) => c.args[0] === "release" && c.args[1] === verb) };
}

test("each sealed log becomes a scrubbed <job>.log in the release of the run", () => {
  const token = "ghp_" + "a1".repeat(18);
  const got = collect({
    artifacts: {
      "client-0-log-sealed": sealed(`building\nlogs-token-value\n${token}\n${KEY}\ndone client\n`),
      "browser-host-log-sealed": sealed(""),
      "coverage-report": { "a.txt": pub },
    },
  });
  assert.equal(got.r.status, 0, got.out);
  assert.deepEqual(Object.keys(got.assets).sort(), ["browser-host.log", "client-0.log"]);
  const log = got.assets["client-0.log"];
  assert.match(log, /building\n[\s\S]*done client/);
  assert.ok(!log.includes("logs-token-value") && !log.includes(token) && !log.includes(KEY.split("\n")[1]), "scrubbed");
  assert.equal(got.assets["browser-host.log"], "(empty log)\n");
  const [create] = got.of("create");
  assert.equal(create.args[2], "run-42");
  assert.deepEqual(create.args.slice(create.args.indexOf("-R"), create.args.indexOf("-R") + 2), ["-R", "termenbox/termenbox-ci-logs"]);
  assert.ok(!got.out.includes("done client") && !got.out.includes(KEY.split("\n")[1]), "no log text or key in the run log");
  assert.deepEqual(readdirSync(got.runner), [], "no key and no plaintext is left behind");
});

test("the logs repo is reached with its own token, the run's artifacts with the run's", () => {
  const got = collect({ artifacts: { "a-log-sealed": sealed("x\n") } });
  assert.equal(got.r.status, 0, got.out);
  for (const c of got.calls) {
    const logs = c.args.join(" ").includes("termenbox-ci-logs");
    assert.equal(c.token, logs ? "logs-token-value" : "actions-token-value", c.args.join(" "));
  }
});

test("artifact names are sanitised and zip member paths are never followed", () => {
  const s = sealed("x\n");
  const got = collect({
    artifacts: {
      "../../etc/pass wd-log-sealed": { ...s, "../evil": s["key.enc"] },
      ".._.._etc_pass_wd-log-sealed": s,
      "-R-log-sealed": s,
    },
  });
  assert.equal(got.r.status, 0, got.out);
  const names = Object.keys(got.assets).sort();
  assert.equal(names.length, 3, "names that collide stay apart");
  for (const n of names) assert.match(n, /^[A-Za-z0-9_][A-Za-z0-9._-]*\.log$/);
});

test("the newest artifact of a name wins, as after a re-run; an existing release is updated", () => {
  const got = collect({
    artifacts: { "job-log-sealed": [sealed("second attempt\n"), { id: 900 }], "job-log-sealed ": [sealed("x\n"), { name: "job-log-sealed", id: 5 }] },
    releases: [{ tag_name: "run-42", published_at: daysAgo(0), assets: [] }],
  });
  assert.equal(got.r.status, 0, got.out);
  assert.deepEqual(got.assets, { "job.log": "second attempt\n" });
  assert.equal(got.of("create").length, 0);
  assert.ok(got.of("upload")[0].args.includes("--clobber"));
});

test("an oversized, expired or unopenable artifact is left out; the others are kept and the run goes red without log text", () => {
  const other = join(tmp, "other.pem"), otherPub = join(tmp, "other.pub.pem");
  ok("openssl", ["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:3072", "-out", other]);
  ok("openssl", ["pkey", "-in", other, "-pubout", "-out", otherPub]);
  const got = collect({
    artifacts: {
      "good-log-sealed": sealed("fine\n"),
      "huge-log-sealed": [sealed("x\n"), { size_in_bytes: 10 ** 10 }],
      "gone-log-sealed": [sealed("x\n"), { expired: true }],
      "foreign-log-sealed": sealed("FOREIGN TEXT\n", otherPub),
      "hollow-log-sealed": { "other.txt": pub },
    },
  });
  assert.equal(got.r.status, 1);
  assert.deepEqual(Object.keys(got.assets), ["good.log"]);
  assert.match(got.out, /4 artifact\(s\) could not be read or kept/);
  assert.doesNotMatch(got.out, /FOREIGN|fine|Traceback/);
});

test("a long log keeps its end", () => {
  const got = collect({ artifacts: { "a-log-sealed": sealed("START\n" + "line\n".repeat(100) + "END\n") }, env: { MAX_LOG_BYTES: "100" } });
  assert.equal(got.r.status, 0, got.out);
  assert.match(got.assets["a.log"], /^\[\.\.\.cut\.\.\.\]\n[\s\S]*END\n$/);
  assert.doesNotMatch(got.assets["a.log"], /START/);
});

test("each log is published before the next one is opened, smallest first, so a later one cannot lose it", () => {
  const got = collect({
    artifacts: {
      "big-log-sealed": [sealed("big\n"), { size_in_bytes: 5000, id: 7 }],
      "small-log-sealed": [sealed("small\n"), { size_in_bytes: 10, id: 8 }],
    },
    fail: "big.log",
  });
  assert.equal(got.r.status, 1);
  assert.deepEqual(got.assets, { "small.log": "small\n" });
  const steps = got.calls.map((c) => c.args.join(" ")).filter((c) => /\/zip|release (create|upload) /.test(c))
    .map((c) => (c.includes("/zip") ? "open " + /artifacts\/(\d+)/.exec(c)[1] : c.split(" ")[1]));
  assert.deepEqual(steps, ["open 8", "create", "open 7", "upload"]);
  assert.match(got.out, /1 log\(s\) kept/);
  assert.doesNotMatch(got.out, /LOG TEXT|secret-looking|Traceback/);
});

test("a log that takes too long to scrub is left out, and so is what the time budget does not reach", () => {
  const long = sealed("a line of the log\n".repeat(100000));
  const slow = collect({ artifacts: { "a-log-sealed": long }, env: { SCRUB_SECONDS: "0.001" } });
  assert.equal(slow.r.status, 1, slow.out);
  assert.deepEqual(slow.assets, {});
  assert.match(slow.out, /1 artifact\(s\) could not be read or kept/);
  assert.doesNotMatch(slow.out, /a line of|Traceback/);
  const late = collect({ artifacts: { "a-log-sealed": long, "b-log-sealed": long }, env: { BUDGET_SECONDS: "0" } });
  assert.equal(late.r.status, 1, late.out);
  assert.match(late.out, /2 artifact\(s\) could not be read or kept/);
});

test("a failing gh prints none of its output", () => {
  const got = collect({ artifacts: { "a-log-sealed": sealed("x\n") }, fail: "create" });
  assert.equal(got.r.status, 1);
  assert.doesNotMatch(got.out, /LOG TEXT|secret-looking|Traceback/);
  assert.match(got.out, /log_collect: /);
  assert.deepEqual(readdirSync(got.runner), []);
});

test("nothing is uploaded when the logs repo is not private", () => {
  const got = collect({ artifacts: { "a-log-sealed": sealed("x\n") }, isPrivate: false });
  assert.equal(got.r.status, 1);
  assert.equal(got.of("create").length + got.of("upload").length, 0);
});

test("releases published more than 14 days ago are deleted, also on a run with nothing to keep", () => {
  const got = collect({
    releases: [
      // created_at of a release is its commit's date, so it must not decide
      { tag_name: "run-1", published_at: daysAgo(15), created_at: daysAgo(15), assets: [] },
      { tag_name: "run-2", published_at: daysAgo(13), created_at: daysAgo(400), assets: [] },
      { tag_name: "v1.0.0", published_at: daysAgo(400), assets: [] },
      { tag_name: "run-3", published_at: null, assets: [{ created_at: daysAgo(20) }] },
      { tag_name: "run-4", published_at: null, assets: [] },
    ],
  });
  assert.equal(got.r.status, 0, got.out);
  assert.deepEqual(got.of("delete").map((c) => c.args[2]), ["run-1", "run-3"]);
  for (const c of got.of("delete")) assert.ok(c.args.includes("--cleanup-tag") && c.args.includes("--yes"));
  assert.equal(got.of("create").length, 0, "no release without a log");
});

// The workflow's list against the workflow files.
const wfDir = join(root, ".github/workflows");
const workflows = () => Object.fromEntries(readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, readFileSync(join(wfDir, f), "utf8")]));
const collector = () => readFileSync(join(wfDir, "log-collect.yaml"), "utf8");
const listed = () => {
  const r = ok("python3", ["-I", "-c", `
import json, sys, yaml
d = yaml.safe_load(open(sys.argv[1]))
print(json.dumps(d[True]["workflow_run"]))`, join(wfDir, "log-collect.yaml")]);
  return JSON.parse(r.stdout);
};

// Names of the runs that can hold a sealed log: of every workflow that seals or finishes, or calls one that does. A file
// that is only ever called has no run of its own.
function needed(files) {
  const code = Object.fromEntries(Object.entries(files).map(([f, t]) => [f, t.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n")]));
  const has = new Set(Object.keys(code).filter((f) => /uses:\s*\S*\.github\/actions\/(seal|finish)(@|\s|$)/.test(code[f])));
  for (let grew = true; grew; ) {
    grew = false;
    for (const [f, t] of Object.entries(code)) {
      if (has.has(f)) continue;
      if ([...has].some((h) => new RegExp(`uses:\\s*\\S*\\.github/workflows/${h.replaceAll(".", "\\.")}(@|\\s|$)`).test(t))) { has.add(f); grew = true; }
    }
  }
  const callOnly = (t) => {
    const on = /^on:\s*\n((?:(?:[ \t].*)?\n)*)/m.exec(t);
    const events = on ? [...on[1].matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1]) : [];
    return events.length === 1 && events[0] === "workflow_call";
  };
  return [...has].filter((f) => !callOnly(code[f])).map((f) => /^name:\s*(.+?)\s*$/m.exec(code[f])[1].replace(/^['"]|['"]$/g, "")).sort();
}

test("the derivation follows reusable workflows to their callers", () => {
  const files = {
    "inner.yaml": "name: Inner\non:\n  workflow_call:\njobs:\n  a:\n    steps:\n      - uses: o/r/.github/actions/finish@abc\n",
    "outer.yaml": "name: Outer\non:\n  push:\njobs:\n  a:\n    uses: ./.github/workflows/inner.yaml\n",
    "local.yaml": "name: 'Local'\non:\n  push:\njobs:\n  a:\n    steps:\n      - uses: ./.github/actions/seal\n",
    "none.yaml": "name: None\non:\n  push:\njobs:\n  a:\n    steps:\n      # uses: ./.github/actions/seal\n      - run: true\n",
  };
  assert.deepEqual(needed(files), ["Local", "Outer"]);
});

test("every workflow that seals or finishes a log is followed", () => {
  const names = listed().workflows;
  const want = needed(workflows());
  assert.ok(want.includes("CI") && want.length > 5, "the derivation found the workflows");
  assert.deepEqual(want.filter((n) => !names.includes(n)), [], "add these to log-collect.yaml");
  const all = Object.values(workflows()).map((t) => /^name:\s*(.+?)\s*$/m.exec(t)?.[1]);
  assert.deepEqual(names.filter((n) => !all.includes(n)), [], "no listed name without a workflow");
});

test("the collector follows completed runs of main, never a fork's, and keeps its secrets out of the shell text", () => {
  const on = listed();
  assert.deepEqual(on.types, ["completed"]);
  assert.deepEqual(on.branches, ["main"]);
  const t = collector();
  assert.match(t, /head_repository\.full_name == github\.repository/);
  assert.match(t, /repository: termenbox\/termenbox-ci-logs/);
  // the dispatcher app writes the logs repo, narrowed to it; the reporter app must never, since it could then write the source
  assert.deepEqual([...t.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]).sort(), ["DISPATCHER_APP_ID", "DISPATCHER_APP_KEY", "LOG_OPEN_KEY"]);
  assert.match(t, /permissions: '\{"contents":"write"\}'/);
  for (const m of t.matchAll(/run:\s*(.*)/g)) assert.doesNotMatch(m[1], /\$\{\{/);
});
