import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { LANDER_VALUES, landerProblems, sourceProblems, workflowProblems } from './check-flow-workflows.mjs';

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

const LANDER = readFileSync(new URL('../.github/workflows/auto-land.yaml', import.meta.url), 'utf8');

test('the lander workflow has one shape and keeps its key where the rules say', () => {
  assert.deepEqual(workflowProblems(LANDER, LANDER_VALUES), []);
  assert.deepEqual(landerProblems(LANDER), []);
});

test('another write step, another key holder and another value are named', () => {
  for (const [from, to] of [
    ['run: node flow/lander.mjs merge', 'run: gh pr merge 1'],
    ['      - name: Land\n', '      - run: gh api -X POST repos\n\n      - name: Land\n'],
    ['      - name: Land\n', '      - uses: termenbox/termenbox-ci/.github/actions/app-token@x\n        with:\n          permissions: \'{"contents":"write"}\'\n\n      - name: Land\n'],
    ['  gates:\n', '  gates:\n    environment: auto-land\n'],
    ['LAND_NO_LEDGER', 'K: ${{ secrets.LANDER_APP_KEY }}\n          LAND_NO_LEDGER'],
    ['    environment: auto-land\n', ''],
    ['      contents: read\n', '      contents: write\n'],
  ]) {
    assert.ok(LANDER.includes(from), from);
    assert.notDeepEqual(landerProblems(LANDER.replace(from, to)), [], to);
  }
  assert.equal(workflowProblems(LANDER.replace('needs.pick.outputs.pr', 'needs.pick.outputs.title'), LANDER_VALUES).length, 1);
});
