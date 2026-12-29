// node scripts/check-flow-workflows.mjs : the workflows of the ready flow run in a public repository over a private
// change. Every run has the same jobs and steps (no `if:`), in the silent shell, and uploads nothing. No step or script
// writes $GITHUB_OUTPUT, $GITHUB_ENV, $GITHUB_PATH or $GITHUB_STEP_SUMMARY, and only a masked token passes between
// steps: a step's environment is printed in the log. The runner acts after each step, so only a check of the text is in
// time. Prints file, line and reason.
import { readdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { splitJobs } from '../sweep/check-job-environments.mjs';

export const FLOW_WORKFLOWS = ['pr-ready.yaml', 'auto-land.yaml'];
// the lander's jobs are handed one choice, a pull request number and a sha, all written by flow/output.mjs, the one
// script that may write an output
export const LANDER_VALUES = /\b(needs|steps)\.pick\.outputs\.(action|pr|sha)\b/g;
const OUTPUT_HELPER = 'output.mjs';
const RULES = [
  [/^\s*(-\s+)?if:/, 'a condition: every run has the same jobs and steps'],
  [/GITHUB_(ENV|PATH|STEP_SUMMARY|OUTPUT)/, 'writes a file the runner processes'],
  [/^\s*(-\s+)?shell:(?!\s*quiet \{0\})/, 'a shell that is not the silent one'],
  [/upload-artifact|upload-sarif/, 'uploads a file'],
  [/\b(needs|steps)\.[\w-]+\.outputs\.(?!token\b)/, 'a value in the log header: only a masked token passes between steps'],
];

export function workflowProblems(text, values) {
  const out = [];
  text.split('\n').forEach((l, i) => {
    if (l.trimStart().startsWith('#')) return;
    const line = values ? l.replace(values, '') : l;
    for (const [re, why] of RULES) if (re.test(line)) out.push([i + 1, why]);
  });
  if (!/^defaults:\n {2}run:\n {4}shell: quiet \{0\}$/m.test(text) && !out.some(([, why]) => why.startsWith('a shell'))) out.push([1, 'the default shell is not the silent one']);
  return out;
}

export function sourceProblems(text) {
  return text.split('\n').flatMap((l, i) => (/GITHUB_(ENV|PATH|STEP_SUMMARY|OUTPUT)/.test(l) ? [[i + 1, 'writes a file the runner processes']] : []));
}

const KEY_JOBS = ['update', 'merge', 'revert'];
const LANDER_KEY = /secrets\.LANDER_APP_/;

/**
 * Where the lander's key and every write may be: the key in one step of each of `update`, `merge` and `revert`, in the
 * Environment that holds it; the job that runs pull request code with no key and no write; in `merge` one script step,
 * which runs land.sh with the base branch asserted (flow/lander.mjs). `[job, reason]` for each breach.
 */
export function landerProblems(text) {
  const out = [];
  const { head, jobs } = splitJobs(text);
  if (/:\s*write\b/.test(head)) out.push(['-', 'a workflow token that writes']);
  for (const { name, text: job } of jobs) {
    const code = job.split('\n').filter((l) => !l.trimStart().startsWith('#')).join('\n');
    const steps = code.split(/^ {6}- /m).slice(1);
    const keyed = steps.filter((s) => LANDER_KEY.test(s));
    const env = /^ {4}environment:\s*(\S+)/m.exec(code)?.[1];
    if (/^ +[\w-]+: write\s*$/m.test(code)) out.push([name, 'a job token that writes']);
    // the recorder writes the ledger, never the source
    if (steps.some((s) => /"write"/.test(s) && !(name === 'record' && /repository: termenbox\/termenbox-ledger/.test(s)))) out.push([name, 'an app token that writes']);
    if (LANDER_KEY.test(code)) {
      if (!KEY_JOBS.includes(name)) out.push([name, 'holds the lander key']);
      else if (env !== 'auto-land') out.push([name, 'holds the lander key outside its Environment']);
      else if (keyed.length !== 1 || LANDER_KEY.test(code.split(/^ {4}steps:/m)[0])) out.push([name, 'the lander key in more than one step']);
    } else if (env === 'auto-land') out.push([name, 'names the lander Environment and needs no key']);
    if (name === 'gates' && env) out.push([name, 'runs pull request code with an Environment']);
    if (name === 'merge') {
      const runs = steps.filter((s) => /^\s*(- )?run:/m.test(s));
      if (runs.length !== 1 || keyed[0] !== runs[0] || !/^ *run: node flow\/lander\.mjs merge$/m.test(runs[0] ?? '')) out.push([name, 'its only write step is not land.sh through flow/lander.mjs']);
    }
  }
  if (!jobs.some((j) => j.name === 'merge')) out.push(['merge', 'no merge job']);
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const flow = new URL('../flow/', import.meta.url);
  const found = [
    ...FLOW_WORKFLOWS.map((f) => [`.github/workflows/${f}`, workflowProblems(readFileSync(new URL(`../.github/workflows/${f}`, import.meta.url), 'utf8'), f === 'auto-land.yaml' ? LANDER_VALUES : undefined)]),
    ...readdirSync(flow).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs') && f !== OUTPUT_HELPER).map((f) => [`flow/${f}`, sourceProblems(readFileSync(new URL(f, flow), 'utf8'))]),
  ];
  let bad = 0;
  for (const [file, list] of found) for (const [n, why] of list) { console.log(`${file}:${n}: ${why}`); bad++; }
  for (const [job, why] of landerProblems(readFileSync(new URL('../.github/workflows/auto-land.yaml', import.meta.url), 'utf8'))) { console.log(`.github/workflows/auto-land.yaml: job ${job}: ${why}`); bad++; }
  process.exit(bad ? 1 : 0);
}
