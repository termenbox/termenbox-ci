// `node decide.mjs <dir with the flow code of the base branch>`: the facts of one head on stdin, its flow state on
// stdout, decided by the base branch's own rules. A process of its own, so that that code is given no token.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const flow = await import(pathToFileURL(join(process.argv[2], 'scripts/flow.mjs')));
const { entries, changes, ...facts } = JSON.parse(readFileSync(0, 'utf8'));
// the size tiers count source: tests and documents do not add to it
const source = entries.filter((e) => !flow.isTestPath(e.path) && !e.path.endsWith('.md'));
const state = flow.flowState({
  ...facts,
  draft: false,
  size: { lines: source.reduce((n, e) => n + e.lines, 0), files: source.length },
  docsOnly: flow.docsOnly(changes),
  // no path to job map exists, so a green context is read as evidence that ran
  ran: true,
  // the review posts no verdict yet, so a head that passes CI waits at needs:review
  reviews: facts.reviews ?? [],
  rounds: 0,
  restarts: 0,
});
process.stdout.write(JSON.stringify(state));
