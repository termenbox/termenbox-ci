// node --test scripts/seal-finish.test.mjs : the seal action and the seal and sealed-post steps of the finish action, run for real with
// openssl and a stand-in `gh`: a placeholder key keeps no log, a sealed log is opened only for a failed job or a test job,
// and a job name with no numeric suffix (browser-host) keeps its name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, cpSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

test("a step that runs the source's browser scripts keeps the silent shell or redirects its output", () => {
  const text = readFileSync(new URL("../.github/workflows/ci.yaml", import.meta.url), "utf8");
  const steps = text.split(/^      - /m).filter((s) => /node e2e\//.test(s) && /^        shell: bash$/m.test(s));
  const loud = steps.filter((s) => !/quiet\.log/.test(s)).map((s) => s.split("\n")[0]);
  assert.deepEqual(loud, []);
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
