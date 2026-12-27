// node scripts/check-flow-workflows.mjs : the workflows of the ready flow run in a public repository over a private
// change. Every run has the same jobs and steps (no `if:`), in the silent shell, and uploads nothing. No step or script
// writes $GITHUB_OUTPUT, $GITHUB_ENV, $GITHUB_PATH or $GITHUB_STEP_SUMMARY, and only a masked token passes between
// steps: a step's environment is printed in the log. The runner acts after each step, so only a check of the text is in
// time. Prints file, line and reason.
import { readdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const FLOW_WORKFLOWS = ['pr-ready.yaml'];
const RULES = [
  [/^\s*(-\s+)?if:/, 'a condition: every run has the same jobs and steps'],
  [/GITHUB_(ENV|PATH|STEP_SUMMARY|OUTPUT)/, 'writes a file the runner processes'],
  [/^\s*(-\s+)?shell:(?!\s*quiet \{0\})/, 'a shell that is not the silent one'],
  [/upload-artifact|upload-sarif/, 'uploads a file'],
  [/\b(needs|steps)\.[\w-]+\.outputs\.(?!token\b)/, 'a value in the log header: only a masked token passes between steps'],
];

export function workflowProblems(text) {
  const out = [];
  text.split('\n').forEach((l, i) => {
    if (l.trimStart().startsWith('#')) return;
    for (const [re, why] of RULES) if (re.test(l)) out.push([i + 1, why]);
  });
  if (!/^defaults:\n {2}run:\n {4}shell: quiet \{0\}$/m.test(text) && !out.some(([, why]) => why.startsWith('a shell'))) out.push([1, 'the default shell is not the silent one']);
  return out;
}

export function sourceProblems(text) {
  return text.split('\n').flatMap((l, i) => (/GITHUB_(ENV|PATH|STEP_SUMMARY|OUTPUT)/.test(l) ? [[i + 1, 'writes a file the runner processes']] : []));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const flow = new URL('../flow/', import.meta.url);
  const found = [
    ...FLOW_WORKFLOWS.map((f) => [`.github/workflows/${f}`, workflowProblems(readFileSync(new URL(`../.github/workflows/${f}`, import.meta.url), 'utf8'))]),
    ...readdirSync(flow).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs')).map((f) => [`flow/${f}`, sourceProblems(readFileSync(new URL(f, flow), 'utf8'))]),
  ];
  let bad = 0;
  for (const [file, list] of found) for (const [n, why] of list) { console.log(`${file}:${n}: ${why}`); bad++; }
  process.exit(bad ? 1 : 0);
}
