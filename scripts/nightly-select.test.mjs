// node --test scripts/nightly-select.test.mjs : the commit release-nightly.yaml picks, its select step run against a stand-in `gh`.
// A push to develop runs a smoke set and still posts `ci`, so a commit needs `ci` and a sign that the full set ran on it: the
// `ci-full` status, or a green manual run of main for it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const text = readFileSync(new URL('../.github/workflows/release-nightly.yaml', import.meta.url), 'utf8');
const script = text.slice(text.indexOf('\n      - id: s\n')).split(/^        run: \|\n/m)[1].split(/^ {0,8}\S/m)[0].replace(/^ {10}/gm, '');
const [NEW, OLD] = ['a'.repeat(40), 'b'.repeat(40)];
const run = (sha, o = {}) => ({ databaseId: 5, displayTitle: `CI · manual · ${sha}`, createdAt: '2026-01-01T00:00:00Z', status: 'completed', conclusion: 'success', ...o });

function pick({ statuses, runs = [], result = 'success' }) {
  const dir = mkdtempSync(join(tmpdir(), 'nightly-'));
  const bin = (name, body) => { writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`); chmodSync(join(dir, name), 0o755); };
  writeFileSync(join(dir, 's.json'), JSON.stringify({ statuses, runs, result }));
  bin('gh', `S='${join(dir, 's.json')}'
all="$*"; expr=.
while [ $# -gt 0 ]; do case "$1" in --jq|-q) expr=$2 ;; esac; [ -n "\${first:-}" ] || first=$1; [ -n "\${second:-}" ] || { [ "$1" = "$first" ] || second=$1; }; shift; done
case "$all" in
  "api repos/"*"/commits?sha=develop"*) jq -n '[{sha:"${NEW}"},{sha:"${OLD}"}]' | jq -r "$expr" ;;
  "api repos/"*"/status "*) c=\${second%/status}; c=\${c##*/}; jq --arg c "$c" '{statuses:[(.statuses[$c]//[])[]|{context:.,state:"success"}]}' "$S" | jq -r "$expr" ;;
  "run list "*"--event workflow_dispatch --branch main"*) jq .runs "$S" | jq -r "$expr" ;;
  "run view "*) jq '{jobs:[{name:"CI result",conclusion:.result}]}' "$S" | jq -r "$expr" ;;
  *) exit 9 ;;
esac`);
  bin('git', `case "$1" in show) echo 'version = "1.2.3"' ;; esac`);
  const out = join(dir, 'out');
  writeFileSync(out, '');
  const env = { PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: out, GITHUB_REPOSITORY: 'o/ci', GH_TOKEN: 'x', CI_TOKEN: 'y', EVENT: 'workflow_dispatch', DISPATCH_PUBLISH: 'false', TB_RELEASE_TOOLS: fileURLToPath(new URL('../release', import.meta.url)) };
  const r = spawnSync('bash', ['-e', '-c', script], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return { sha: /^sha=(.*)$/m.exec(readFileSync(out, 'utf8'))?.[1] ?? '', out: r.stdout };
}

test('ci alone, as a smoke run of a push posts it, is not enough', () => {
  const r = pick({ statuses: { [NEW]: ['ci'], [OLD]: ['ci'] } });
  assert.equal(r.sha, '');
  assert.match(r.out, /nothing to release/);
});

test('the newest commit with ci and ci-full is picked, and ci-full without ci is not', () => {
  assert.equal(pick({ statuses: { [NEW]: ['ci'], [OLD]: ['ci', 'ci-full'] } }).sha, OLD);
  assert.equal(pick({ statuses: { [NEW]: ['ci', 'ci-full'], [OLD]: ['ci', 'ci-full'] } }).sha, NEW);
  assert.equal(pick({ statuses: { [NEW]: ['ci-full'] } }).sha, '');
});

test('a green manual run of the commit, as the daily run is, counts in place of ci-full', () => {
  assert.equal(pick({ statuses: { [NEW]: ['ci'], [OLD]: ['ci'] }, runs: [run(OLD)] }).sha, OLD);
});

test('a push or pull request run, a red or unfinished one, a later red one and a skipped CI result do not count', () => {
  const statuses = { [OLD]: ['ci'] };
  for (const runs of [[run(OLD, { displayTitle: `CI · push · ${OLD}` })], [run(OLD, { displayTitle: `CI · PR #7 · ${OLD}` })], [run(OLD, { conclusion: 'failure' })],
    [run(OLD, { status: 'in_progress', conclusion: '' })], [run(OLD), run(OLD, { conclusion: 'failure', createdAt: '2026-01-02T00:00:00Z' })], [run(NEW)]])
    assert.equal(pick({ statuses, runs }).sha, '', JSON.stringify(runs));
  assert.equal(pick({ statuses, runs: [run(OLD)], result: 'skipped' }).sha, '');
});
