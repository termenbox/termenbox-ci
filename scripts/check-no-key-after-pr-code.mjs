// node scripts/check-no-key-after-pr-code.mjs [file...] : a job that runs pull request code holds no key after it. In a workflow
// that a pull request can start (a source repository_dispatch or a pull_request trigger; a workflow only called by another is covered by its caller), a job that
// checks out the source (the checkout-private action, or actions/checkout without a sparse path) must not
//   - run a step that references a secret, `github.token` or a token another step minted, at or after a step that runs
//     source code (a `run:` step, a local `uses: ./` action, or an action that builds the source: docker/build-push-action);
//   - hold a secret in its job-level or the workflow-level `env:`, in `secrets: inherit`, or in an `environment:`.
// A workflow of the ready flow (check-flow-workflows.mjs) that none of those triggers starts is handed no pull request, so
// there the same holds for a job that checks out a given commit (`sha:` or `ref:`), with one allowance: a step may hold the token an app-token step of that job
// minted with read permissions of the source alone.
// It fails closed: a triggered workflow whose jobs or steps it cannot read is a problem, not a pass. A job can opt out only
// with `# no-key-check: <reason>` on a comment line right under its header, and a single step that is inline workflow text (no source file runs in it)
// with the same comment on its first line. The test pins the list of such jobs and steps, so a new one needs a reviewer.
// Any job of a flow workflow (file name starting with `flow`) that writes $GITHUB_ENV or $GITHUB_PATH is named as well.
// Composite actions under .github/actions are not read: a composite action runs in the caller's job as one `uses:` step, and
// a local `uses: ./` action counts as source code. Prints file:line and the reason; exits 1 when one is found.
import { readdirSync, readFileSync } from "node:fs";

import { FLOW_WORKFLOWS } from "./check-flow-workflows.mjs";

const TRIGGER = /source-(pushed|draft|ready)|^\s{2}pull_request(_target)?:|^on:.*\bpull_request/m;
export const OPT_OUT = /#\s*no-key-check:\s*\S/;

const stripComments = (t) => t.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");

// Jobs with their header lines (job-level keys) and steps, by indentation: jobs at 2 spaces, job keys at 4, steps at 6.
// `unreadable` says why when the text has lines the reader does not place.
function jobsOf(text) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (start < 0) return { jobs: [], unreadable: "no `jobs:` block at the top level" };
  const jobs = [];
  let cur = null, unreadable = "";
  const bad = (m) => { unreadable = unreadable || m; };
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*(#.*)?$/.test(l)) {
      if (cur && !cur.steps.length && /^    #/.test(l) && OPT_OUT.test(l)) cur.optOut = true; // a job's marker sits on its own line under the header
      continue;
    }
    if (/^\S/.test(l)) break;
    if (/\t/.test(l.match(/^\s*/)[0])) { bad(`line ${i + 1} is indented with a tab`); continue; }
    const m = /^  ([A-Za-z0-9_-]+):(\s.*)?$/.exec(l);
    if (m) { cur = { name: m[1], line: i + 1, header: [l], steps: [], optOut: OPT_OUT.test(l) }; jobs.push(cur); continue; }
    if (!cur) { bad(`line ${i + 1} sits in no job`); continue; }
    if (/^      - /.test(l)) { cur.steps.push({ line: i + 1, text: [l], optOut: OPT_OUT.test(l) }); continue; }
    if (/^      /.test(l)) {
      if (cur.steps.length) cur.steps[cur.steps.length - 1].text.push(l);
      else cur.header.push(l); // a nested value of a job key (env, with, needs) before the steps
      continue;
    }
    if (/^    \S/.test(l)) {
      if (/^    steps:/.test(l) && cur.steps.length) bad(`line ${i + 1}: a second steps: block`);
      cur.header.push(l); continue;
    }
    if (/^    /.test(l)) { cur.header.push(l); continue; }
    bad(`line ${i + 1} is not a job or a step of the shape this reader knows`);
  }
  const stepsKeys = (text.match(/^ {4}steps:\s*$/gm) || []).length;
  const withSteps = jobs.filter((j) => j.steps.length).length;
  if (stepsKeys !== withSteps) bad(`${stepsKeys} steps: blocks but ${withSteps} jobs with steps read`);
  return { jobs, unreadable };
}

const SECRET = /\$\{\{[^}]*\b(secrets\.|github\.token\b)|toJSON\(secrets\)|\bGITHUB_TOKEN\b/;
const MINTED = /\$\{\{[^}]*\bsteps\.[A-Za-z0-9_-]+\.outputs\.(token|app-token)\b/;
const holdsKey = (t) => SECRET.test(t) || MINTED.test(t);
const isCheckout = (t) => /actions\/checkout-private@/.test(t) || (/uses:\s*actions\/checkout@/.test(t) && !/sparse-checkout/.test(t));
const runsCode = (t) => /^\s*(-\s+)?run:/m.test(t) || /uses:\s*\.\//.test(t) || /uses:\s*docker\/(build-push|bake)-action@/.test(t);

const isPinnedCheckout = (t) => isCheckout(t) && /^\s*(sha|ref):/m.test(t);
// ids of the steps of a job that mint a token which only reads, and only the source (no `repository:`)
const readMints = (steps) => steps.flatMap((t) => {
  const id = /^\s*(?:-\s+)?id:\s*([\w-]+)/m.exec(t)?.[1];
  const permissions = /^\s*permissions:\s*'(\{[^']*\})'/m.exec(t)?.[1];
  const reads = permissions && /^\{("[a-z_]+":"read",?)+\}$/.test(permissions) && !/^\s*repository:/m.test(t);
  return id && reads && /actions\/app-token@/.test(t) ? [id] : [];
});

export function problems(text, file = "") {
  const out = [];
  const head = stripComments(text).split(/^jobs:/m)[0];
  const base = file.split("/").pop();
  const { jobs, unreadable } = jobsOf(text);
  if (/^flow/.test(base)) {
    for (const j of jobs) {
      const s = j.steps.find((x) => /GITHUB_(ENV|PATH)/.test(stripComments(x.text.join("\n"))));
      if (s) out.push([s.line, j.name, "a flow job writes $GITHUB_ENV or $GITHUB_PATH"]);
    }
  }
  const triggered = TRIGGER.test(head);
  if (!triggered && !FLOW_WORKFLOWS.includes(base)) return out;
  if (unreadable) { out.push([1, "-", `cannot read this workflow, so it cannot be cleared: ${unreadable}`]); return out; }
  if (!jobs.length) { out.push([1, "-", "a triggered workflow with no jobs read"]); return out; }
  const isSource = triggered ? isCheckout : isPinnedCheckout;
  for (const j of jobs) {
    if (j.optOut) continue;
    const texts = j.steps.map((s) => stripComments(s.text.join("\n")));
    const checksOut = texts.some(isSource);
    const allowed = triggered ? [] : readMints(texts);
    const keyIn = (t) => holdsKey(allowed.reduce((left, id) => left.replace(new RegExp(`\\$\\{\\{\\s*steps\\.${id}\\.outputs\\.token\\s*\\}\\}`, "g"), ""), t));
    if (checksOut) {
      const hdr = stripComments(j.header.join("\n"));
      if (holdsKey(hdr) || /^\s*secrets:\s*inherit\b/m.test(hdr)) out.push([j.line, j.name, "a job that checks out the source holds a secret in its job-level env or secrets: inherit"]);
      else if (/^\s*environment:/m.test(hdr)) out.push([j.line, j.name, "a job that checks out the source names an environment, which hands it that environment's secrets"]);
      else if (holdsKey(head)) out.push([j.line, j.name, "the workflow-level env holds a secret and this job checks out the source"]);
    }
    let checked = false, ranCode = false;
    for (const s of j.steps) {
      if (s.optOut) continue;
      const t = stripComments(s.text.join("\n"));
      const code = runsCode(t);
      if (checked && keyIn(t) && (ranCode || code)) {
        out.push([s.line, j.name, ranCode ? "a step references a secret or a minted token after a step that runs source code" : "a step that runs source code holds a secret or a minted token"]);
        continue;
      }
      if (isSource(t)) { checked = true; continue; }
      if (checked && code) ranCode = true;
    }
  }
  return out;
}

export function optOuts(text) {
  const { jobs } = jobsOf(text);
  return [...jobs.filter((j) => j.optOut).map((j) => `job ${j.name}`), ...jobs.flatMap((j) => j.steps.filter((s) => s.optOut).map((s) => `step ${j.name}:${s.line}`))];
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  const dir = new URL("../.github/workflows/", import.meta.url);
  const files = process.argv.length > 2 ? process.argv.slice(2) : readdirSync(dir).map((f) => new URL(f, dir).pathname);
  let bad = 0;
  for (const f of files) for (const [line, job, why] of problems(readFileSync(f, "utf8"), f)) { console.log(`${f.split("/").pop()}:${line}: job ${job}: ${why}`); bad++; }
  process.exit(bad ? 1 : 0);
}
