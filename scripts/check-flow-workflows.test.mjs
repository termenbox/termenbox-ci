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
    ['shell: quiet {0}', 'shell: bash'],
    ['      - run: node flow/run.mjs', '      - uses: actions/upload-artifact@abc'],
  ]) assert.equal(workflowProblems(OK.replace(from, to)).length, 1, to);
});

test('only the output helper writes a runner file', () => {
  assert.deepEqual(sourceProblems('output.mjs', 'process.env.GITHUB_OUTPUT'), []);
  assert.equal(sourceProblems('run.mjs', 'process.env.GITHUB_OUTPUT').length, 1);
  assert.equal(sourceProblems('output.mjs', 'process.env.GITHUB_ENV').length, 1);
});
