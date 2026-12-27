import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sourceProblems, workflowProblems } from './check-flow-workflows.mjs';

const OK = `name: x
on:
  schedule:
    - cron: '1 * * * *'
defaults:
  run:
    shell: quiet {0}
jobs:
  a:
    runs-on: ubuntu-24.04
    steps:
      - run: node flow/run.mjs
`;

test('a flow workflow of one shape passes', () => assert.deepEqual(workflowProblems(OK), []));

test('a condition, a runner file, another shell and an artifact are named', () => {
  for (const [from, to] of [
    ['    runs-on', "    if: github.event_name == 'x'\n    runs-on"],
    ['      - run:', '      - if: always()\n        run:'],
    ['node flow/run.mjs', 'echo a=1 >> "$GITHUB_OUTPUT"'],
    ['node flow/run.mjs', 'echo a=1 >> "$GITHUB_ENV"'],
    ['node flow/run.mjs', 'echo a >> "$GITHUB_STEP_SUMMARY"'],
    ['      - run:', '      - shell: bash\n        run:'],
    ['node flow/run.mjs', 'node flow/run.mjs ${{ needs.a.outputs.open_prs }}'],
    ['node flow/run.mjs', 'node flow/run.mjs ${{ steps.s.outputs.count }}'],
    ['shell: quiet {0}', 'shell: bash'],
    ['      - run: node flow/run.mjs', '      - uses: actions/upload-artifact@abc'],
  ]) assert.equal(workflowProblems(OK.replace(from, to)).length, 1, to);
});

test('a masked token may pass between steps, and no script writes a runner file', () => {
  assert.deepEqual(workflowProblems(OK.replace('node flow/run.mjs', 'x ${{ steps.s.outputs.token }}')), []);
  for (const name of ['GITHUB_OUTPUT', 'GITHUB_ENV']) assert.equal(sourceProblems(`process.env.${name}`).length, 1);
});
