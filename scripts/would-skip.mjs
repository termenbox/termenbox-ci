// node scripts/would-skip.mjs : which jobs of this CI run had passed before on the same inputs. A report only: nothing is
// skipped. It runs at the end of a run, in a job that runs no code of the source, and writes down what passed as a
// deployment of this repo, which only a token with `deployments: write` can create. The Actions cache is not used: code
// under test can write it.
//
// A record is keyed by job, matrix leg, the source's whole tree, the runner image, the container digests, the Rust stable
// channel, and the trees of the workflows, actions and this script. A job in NARROWED has the listed top-level folders
// left out of its source tree: it removes them before it runs anything, so it cannot read them.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const SKIPPABLE = ["tenon", "client", "client-test", "native", "android", "rust-lint", "rust-build", "rust-test",
  "edition-proofs", "pages", "browser-host", "e2e", "decision-speed", "browsers", "browsers-real", "static", "e2e-static"];

/**
 * Top-level folders left out of a job's inputs. Only for a job that removes them first and whose every command fails, not
 * passes with less checked, when it misses a file: compiling does, a test that walks a folder does not.
 */
export const NARROWED = { "rust-lint": ["docs"] };

/** The source's top-level entries without the folders left out, as one hash. */
export const treeWithout = (entries, left) => createHash("sha256")
  .update(JSON.stringify(entries.filter((e) => !(e.type === "tree" && left.includes(e.path))).map((e) => [e.path, e.mode, e.sha]))).digest("hex");

/** Never skippable, with the reason. A job in neither list is never skippable either, and the script test fails on it. */
export const NEVER = {
  changes: "decides what the run does",
  "commit-ids": "reads the pull request's commits",
  "supply-chain": "reads the advisory database",
  "security-surface": "reads the pull request's paths",
  sbom: "always made",
  "go-getter": "reads the history",
  installer: "runs in container images named by a tag that moves",
  quarantine: "its success is not a pass",
  repeat: "a reproduction",
  "security-surface-comment": "posts",
  "cache-prune": "acts on the caches",
  "media-stale": "starts a run",
  "go-getter-report": "posts",
  ci: "posts the result",
  "would-skip": "this report",
};

/** Jobs that wait for others to report or tidy up: they take no build output, so they do not keep a producer running. */
export const REPORTERS = ["ci", "would-skip", "cache-prune", "media-stale", "go-getter-report", "security-surface-comment"];

const ENVIRONMENT = "would-skip-record";
const WRITER = "github-actions[bot]";
const PAGES = 5; // of 100 runs each: how far back a record is looked for

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The jobs of a workflow: id, a pattern of the names its legs show, and `needs`. */
export function parseJobs(ci) {
  const body = ci.slice(ci.indexOf("\njobs:\n") + 7);
  const heads = [...body.matchAll(/^  ([A-Za-z0-9_-]+):\n/gm)];
  return heads.map((h, i) => {
    const text = body.slice(h.index, heads[i + 1]?.index);
    const name = /^    name: (.*)$/m.exec(text)?.[1] ?? h[1];
    const needs = /^    needs: (.*)$/m.exec(text)?.[1].replace(/[[\]]/g, "").split(",").map((n) => n.trim()) ?? [];
    const pattern = new RegExp(`^${name.split(/\$\{\{.*?\}\}/).map(escape).join(".+")}$`);
    return { id: h[1], name, pattern, needs, text };
  });
}

/** Only pull request runs may skip. Only runs the source repo's events started write records. */
export function runKind(eventName, event) {
  const dispatched = eventName === "repository_dispatch";
  return { writes: dispatched, maySkip: dispatched && event === "pull_request" };
}

export const recordKey = (job, leg, inputs) =>
  createHash("sha256").update(JSON.stringify([job, leg, inputs.without?.[job] ?? inputs.tree, inputs.image, inputs.toolchain, inputs.ci])).digest("hex");

/**
 * `legs` are the run's jobs as the API lists them; `records` the keys written by earlier runs. A leg would be skipped when
 * its job is skippable, it has its own record, and every leg that ran and takes its job's output would be skipped too.
 */
export function evaluate({ jobs, legs, inputs, records }) {
  const ran = [];
  for (const leg of legs) {
    if (leg.conclusion === "skipped") continue;
    const found = jobs.filter((j) => j.pattern.test(leg.name));
    const job = found.length === 1 ? found[0].id : undefined;
    const key = job && SKIPPABLE.includes(job) ? recordKey(job, leg.name, inputs) : undefined;
    ran.push({ ...leg, job, key, skip: key !== undefined && records.has(key) });
  }
  const consumers = (id) => jobs.filter((j) => j.needs.includes(id) && !REPORTERS.includes(j.id)).map((j) => j.id);
  // a consumer that runs keeps its producer running, and that producer keeps its own producers running
  for (let changed = true; changed; ) {
    changed = false;
    for (const leg of ran) {
      if (!leg.skip) continue;
      const takers = consumers(leg.job);
      if (ran.some((other) => !other.skip && takers.includes(other.job))) {
        leg.skip = false;
        changed = true;
      }
    }
  }
  return ran;
}

/** Keys written by the workflow's own token in other runs. */
export function recordsFrom(deployments, run) {
  return new Set(deployments
    .filter((d) => d.creator?.login === WRITER && d.environment === ENVIRONMENT && String(d.payload?.run) !== String(run))
    .flatMap((d) => d.payload?.keys ?? []));
}

export async function report({ env, ci, gh, git, toolchain, log }) {
  const kind = runKind(env.EVENT_NAME, env.EVENT);
  if (!kind.writes) return log(`would-skip: this run neither skips nor records`);
  if (!/^[0-9a-f]{40}$/.test(env.SHA ?? "") || !env.ImageOS || !env.ImageVersion) return log("would-skip: no reading: no commit or no runner image");
  const source = gh(["api", `repos/${env.SOURCE}/commits/${env.SHA}`], { token: env.SOURCE_TOKEN });
  const tree = JSON.parse(source).commit.tree.sha;
  const top = JSON.parse(gh(["api", `repos/${env.SOURCE}/git/trees/${tree}`], { token: env.SOURCE_TOKEN })).tree;
  const inputs = {
    tree,
    without: Object.fromEntries(Object.entries(NARROWED).map(([job, left]) => [job, treeWithout(top, left)])),
    image: [`${env.ImageOS}-${env.ImageVersion}`, ...new Set(ci.match(/(?<=@)sha256:[0-9a-f]{64}/g) ?? [])].join(" "),
    toolchain: await toolchain(),
    ci: git(["rev-parse", "HEAD:.github/workflows", "HEAD:.github/actions", "HEAD:scripts/would-skip.mjs"]).trim(),
  };
  const legs = gh(["api", "--paginate", `repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}/jobs?per_page=100`,
    "--jq", ".jobs[] | {name, conclusion, started_at, completed_at}"]).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const deployments = [];
  if (kind.maySkip) {
    for (let page = 1; page <= PAGES; page++) {
      const got = JSON.parse(gh(["api", `repos/${env.GITHUB_REPOSITORY}/deployments?environment=${ENVIRONMENT}&per_page=100&page=${page}`]));
      deployments.push(...got);
      if (got.length < 100) break;
    }
  }
  const records = recordsFrom(deployments, env.GITHUB_RUN_ID);
  const ran = evaluate({ jobs: parseJobs(ci), legs, inputs, records });
  const passed = ran.filter((l) => l.key && l.conclusion === "success").map((l) => l.key);
  if (passed.length) {
    gh(["api", "-X", "POST", `repos/${env.GITHUB_REPOSITORY}/deployments`, "--input", "-"], {
      input: JSON.stringify({ ref: env.GITHUB_SHA, environment: ENVIRONMENT, task: "would-skip", auto_merge: false, required_contexts: [],
        transient_environment: true, payload: { run: env.GITHUB_RUN_ID, keys: passed } }),
    });
  }
  if (!kind.maySkip) return log(`would-skip: this run never skips; recorded ${passed.length} passed jobs`);
  const minutes = (l) => Math.max(0, (Date.parse(l.completed_at) - Date.parse(l.started_at)) / 60000) || 0;
  const skips = ran.filter((l) => l.skip);
  // a skip of a leg that did not pass this time would have hidden that
  const hidden = skips.filter((l) => l.conclusion !== "success");
  for (const l of skips) log(`would-skip: ${l.name} minutes=${minutes(l).toFixed(1)} result=${l.conclusion ?? "running"}`);
  log(`would-skip: summary legs=${ran.length} skips=${skips.length} minutes=${skips.reduce((s, l) => s + minutes(l), 0).toFixed(1)} not-passed=${hidden.length}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const gh = (args, { token, input } = {}) =>
    execFileSync("gh", args, { encoding: "utf8", input, maxBuffer: 1 << 26, stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, ...(token && { GH_TOKEN: token }) } });
  const toolchain = async () => {
    const r = await fetch("https://static.rust-lang.org/dist/channel-rust-stable.toml.sha256");
    if (!r.ok) throw new Error("channel");
    return (await r.text()).split(" ")[0];
  };
  try {
    await report({ env: process.env, ci: readFileSync(".github/workflows/ci.yaml", "utf8"), gh, git: (a) => execFileSync("git", a, { encoding: "utf8" }), toolchain, log: console.log });
  } catch {
    // the error text of a call may quote what it was called with; a missing reading is all there is to say
    console.log("would-skip: no reading: a lookup failed");
  }
}
