// node --test scripts/seal-finish.test.mjs : the seal action and the sealed-post step of the finish action, run for real with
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
  assert.deepEqual(readdirSync(join(runner, "results-out")), ["client-0.json.enc"]);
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
    const r = sh(stepScript("finish", "sealed-post"), { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: runner, GITHUB_ACTION_PATH: join(t, ".github/actions/finish"), OPEN_KEY: readFileSync(key, "utf8"), LOG_KEY: "k", NEEDS: JSON.stringify({ job: { result: "failure" } }), SHA: "a".repeat(40), RUN_URL: "u", GH_TOKEN: "d", APP_ID: "", APP_KEY: "", GH_REPO: "x/y", SCRUB_SECRETS: "" });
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
