// Runs the flow code of the source's base branch over one change and prints its hard-stop reasons as JSON:
// `node classify.mjs <dir with that code> <base tip> <merge base> <head>`. A process of its own, so that the code is
// given no key; the git directory and the empty work tree come from the environment.

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [dir, tip, from, to] = process.argv.slice(2);
const flow = await import(pathToFileURL(join(dir, 'scripts/flow.mjs')));
const cwd = process.cwd();
const context = flow.diffContext(flow.baseContext(tip, cwd), from, to, cwd, 'develop');
process.stdout.write(JSON.stringify(flow.classify(flow.changesBetween(from, to, cwd), context, flow.CONFIG.hard_stop)));
