// node --test scripts/seal-finish.test.mjs : the seal action and the seal and sealed-post steps of the finish action, run for real with
// openssl and a stand-in `gh`: a placeholder key keeps no log, a sealed log is opened only for a failed job or a test job,
// and a job name with no numeric suffix (browser-host) keeps its name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, cpSync, chmodSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const root = new URL("..", import.meta.url).pathname;
const stepScript = (action, id) => {
  const r = spawnSync("python3", ["-I", "-c", `
import sys, yaml
steps = yaml.safe_load(open(sys.argv[1]))["runs"]["steps"]
print([s for s in steps if s.get("id") == sys.argv[2]][0]["run"])`, join(root, ".github/actions", action, "action.yml"), id], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
const sh = (script, env, cwd) => spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], { env: { PATH: process.env.PATH, ...env }, cwd, encoding: "utf8" });

const tmp = mkdtempSync(join(tmpdir(), "seal-"));
const priv = join(tmp, "priv.pem"), pub = join(tmp, "pub.pem");
assert.equal(spawnSync("openssl", ["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:3072", "-out", priv]).status, 0);
assert.equal(spawnSync("openssl", ["pkey", "-in", priv, "-pubout", "-out", pub]).status, 0);

// A copy of the actions tree whose key file is the test key (or a placeholder), so the real key is never touched.
function tree(name, key) {
  const t = join(tmp, name);
  cpSync(join(root, ".github/actions"), join(t, ".github/actions"), { recursive: true });
  mkdirSync(join(t, ".github/keys"), { recursive: true });
  writeFileSync(join(t, ".github/keys/log-seal.pub.pem"), key);
  cpSync(join(root, "scripts/ci_failure.py"), join(mkdirSync(join(t, "scripts"), { recursive: true }) || join(t, "scripts"), "ci_failure.py"));
  return t;
}
function seal(t, runner, log, results) {
  mkdirSync(runner, { recursive: true });
  writeFileSync(join(runner, "quiet.log"), log);
  return sh(stepScript("seal", "seal"), { RUNNER_TEMP: runner, GITHUB_ACTION_PATH: join(t, ".github/actions/seal"), RESULTS: results ? "true" : "" });
}

const LOG = "test a::one ... ok\ntest a::two ... FAILED\nthe job's quiet log\n";

test("a placeholder public key keeps no log and no plaintext", () => {
  const t = tree("placeholder", "-----BEGIN PUBLIC KEY-----\nplaceholder\n-----END PUBLIC KEY-----\n");
  const runner = join(tmp, "r-placeholder");
  const r = seal(t, runner, LOG, true);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no seal key/);
  assert.deepEqual(readdirSync(join(runner, "sealed")), []);
  assert.equal(existsSync(join(runner, "quiet.log")), false);
});

test("a real key seals the log, marks a test job, and leaves no plaintext", () => {
  const t = tree("real", readFileSync(pub, "utf8"));
  const runner = join(tmp, "r-real");
  const r = seal(t, runner, LOG, true);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readdirSync(join(runner, "sealed")).sort(), ["key.enc", "quiet.log.enc", "results"]);
  assert.equal(existsSync(join(runner, "quiet.log")), false);
  assert.equal(readFileSync(join(runner, "sealed/quiet.log.enc")).includes("quiet log"), false);
  const plain = seal(t, join(tmp, "r-plain"), LOG, false);
  assert.equal(plain.status, 0, plain.stderr);
  assert.deepEqual(readdirSync(join(tmp, "r-plain/sealed")).sort(), ["key.enc", "quiet.log.enc"]);
});

test("the aggregating job opens a failed job, a test job and nothing else; browser-host keeps its name", () => {
  const t = tree("agg", readFileSync(pub, "utf8"));
  const runner = join(tmp, "r-agg");
  mkdirSync(join(runner, "sealed"), { recursive: true });
  for (const [stem, results, log] of [["client-0", true, LOG], ["browser-host", false, "step: x\nerror: it broke\n"], ["sbom-0", false, LOG], ["edition-proofs-0", false, LOG], ["unlisted-0", true, LOG]]) {
    const r = join(tmp, "s-" + stem);
    const out = seal(t, r, log, results);
    assert.equal(out.status, 0, out.stderr);
    cpSync(join(r, "sealed"), join(runner, "sealed", stem + "-log-sealed"), { recursive: true });
  }
  // a stand-in gh: `issue list` answers with an open issue, `issue comment` records the body it was given
  const bin = join(tmp, "bin"); mkdirSync(bin, { recursive: true });
  const posted = join(tmp, "posted.txt");
  writeFileSync(join(bin, "gh"), `#!/bin/sh
case "$1 $2" in
  "issue list") echo 5 ;;
  "issue comment") while [ $# -gt 0 ]; do [ "$1" = --body-file ] && { cat "$2" >> "${posted}"; echo "=====" >> "${posted}"; }; shift; done ;;
  "api"*) echo 3 ;;
esac
exit 0
`);
  chmodSync(join(bin, "gh"), 0o755);
  const needs = JSON.stringify({ client: { result: "success" }, "browser-host": { result: "failure" }, sbom: { result: "success" }, "edition-proofs": { result: "skipped" } });
  const env = {
    PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: runner, GITHUB_ACTION_PATH: join(t, ".github/actions/finish"),
    OPEN_KEY: readFileSync(priv, "utf8"), LOG_KEY: "test-log-key", NEEDS: needs, SHA: "a".repeat(40), RUN_URL: "https://example.invalid/runs/9",
    GH_TOKEN: "dummy", APP_ID: "", APP_KEY: "", GH_REPO: "termenbox/termenbox-source", SCRUB_SECRETS: "",
  };
  const r = sh(stepScript("finish", "sealed-post"), env);
  assert.equal(r.status, 0, r.stderr);
  const text = existsSync(posted) ? readFileSync(posted, "utf8") : "";
  assert.match(text, /\*\*client\*\* results on `a{40}`/, "a test job that passed gets its results comment");
  assert.match(text, /\*\*browser-host\*\*/, "the job name keeps its hyphen: browser-host, not browser");
  assert.match(text, /it broke/);
  assert.doesNotMatch(text, /sbom/, "a passed job with no results marker is not opened");
  assert.doesNotMatch(text, /edition-proofs/, "a skipped job is not opened");
  assert.doesNotMatch(text, /unlisted/, "a sealed log of a job that is not in needs is not opened");
  assert.equal(existsSync(join(runner, "results-out")), false, "no encrypted results are written");
  assert.equal(existsSync(join(runner, "open.key")), false, "the private key is removed");
});

test("a sealed log opened with the wrong private key posts nothing; the right key posts it", () => {
  const t = tree("wrong", readFileSync(pub, "utf8"));
  const other = join(tmp, "other.pem");
  assert.equal(spawnSync("openssl", ["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:3072", "-out", other]).status, 0);
  const bin = join(tmp, "bin-wrong"); mkdirSync(bin, { recursive: true });
  const run = (tag, key) => {
    const runner = join(tmp, "r-wrong-" + tag), posted = join(tmp, "posted-" + tag + ".txt");
    mkdirSync(join(runner, "sealed"), { recursive: true });
    const r0 = join(tmp, "s-wrong-" + tag);
    assert.equal(seal(t, r0, "error: x\n", false).status, 0);
    cpSync(join(r0, "sealed"), join(runner, "sealed/job-0-log-sealed"), { recursive: true });
    writeFileSync(join(bin, "gh"), `#!/bin/sh\ncase "$1 $2" in\n  "issue list") echo 5 ;;\n  "issue comment") while [ $# -gt 0 ]; do [ "$1" = --body-file ] && cat "$2" >> "${posted}"; shift; done ;;\nesac\nexit 0\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const r = sh(stepScript("finish", "sealed-post"), { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: runner, GITHUB_ACTION_PATH: join(t, ".github/actions/finish"), OPEN_KEY: readFileSync(key, "utf8"), NEEDS: JSON.stringify({ job: { result: "failure" } }), SHA: "a".repeat(40), RUN_URL: "u", GH_TOKEN: "d", APP_ID: "", APP_KEY: "", GH_REPO: "x/y", SCRUB_SECRETS: "" });
    assert.equal(r.status, 0, r.stderr);
    return existsSync(posted) ? readFileSync(posted, "utf8") : "";
  };
  assert.match(run("right", priv), /error: x/, "the right key opens it and posts");
  assert.equal(run("other", other), "", "the wrong key posts nothing");
});

test("the sealed logs are downloaded on a green run too, so a test job's results are posted", () => {
  const r = spawnSync("python3", ["-I", "-c", `
import sys, yaml
steps = yaml.safe_load(open(sys.argv[1]))["runs"]["steps"]
print([s for s in steps if s.get("id") == "sealed-download"][0]["if"])`, join(root, ".github/actions/finish/action.yml")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /status/);
  assert.match(r.stdout, /inputs\.needs != ''/);
  assert.match(r.stdout, /inputs\.open-key != ''/);
});

const finishSeal = (t, runner, log, results, secrets = "") => {
  mkdirSync(runner, { recursive: true });
  writeFileSync(join(runner, "quiet.log"), log);
  return sh(stepScript("finish", "seal"), { RUNNER_TEMP: runner, GITHUB_ACTION_PATH: join(t, ".github/actions/finish"), RESULTS: results ? "true" : "", SCRUB_SECRETS: secrets });
};
const open = (dir) => {
  const k = spawnSync("openssl", ["pkeyutl", "-decrypt", "-inkey", priv, "-pkeyopt", "rsa_padding_mode:oaep", "-in", join(dir, "key.enc")], { encoding: "utf8" });
  assert.equal(k.status, 0, k.stderr);
  const r = spawnSync("openssl", ["enc", "-d", "-aes-256-cbc", "-pbkdf2", "-pass", "stdin", "-in", join(dir, "quiet.log.enc")], { input: k.stdout, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

test("finish scrubs the job's secrets, seals to the public key and marks its artifact as already reported", () => {
  const t = tree("finish", readFileSync(pub, "utf8"));
  const runner = join(tmp, "r-finish");
  const r = finishSeal(t, runner, "before plainsecretvalue after\njsonsecretvalue\n", true, '{"A":"jsonsecretvalue"}');
  assert.equal(r.status, 0, r.stderr);
  const d = join(runner, "sealed-own");
  assert.deepEqual(readdirSync(d).sort(), ["key.enc", "own-report", "quiet.log.enc", "results"]);
  assert.equal(open(d), "before plainsecretvalue after\n[redacted]\n");
  assert.equal(existsSync(join(runner, "quiet.log")), false);
  const lines = finishSeal(t, join(tmp, "r-finish-lines"), "before plainsecretvalue after\n", false, "plainsecretvalue\n");
  assert.equal(lines.status, 0, lines.stderr);
  assert.equal(open(join(tmp, "r-finish-lines/sealed-own")), "before [redacted] after\n");
  assert.deepEqual(readdirSync(join(tmp, "r-finish-lines/sealed-own")).sort(), ["key.enc", "own-report", "quiet.log.enc"]);
});

test("finish seals nothing of a log it could not scrub", () => {
  const t = tree("noscrub", readFileSync(pub, "utf8"));
  writeFileSync(join(t, "scripts/ci_failure.py"), "raise SystemExit(1)\n");
  const runner = join(tmp, "r-noscrub");
  const r = finishSeal(t, runner, "unscrubbed text\n", false);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(open(join(runner, "sealed-own")), /unscrubbed/);
});

test("the aggregating job posts nothing for a finish job's artifact, failed or a test job", () => {
  const t = tree("own", readFileSync(pub, "utf8"));
  const runner = join(tmp, "r-own"), posted = join(tmp, "posted-own.txt");
  const r0 = join(tmp, "s-own");
  assert.equal(finishSeal(t, r0, LOG, true).status, 0);
  cpSync(join(r0, "sealed-own"), join(runner, "sealed/static-0-log-sealed"), { recursive: true });
  const bin = join(tmp, "bin-own"); mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$@" >> "${posted}"\n[ "$1 $2" = "issue list" ] && echo 5\nexit 0\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const r = sh(stepScript("finish", "sealed-post"), { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: runner, GITHUB_ACTION_PATH: join(t, ".github/actions/finish"), OPEN_KEY: readFileSync(priv, "utf8"), NEEDS: JSON.stringify({ static: { result: "failure" } }), SHA: "a".repeat(40), RUN_URL: "u", GH_TOKEN: "d", APP_ID: "", APP_KEY: "", GH_REPO: "x/y", SCRUB_SECRETS: "" });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(readFileSync(posted, "utf8"), /issue comment/);
});

test("neither action encrypts with a shared key; finish keeps the unused key input and uploads only the sealed log", () => {
  const r = spawnSync("python3", ["-I", "-c", `
import sys, yaml, json
print(json.dumps(yaml.safe_load(open(sys.argv[1]))))`, join(root, ".github/actions/finish/action.yml")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const a = JSON.parse(r.stdout);
  assert.equal(a.inputs.key.required, false);
  const steps = JSON.stringify(a.runs.steps);
  assert.doesNotMatch(steps, /LOG_KEY|inputs\.key|-encrypted/);
  assert.deepEqual(a.runs.steps.filter((s) => s.uses?.startsWith("actions/upload-artifact@")).map((s) => s.with.name), ["${{ inputs.name }}-log-sealed"]);
});

// Two uses with one stem in one run upload one artifact name, and the second upload fails. A job's stems are expanded over its
// matrix where that is readable here (a matrix built at run time counts as its first job), and a called workflow of this repo
// shares the caller's run.
test("no two seal or finish uses of a run share a stem", () => {
  const r = spawnSync("python3", ["-I", "-c", `
import collections, glob, itertools, os, re, sys, yaml
flows = {os.path.basename(f): yaml.safe_load(open(f)) for f in glob.glob(sys.argv[1] + "/*.y*ml")}

def cells(job):
    m = (job.get("strategy") or {}).get("matrix")
    if not isinstance(m, dict):
        return [{}]
    axes = {k: v for k, v in m.items() if k not in ("include", "exclude") and isinstance(v, list)}
    out = [dict(zip(axes, v)) for v in itertools.product(*axes.values())] if axes else []
    if isinstance(m.get("include"), list):
        out += m["include"]
    return out or [{}]

def stems(flow):
    for name, job in (flows[flow].get("jobs") or {}).items():
        called = re.search(r"/workflows/([^/@]+)", job.get("uses", ""))
        if called and called.group(1) in flows and (job["uses"].startswith("./") or job["uses"].startswith("termenbox/termenbox-ci/")):
            yield from stems(called.group(1))
        for step in job.get("steps", []):
            if not re.search(r"/actions/(seal|finish)(@|$)", step.get("uses", "")):
                continue
            for i, cell in enumerate(cells(job)):
                stem = re.sub(r"[$][{][{] *strategy[.]job-index *[}][}]", str(i), step["with"]["name"])
                stem = re.sub(r"[$][{][{] *matrix[.]([A-Za-z0-9_-]+) *[}][}]", lambda x: str(cell.get(x.group(1), x.group(0))), stem)
                yield stem, name

seen = 0
for flow in sorted(flows):
    by = collections.defaultdict(list)
    for stem, job in stems(flow):
        by[stem].append(job)
        seen += 1
    for stem, jobs in by.items():
        if len(jobs) > 1:
            print(flow, stem, *jobs)
assert seen > 50, "the walk found too few uses"
`, join(root, ".github/workflows")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "");
});

// The public log guard. A step is loud unless its shell is the silent one: its own `shell:`, else the job's default, else
// the workflow's. A composite action has no default. Every loud step, and every action from outside this repo, is named
// below with what makes its output fit for a public log; a new one fails until a reviewer names it. Keys are
// `file :: job :: step` (the step's name, else its id, else its first command line).
const BOTH = (files, job, step) => files.split(" ").map((f) => `${f} :: ${job} :: ${step}`);
const BENCH = "acp-adapter-overhead acp-spike-bench files-bench fleet-scale-bench latency-bench passthrough-bench tenon-browser-bench";
const LOUD = {
  "fixed text, ref names and commit ids; the clone and checkout output is discarded": [
    ...BOTH(`${BENCH} redact-bench ship-drill-bench transcript-bench`, "bench", "Check out the ref"),
    ...BOTH("browser-bench mux-bench", "bench", "Check out both refs"),
    "coverage :: coverage :: Check out the ref",
    "install-protection :: install :: Check out the ref",
    "tenon-parity :: parity :: Check out the ref",
    "tenon-phone-build :: build :: Check out the ref",
    "ship-drill :: drill :: Check out the source ref",
    "build :: build :: Check out the source",
  ],
  "all output goes to a file that is sealed or dropped": [
    "acp-adapter-overhead :: bench :: Install the Node adapter and claude, build the server (output withheld)",
    "acp-spike-bench :: bench :: Install the Node adapter and claude, build the spike (output withheld)",
    "browser-bench :: bench :: Build both servers and the client of ref B (output withheld)",
    "build :: build :: Start the sshd test hosts (output withheld)",
    "build :: build :: Build and test (output withheld)",
    "files-bench :: bench :: Build the release server and the e2e bundle (output withheld)",
    "fleet-scale-bench :: bench :: Build the e2e bundle (output withheld)",
    "install-protection :: install :: Build the server (output withheld)",
    "latency-bench :: bench :: Build the server and the e2e bundle (output withheld)",
    "mux-bench :: bench :: Build both daemons (output withheld)",
    "passthrough-bench :: bench :: Build the server (output withheld)",
    "redact-bench :: bench :: Build the server tests (output withheld)",
    "ship-drill-bench :: bench :: Build the drill test (output withheld)",
    "ship-drill-bench :: bench :: Start an S3 server with throwaway keys (output withheld)",
    "ship-drill :: drill :: Build the drill test (output withheld)",
    "tenon-browser-bench :: bench :: Build the pinned tmux (pinned sources, static)",
    "tenon-browser-bench :: bench :: Build the wasm core, the server and the client(s) (output withheld)",
    "tenon-parity :: parity :: Build the wasm core, the server and the client(s) (output withheld)",
    "tenon-phone-build :: build :: Build the wasm core and both clients (output withheld)",
    "transcript-bench :: bench :: Build the server with symbols (output withheld)",
  ],
  "moves the output files into the sealed log": [
    ...BOTH(`${BENCH} mux-bench redact-bench`, "bench", "Gather the log"),
    "browser-bench :: bench :: Gather the log",
    "build :: build :: Gather the log",
    "coverage :: coverage :: Gather the per-file detail",
    "install-protection :: install :: Gather the log",
    "ship-drill-bench :: bench :: Gather the log",
    "ship-drill :: drill :: Gather the log",
    "tenon-parity :: parity :: Gather the log",
    "tenon-phone-build :: build :: Gather the log",
    "transcript-bench :: bench :: Stop and gather the log",
  ],
  "packs or encrypts run files; tar output is discarded or names fixed paths": [
    "ci :: rust-build :: pack", "ci :: e2e :: pack", "ci :: browsers :: pack", "ci :: browsers-real :: pack",
    "ci :: security-surface :: pack", "ci :: sbom :: pack", "cold-probe :: probe :: pack", "dialog-videos :: render :: pack",
    "docs-media :: render :: pack", "latency-bench :: bench :: pack", "tenon-phone-build :: build :: Pack and encrypt",
  ],
  "compares exit codes or counts": [
    ...BOTH(`${BENCH} browser-bench mux-bench redact-bench ship-drill-bench`, "bench", "Result"),
    "build :: build :: Result", "coverage :: coverage :: Result", "install-protection :: install :: Result",
    "ship-drill :: drill :: Result", "tenon-parity :: parity :: Result", "tenon-phone-build :: build :: Result",
    "transcript-bench :: bench :: Result",
  ],
  "prints the number rows of a source script, its other output to a sealed file: numbers by that script's contract": [
    "acp-adapter-overhead :: bench :: Run the bench (numbers only)",
    "acp-spike-bench :: bench :: Run the bench (numbers only)",
    "browser-bench :: bench :: Run browser-real, interleaved (output withheld except the numbers)",
    "ci :: decision-speed :: Read the meter (numbers only)",
    "files-bench :: bench :: Run the scenarios (output withheld except the readings)",
    "fleet-scale-bench :: bench :: Run the fleet, interleaved (output withheld except the rows)",
    "install-protection :: install :: Install and probe (summary only)",
    "latency-bench :: bench :: Run the probe across the link (output withheld except the tables)",
    "mux-bench :: bench :: Run the load, interleaved",
    "mux-bench :: bench :: Stage bench and per-key profile (ref B; output withheld)",
    "mux-bench :: bench :: Instruction counts of the read paths (ref B; counts only)",
    "mux-bench :: bench :: Medians",
    "passthrough-bench :: bench :: Run the bench (numbers only)",
    "redact-bench :: bench :: Run the bench (rows only)",
    "ship-drill-bench :: bench :: Run the drill, interleaved (output withheld except the rows)",
    "ship-drill :: drill :: Run the drill",
    "tenon-browser-bench :: bench :: Run the probe, interleaved (output withheld except the rows)",
    "transcript-bench :: bench :: Start the side server over the panes and transcripts",
    "transcript-bench :: bench :: Measure two phases",
    "transcript-bench :: bench :: Where the CPU went (perf)",
  ],
  "a muscardin script's own output: fit by that script's contract": ["muscardin :: run :: Run the script"],
  "numbers or case names that are public on purpose": [
    "coverage :: coverage :: Rust coverage per crate (output withheld)", "coverage :: coverage :: JS coverage per package (output withheld)",
    "coverage :: coverage :: Exit codes (no names, no output)", "coverage :: coverage :: Summary, one line per crate or package",
    "coverage :: coverage :: Passing-test list (vitest packages)",
    "tenon-parity :: parity :: Run the suite (output withheld except the counts and the failing case names)",
  ],
  "read by the approver: the plan's result and the source issue that holds it": ["deploy-honeycomb :: plan :: Post the plan"],
  "installs public tools": [
    "coverage :: coverage :: Install tmux (end-to-end tests drive real sessions)", "tenon-browser-bench :: bench :: Install wasm-pack",
    "tenon-parity :: parity :: Install wasm-pack", "tenon-phone-build :: build :: Install wasm-pack",
    "transcript-bench :: bench :: Install tmux and perf", "security-sweep :: tools :: Install the pinned tools",
    "security-sweep :: sweep :: Install the pinned tools", "zoom-probe :: probe :: Install Playwright",
    "mux-bench :: bench :: Probe the instruction counters (a fixed C workload; counts only)",
  ],
  "public code on public data only": [
    "zoom-probe :: probe :: Write the probe", "zoom-probe :: probe :: Run the probe", "deploy-worker :: deploy :: Test the event mapping",
    "control-status-probe :: publish :: Check the shape of the history, then publish it",
    ...["Every workflow and action file parses", "Every action reference is a full commit", "Every self-reference names one commit of main",
      "The release gates carry their token", "No retired personal token is read", "No release or deploy workflow uses the apt-cached action",
      "No job keeps the source token in .git/config", "Comments name nothing internal", "No key after pull request code in a job", "One approval per run",
      "Registry build caches carry the release channel", "Pages deployments share one concurrency group", "The ready flow runs one shape, silently",
      "The sweep's checks read this repo", "No untrusted trigger reaches a secret or an unguarded write token", "No fuzzer or audit job publishes its output",
      "Lint the workflows", "Tests of the checks and of the Worker triggers", "Tests of the release scripts"].map((s) => `repo-checks :: checks :: ${s}`),
  ],
  "fixed text, commit ids, versions and public addresses": [
    "ci-daily :: dispatch :: Dispatch ci.yaml on the head of develop", "ci-image :: gate :: g", "ci-image :: ci :: Say when the digest moved",
    "ci-shuffle :: seeds :: pick", "ci :: changes :: Matrices", "ci :: ci :: docs",
    "ci :: would-skip :: Report the jobs that had passed on the same inputs",
    ...BOTH("deploy-pages publish-wiki release-beta release-freeze release-resign release-stable", "approve", 'echo "approved"'),
    "deploy-pages :: deploy :: Find the commit of the release tag", "deploy-pages :: deploy :: Give the deploy ref check the master and the tag the checkout fetched",
    "deploy-pages :: verify-origin :: Read the origin", "release-build :: verify-origin :: Read the origin",
    "release-build :: deploy :: Give the deploy ref check the master the checkout fetched", "publish-wiki :: wiki :: Find the release commit",
    "release-stable :: full-ci :: A green full run of this commit, or one started now", "release-beta :: apk :: Start the APK build",
    "release-stable :: apk :: Start the APK build", "deploy-site :: gate :: g", "leak-test :: leak :: Resolve develop",
    "deploy-worker :: deploy :: Account id is set", "deploy-worker :: deploy :: Deploy", "deploy-worker :: deploy :: Set the Worker secrets",
    "deploy-worker :: deploy :: Health", "log-collect :: collect :: Keep the sealed logs", "secret-check :: check :: Check this environment's secrets",
    "token-check :: check :: Check every token", "security-sweep :: state :: read", "security-sweep :: tools :: Run the tools",
    "security-sweep :: sweep :: Run the sweep", "security-sweep :: report :: Post the counts and the failing names",
    "muscardin :: run :: Check the inputs", "muscardin :: run :: Open /dev/kvm to the runner user", "muscardin :: sign :: Check the manifest",
    "muscardin :: sign :: Sign the manifest", "install-protection :: install :: Check the mode", "ship-drill :: drill :: Check the inputs",
    "ship-drill :: drill :: Write the drill settings and the key (the only step that sees the secrets)",
  ],
  "this repo's actions: fixed text, commit ids, counts and a transport error with the token removed": [
    "app-token :: composite :: mint", "apt-cached :: composite :: Name the apt cache", "apt-cached :: composite :: Install the apt packages",
    "checkout-private :: composite :: set +x", "finish :: composite :: fail", "finish :: composite :: results", "finish :: composite :: post",
    "finish :: composite :: sealed-post", "finish :: composite :: seal", "post-status :: composite :: [ -n \"$APP_ID\" ] && [ -n \"$APP_KEY\" ] &&",
    "release-tools :: composite :: dest=\"$RUNNER_TEMP/release-tools\"", "rerun-failed :: composite :: rerun", "seal :: composite :: fail",
    "seal :: composite :: seal", "setup-quiet :: composite :: SUDO=\"\"; [ \"$(id -u)\" = 0 ] || SUDO=sudo",
  ],
};
const USES = {
  "reads no private input or prints only versions, keys and counts": [
    "actions/cache/restore", "actions/cache/save", "actions/checkout", "actions/download-artifact", "actions/setup-java", "actions/setup-node",
    "actions/upload-artifact", "docker/login-action", "docker/setup-buildx-action", "dtolnay/rust-toolchain", "hashicorp/setup-terraform",
    "pnpm/action-setup",
  ],
  "a source action, silent by its own scripts": [
    "./.github/actions/build-client", "./.github/actions/deploy-pages", "./.github/actions/pnpm-restore", "./.github/actions/tenon-wasm",
  ],
  "quiet by the inputs another test pins": ["docker/build-push-action"],
  "a workflow of this repo, whose steps this guard reads": ["./.github/workflows/deploy-pages.yaml", "./.github/workflows/release-build.yaml"],
  "open until confirmed on a real run": ["Swatinem/rust-cache"],
};

// { loud: keys of the loud steps, uses: actions from outside this repo } of { file stem or action name: parsed YAML }
function publicOutput(docs) {
  const loud = [], uses = new Set(), pins = {};
  for (const [file, d] of Object.entries(docs)) {
    const jobs = d.jobs || { composite: { steps: d.runs?.steps || [] } };
    for (const [job, j] of Object.entries(jobs)) {
      if (j.uses && !j.uses.startsWith("termenbox/termenbox-ci/")) uses.add(j.uses.split("@")[0]);
      for (const s of j.steps || []) {
        if (s.uses && !s.uses.startsWith("termenbox/termenbox-ci/")) uses.add(s.uses.split("@")[0]);
        if (s.run === undefined) continue;
        const shell = s.shell || j.defaults?.run?.shell || d.defaults?.run?.shell || "";
        if (shell === "quiet {0}") continue;
        const first = s.run.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("#")) || "";
        const key = `${file} :: ${job} :: ${s.name || s.id || first.slice(0, 40).trim()}`;
        loud.push(key);
        pins[key] = createHash("sha256").update(`${shell}\n${s.run}`).digest("hex").slice(0, 16);
      }
    }
  }
  return { loud, uses: [...uses], pins };
}
const allDocs = () => {
  const r = spawnSync("python3", ["-I", "-c", `
import glob, json, os, sys, yaml
out = {}
for f in glob.glob(sys.argv[1] + "/workflows/*.y*ml"):
    out[os.path.basename(f).rsplit(".", 1)[0]] = yaml.safe_load(open(f))
for f in glob.glob(sys.argv[1] + "/actions/*/action.y*ml"):
    out[os.path.basename(os.path.dirname(f))] = yaml.safe_load(open(f))
for d in out.values():
    d.pop(True, None)  # the key \`on\` reads as a boolean
print(json.dumps(out, default=str))`, join(root, ".github")], { encoding: "utf8", maxBuffer: 1 << 26 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
const unlisted = (found, list) => found.filter((k) => !Object.values(list).flat().includes(k));
const stale = (found, list) => Object.values(list).flat().filter((k) => !found.includes(k));

test("every loud step of a workflow or action is named with a reason", () => {
  const { loud } = publicOutput(allDocs());
  assert.deepEqual(unlisted(loud, LOUD), [], "a loud step: give it `shell: quiet {0}`, or name it in LOUD");
  assert.deepEqual(stale(loud, LOUD), [], "an entry of LOUD names no loud step");
  assert.deepEqual(loud.filter((k, i) => loud.indexOf(k) !== i), [], "two loud steps share a key: give one its own name");
});

// A name alone would let a listed step change what it prints, so each body is pinned too. After reading a changed step,
// put its new hash in fixtures/loud-steps.json (the failure shows it).
test("no named loud step changed since it was read", () => {
  const pinned = JSON.parse(readFileSync(join(root, "scripts/fixtures/loud-steps.json"), "utf8"));
  assert.deepEqual(publicOutput(allDocs()).pins, pinned);
});

test("every action from outside this repo is named with a reason", () => {
  const { uses } = publicOutput(allDocs());
  assert.deepEqual(unlisted(uses, USES), []);
  assert.deepEqual(stale(uses, USES), []);
});

test("the guard sees a new loud step however it is written", () => {
  const quiet = { defaults: { run: { shell: "quiet {0}" } } };
  const found = publicOutput({
    a: { ...quiet, jobs: { j: { steps: [{ shell: "bash", run: "node e2e/x.mjs >> quiet.log; cat quiet.log" }, { name: "silent", run: "make" }] } } },
    b: { jobs: { j: { steps: [{ name: "no default", run: "make" }, { uses: "some/action@abc" }] } } },
    c: { jobs: { j: { ...quiet, steps: [{ name: "job default", run: "make" }] } } },
    e: { jobs: { j: { uses: "other/repo/.github/workflows/w.yaml@abc" } } },
    d: { runs: { steps: [{ name: "composite", shell: "sh", run: "make" }] } },
  });
  assert.deepEqual(found.loud, ["a :: j :: node e2e/x.mjs >> quiet.log; cat quiet.l", "b :: j :: no default", "d :: composite :: composite"]);
  assert.deepEqual(unlisted(found.loud, LOUD), found.loud);
  assert.deepEqual(unlisted(found.uses, USES), ["some/action", "other/repo/.github/workflows/w.yaml"]);
});

const workflow = (name) => {
  const r = spawnSync("python3", ["-I", "-c", `
import sys, yaml, json
print(json.dumps(yaml.safe_load(open(sys.argv[1]))))`, join(root, ".github/workflows", name)], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
const uploads = (job) => job.steps.filter((s) => s.uses?.startsWith("actions/upload-artifact@")).map((s) => s.with.name);
const sealNames = (job) => job.steps.filter((s) => /\/actions\/seal@/.test(s.uses || "")).map((s) => s.with.name);

test("the supply chain, SBOM and comment steps run in the silent shell", () => {
  const { jobs, defaults } = workflow("ci.yaml");
  assert.equal(defaults.run.shell, "quiet {0}");
  assert.equal(jobs["supply-chain"].steps.filter((s) => /cargo-deny-action/.test(s.uses || "")).length, 0);
  const deny = jobs["supply-chain"].steps.filter((s) => /cargo-deny"? --manifest-path/.test(s.run || ""));
  assert.equal(deny.length, 2);
  const sbom = jobs.sbom.steps.find((s) => s.name === "SBOM of each binary");
  const post = jobs["security-surface-comment"].steps.find((s) => s.name === "Comment when an edge path changed");
  for (const s of [...deny, sbom, post]) assert.equal(s.shell, undefined, s.name);
  assert.ok(jobs["security-surface-comment"].steps.some((s) => /\/actions\/setup-quiet@/.test(s.uses || "")));
});

test("timings, SBOMs and the surface comment leave their job sealed; only the job with no source code opens one", () => {
  const { jobs } = workflow("ci.yaml");
  assert.ok(!uploads(jobs["rust-build"]).includes("rust-build-timings"));
  assert.deepEqual(uploads(jobs.sbom), []);
  assert.deepEqual(uploads(jobs["security-surface"]), []);
  for (const name of ["rust-build", "sbom", "security-surface"]) {
    assert.ok(sealNames(jobs[name]).some((n) => n.endsWith("-files")), name);
    assert.doesNotMatch(JSON.stringify(jobs[name]), /LOG_OPEN_KEY/, name);
    const pack = jobs[name].steps.find((s) => s.id === "pack");
    assert.match(pack.run, /::warning::the run files of this job were not kept/, name);
  }
  const comment = jobs["security-surface-comment"];
  assert.match(JSON.stringify(comment), /LOG_OPEN_KEY/);
  assert.doesNotMatch(JSON.stringify(comment), /checkout-private/);
});

test("every step that packs run files says when they are not kept", () => {
  const packs = Object.values(workflow("ci.yaml").jobs).flatMap((j) => j.steps || []).filter((s) => s.id === "pack");
  assert.ok(packs.length >= 6, String(packs.length));
  for (const s of packs) assert.match(s.run, /::warning::the run files of this job were not kept/);
});

test("the sealed surface comment is opened and posted", () => {
  const { jobs } = workflow("ci.yaml");
  const t = tree("surface", readFileSync(pub, "utf8"));
  const producer = join(tmp, "r-surface"), consumer = join(tmp, "r-surface-post");
  mkdirSync(join(producer, "surface"), { recursive: true });
  writeFileSync(join(producer, "surface/comment.md"), "<!-- security-surface-check -->\nbody\n");
  const pack = jobs["security-surface"].steps.find((s) => s.id === "pack");
  assert.equal(sh(pack.run, { RUNNER_TEMP: producer, GITHUB_OUTPUT: join(producer, "out") }).status, 0);
  assert.equal(sh(stepScript("seal", "seal"), { RUNNER_TEMP: producer, GITHUB_ACTION_PATH: join(t, ".github/actions/seal"), RESULTS: "" }).status, 0);
  cpSync(join(producer, "sealed"), join(consumer, "surface-sealed"), { recursive: true });
  const open = jobs["security-surface-comment"].steps.find((s) => s.name === "Open the sealed comment");
  const r = sh(open.run, { RUNNER_TEMP: consumer, LOG_OPEN_KEY: readFileSync(priv, "utf8") });
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(join(consumer, "surface/comment.md"), "utf8"), /^<!-- security-surface-check -->\nbody/);
});

test("the image build writes no summary, record or provenance", () => {
  const s = workflow("ci-image.yaml").jobs.ci.steps.find((x) => x.uses?.startsWith("docker/build-push-action@"));
  assert.equal(s.env.DOCKER_BUILD_SUMMARY, "false");
  assert.equal(s.env.DOCKER_BUILD_RECORD_UPLOAD, "false");
  assert.equal(s.with.provenance, false);
});

const stepsOf = (file, job) => workflow(file).jobs[job].steps;
const secretNames = (x) => [...JSON.stringify(x ?? {}).matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]);

// A later step's environment can be read by source code that ran earlier in the job, so these jobs hand their last step
// nothing that code did not already have.
test("the closing step of these jobs gets no secret beyond the job's own environment", () => {
  for (const [file, job] of [["control-status-probe.yaml", "probe"], ["telemetry-canary.yaml", "canary"], ["deploy-control.yaml", "deploy"],
    ["deploy-control-staging.yaml", "deploy"], ["deploy-telemetry-receiver.yaml", "terraform"], ["deploy-honeycomb.yaml", "plan"], ["deploy-honeycomb.yaml", "apply"]]) {
    const j = workflow(file).jobs[job];
    const last = j.steps.filter((s) => /\/actions\/(seal|finish)@/.test(s.uses || ""));
    assert.equal(last.length, 1, file);
    for (const k of ["app-id", "app-key", "log-token", "open-key"]) assert.equal(last[0].with[k], undefined, `${file} ${k}`);
    const allowed = secretNames(j.env);
    assert.deepEqual(secretNames(last[0]).filter((n) => !allowed.includes(n)), [], file);
  }
});

const holdersOf = (secret) => Object.entries(allDocs()).flatMap(([file, d]) => Object.entries(d.jobs || {})
  .filter(([, j]) => secretNames(j).includes(secret)).map(([job]) => `${file} :: ${job}`)).sort();

test("the private half of the seal is named only by these jobs", () => {
  assert.deepEqual(holdersOf("LOG_OPEN_KEY"), ["ci :: ci", "ci :: security-surface-comment",
    "log-collect :: collect", "pr-review :: post", "pr-review :: review", "security-sweep :: report"]);
  assert.deepEqual(holdersOf("DIGEST_OPEN_KEY"), ["dev-digest :: digest"]);
});

test("the sweep report opens the sealed summaries without unpacking them, and fails when it cannot", () => {
  const t = tree("sweep", readFileSync(pub, "utf8"));
  cpSync(join(root, "review/hand.sh"), join(mkdirSync(join(t, "review"), { recursive: true }) && join(t, "review"), "hand.sh"));
  const packed = (dir) => spawnSync("bash", ["-c", `tar -C "$1" -cz . | base64 -w0`, "x", dir], { encoding: "utf8" }).stdout;
  const sealedValue = (name, text) => {
    const d = join(tmp, "hand-" + name);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, name), text);
    assert.equal(sh(`bash review/hand.sh seal "${join(d, name)}" "${join(d, "out")}"`, {}, t).status, 0);
    return packed(join(d, "out"));
  };
  const bin = join(tmp, "bin-sweep");
  mkdirSync(bin, { recursive: true });
  const run = stepsOf("security-sweep.yaml", "report").find((s) => s.name === "Post the counts and the failing names").run;
  const report = (tag, sweep, tools, key = priv) => {
    const runner = join(tmp, "r-sweep-" + tag), posted = join(tmp, "posted-sweep-" + tag);
    mkdirSync(runner, { recursive: true });
    writeFileSync(join(bin, "gh"), `#!/bin/sh\ncase "$1 $2" in\n "issue list") echo 5 ;;\n "issue comment") while [ $# -gt 0 ]; do [ "$1" = -F ] && cat "$2" > "${posted}"; shift; done ;;\nesac\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const r = sh(run, { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: runner, SEALED_SWEEP: sweep, SEALED_TOOLS: tools,
      LOG_OPEN_KEY: key ? readFileSync(key, "utf8") : "", VERSIONS: "", RUN_URL: "u", REVIEW_REPO: "x/y" }, t);
    return { status: r.status, body: readFileSync(posted, "utf8"), runner };
  };
  const a = sealedValue("sweep-summary.txt", "sweep: 3 passed, 0 failed\n"), b = sealedValue("tools-summary.txt", "sweep: 4 passed, 0 failed\n");
  const good = report("good", a, b);
  assert.equal(good.status, 0);
  assert.match(good.body, /3 passed[\s\S]*4 passed/);
  const none = report("none", "", b);
  assert.equal(none.status, 0);
  assert.match(none.body, /did not finish/);
  for (const [tag, key] of [["nokey", ""], ["garbled", priv]]) {
    const r = report(tag, tag === "garbled" ? Buffer.from("not a tarball").toString("base64") : a, b, key);
    assert.notEqual(r.status, 0, tag);
    assert.match(r.body, /could not be opened/, tag);
    assert.doesNotMatch(r.body, /did not finish/, tag);
  }
  // a link in the handed-over tarball is never created on disk
  const evil = join(tmp, "evil");
  mkdirSync(evil, { recursive: true });
  symlinkSync(join(t, "review/hand.sh"), join(evil, "sweep-summary.txt.enc"));
  writeFileSync(join(evil, "extra"), "x");
  const r = report("evil", packed(evil), b);
  assert.notEqual(r.status, 0);
  const left = spawnSync("find", [r.runner, "-type", "l", "-o", "-name", "extra"], { encoding: "utf8" }).stdout;
  assert.equal(left, "");
});

const planStep = (name) => stepsOf("deploy-honeycomb.yaml", "plan").find((s) => s.name === name);

test("the Honeycomb plan job hands the app key only to steps before any source code runs, and the post gets an issues token", () => {
  const steps = stepsOf("deploy-honeycomb.yaml", "plan");
  const source = steps.findIndex((s) => s.name === "Thresholds agree with the board");
  assert.ok(source > 0);
  assert.deepEqual(steps.slice(source).filter((s) => secretNames(s).includes("REPORTER_APP_KEY")), []);
  const mint = steps.findIndex((s) => s.id === "issues");
  assert.ok(mint >= 0 && mint < source);
  assert.equal(steps[mint].with.permissions, '{"issues":"write"}');
  const post = planStep("Post the plan");
  assert.equal(post.env.GH_TOKEN, "${{ steps.issues.outputs.token }}");
  assert.equal(post.env.GH_REPO, "termenbox/termenbox-source");
  assert.equal(post.env.SHA, "${{ steps.source.outputs.sha }}");
  assert.equal(post.env.ATTEMPT, "${{ github.run_attempt }}");
  assert.equal(post.if, "always() && steps.plan.conclusion != 'skipped'");
});

test("the Honeycomb apply checks out the very commit the plan job read", () => {
  const { jobs } = workflow("deploy-honeycomb.yaml");
  const steps = jobs.plan.steps;
  const at = steps.findIndex((s) => s.id === "source");
  assert.ok(at > steps.findIndex((s) => /\/checkout-private@/.test(s.uses || "")));
  assert.ok(at < steps.findIndex((s) => s.name === "Thresholds agree with the board"));
  assert.equal(jobs.plan.outputs.sha, "${{ steps.source.outputs.sha }}");
  assert.equal(jobs.apply.needs, "plan");
  assert.equal(jobs.apply.steps.find((s) => /\/checkout-private@/.test(s.uses || "")).with.sha, "${{ needs.plan.outputs.sha }}");
  const t = mkdtempSync(join(tmp, "source-"));
  const run = (git) => {
    writeFileSync(join(t, "git"), `#!/bin/sh\n${git}\n`);
    chmodSync(join(t, "git"), 0o755);
    writeFileSync(join(t, "out"), "");
    return sh(steps[at].run, { PATH: `${t}:${process.env.PATH}`, GITHUB_OUTPUT: join(t, "out") }, t).status;
  };
  assert.equal(run(`echo ${"a".repeat(40)}`), 0);
  assert.equal(readFileSync(join(t, "out"), "utf8"), `sha=${"a".repeat(40)}\n`);
  // an empty value would make the apply take the head of the branch
  assert.notEqual(run("exit 128"), 0);
  assert.notEqual(run("echo"), 0);
});

test("the Honeycomb plan goes whole to the source issue; the public log says the result and the issue number", () => {
  const plan = planStep("Terraform plan").run, post = planStep("Post the plan").run;
  const listed = `case "$*" in\n *graphql*) echo 'poster[bot]' ;;\n *creator=poster\\[bot\\]*) echo 7 ;;\n "issue comment"*) while [ $# -gt 0 ]; do [ "$1" = --body-file ] && cat "$2" > posted; shift; done ;;\n *) exit 1 ;;\nesac`;
  const run = (tag, { code = 0, gh = listed, lines = "echo 'query = private-definition'" } = {}) => {
    const t = mkdtempSync(join(tmp, "plan-" + tag + "-"));
    const stub = (name, body) => { writeFileSync(join(t, name), `#!/bin/sh\n${body}\n`); chmodSync(join(t, name), 0o755); };
    stub("terraform", `${lines}\necho 'api_key = hidden'\necho '  ~ target = "old@private.example" -> "new@private.example"'\necho '  alert_email = ops@private.example'\nexit ${code}`);
    stub("gh", gh);
    const env = { PATH: `${t}:${process.env.PATH}`, RUNNER_TEMP: t, RUN_URL: "u", SHA: "abc123", ATTEMPT: "2" };
    writeFileSync(join(t, "plan.sh"), plan);
    const planned = spawnSync("bash", [join(root, "scripts/quiet.sh"), join(t, "plan.sh")], { cwd: t, env, encoding: "utf8" });
    const posted = sh(post, { ...env, PLAN_RESULT: planned.status ? "failure" : "success" }, t);
    const body = readdirSync(t).includes("posted") ? readFileSync(join(t, "posted"), "utf8") : "";
    return { planned: planned.status, status: posted.status, out: planned.stdout + planned.stderr + posted.stdout + posted.stderr, body };
  };
  for (const [tag, code, result] of [["ok", 0, "success"], ["bad", 1, "failure"]]) {
    const r = run(tag, { code, lines: "i=0; while [ $i -lt 100 ]; do echo \"query = private-definition $i\"; i=$((i+1)); done" });
    assert.equal(r.planned, code);
    assert.equal(r.status, 0, r.out);
    assert.match(r.body, /^Plan (success|failure) of source commit abc123, run u \(attempt 2\)$/m);
    assert.match(r.body, /private-definition 0$[\s\S]*private-definition 99$/m);
    // a changed recipient shows as a changed line, with no address in it
    assert.match(r.body, /~ target = "<email>" -> "<email>"/);
    assert.match(r.body, /alert_email = <email>/);
    assert.doesNotMatch(r.body + r.out, /hidden|@private/);
    assert.doesNotMatch(r.out, /private-definition/);
    assert.match(r.out, new RegExp(`^plan ${result}: .*#7 `, "m"));
  }
  const large = run("large", { lines: "head -c 70000 /dev/zero | tr '\\0' x; echo" });
  assert.notEqual(large.status, 0);
  assert.equal(large.body, "");
  assert.match(large.out, /too large/);
  // no open issue of the posting app: one is created
  const fresh = run("fresh", { gh: listed.replace("echo 7 ;;", ";;").replace('"issue comment"*)', '"issue create"*) echo https://x/issues/9 ;;\n "issue comment"*)') });
  assert.match(fresh.out, /#9 /);
  for (const [tag, gh] of [["who", "exit 1"], ["list", `case "$*" in *graphql*) echo 'poster[bot]' ;; *) exit 1 ;; esac`],
    ["comment", listed.replace('"issue comment"*)', '"issue comment"*) echo private-definition >&2; exit 1 ;;\n never)')]]) {
    const r = run(tag, { gh });
    assert.notEqual(r.status, 0, tag);
    assert.doesNotMatch(r.out, /private-definition/, tag);
  }
});

test("the probe's public rows carry no screen or error text", () => {
  const run = stepsOf("tenon-browser-bench.yaml", "bench").find((s) => s.id === "bench").run;
  const line = run.split("\n").find((l) => l.includes("tee -a ../../../rows.txt"));
  const cut = /sed -E ("[^"]*")/.exec(line)[1];
  const rows = 'row build=x run=1 rx=2 miss_rows=["$ cat error=here","secret ] line"]\nrow build=x run=1 error=boom at a/b\n';
  const r = spawnSync("bash", ["-c", `i=3; sed -E ${cut}`], { input: rows, encoding: "utf8" });
  assert.equal(r.stdout, "row build=x run=3 rx=2 miss_rows=1\nrow build=x run=3 error=1\n");
});

test("the videos job fails when the sealed file is missing", () => {
  const steps = stepsOf("dialog-videos.yaml", "render");
  const seal = steps.findIndex((s) => s.with?.name === "dialog-videos-files");
  const check = steps[seal + 1];
  assert.ok(check?.run, "a step after the seal");
  const runner = join(tmp, "r-videos");
  mkdirSync(join(runner, "sealed"), { recursive: true });
  assert.notEqual(sh(check.run, { RUNNER_TEMP: runner }).status, 0);
  writeFileSync(join(runner, "sealed/quiet.log.enc"), "x");
  assert.equal(sh(check.run, { RUNNER_TEMP: runner }).status, 0);
});

test("the weekly docs job scrubs the publisher key", () => {
  const finish = stepsOf("docs-weekly.yaml", "weekly").find((s) => /\/actions\/finish@/.test(s.uses || ""));
  assert.match(finish.with.secrets, /secrets\.PUBLISHER_APP_KEY/);
});

// The steps under the silent shell run without pipefail, so a gate that pipes its output must pass on the status itself.
const quietStep = (run, cwd, env) => {
  const script = join(cwd, "step.sh");
  writeFileSync(script, run);
  return spawnSync("bash", [join(root, "scripts/quiet.sh"), script], { cwd, env: { PATH: process.env.PATH, RUNNER_TEMP: cwd, ...env }, encoding: "utf8" });
};
const stub = (file, body) => {
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
};

test("a failing control plane test fails its step, so nothing is deployed", () => {
  for (const file of ["deploy-control.yaml", "deploy-control-staging.yaml"]) {
    const run = stepsOf(file, "deploy").find((s) => s.name === "Control plane tests").run;
    for (const code of [0, 1]) {
      const t = mkdtempSync(join(tmp, "gate-"));
      stub(join(t, "npm"), "exit 0");
      stub(join(t, "npx"), `echo result; exit ${code}`);
      assert.equal(quietStep(run, t, { PATH: `${t}:${process.env.PATH}` }).status, code, file);
      assert.match(readFileSync(join(t, "quiet.log"), "utf8"), /^result$/m, file);
    }
  }
});

test("a signed manifest the server binary refuses fails the release step", () => {
  const run = Object.values(workflow("release-build.yaml").jobs).flatMap((j) => j.steps || [])
    .find((s) => s.name === "The server binary accepts what was just signed").run;
  for (const code of [0, 1]) {
    const t = mkdtempSync(join(tmp, "verify-"));
    for (const d of ["dist", "keys"]) mkdirSync(join(t, d));
    writeFileSync(join(t, "keys/release-keys.txt"), "");
    writeFileSync(join(t, "dist/manifest.json"), "{}\n");
    // accepts the manifest once and refuses the changed copy
    stub(join(t, "dist/termenbox-server-x86_64-linux"), `case "$2" in dist/*) echo kid=k; echo version=1; exit ${code} ;; *) exit 1 ;; esac`);
    assert.equal(quietStep(run, t, { KID: "k", VERSION: "1" }).status, code);
  }
});
