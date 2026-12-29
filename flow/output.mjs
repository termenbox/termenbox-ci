// The one script that writes a step output. The values appear in a public log, so they are a closed set, checked before
// they are written: one of three actions, a pull request number and a commit sha.
import { appendFileSync } from 'node:fs';

const ACTIONS = ['none', 'update', 'merge'];

export function emit({ action, pr, sha }, file = process.env.GITHUB_OUTPUT) {
  const none = action === 'none';
  if (!ACTIONS.includes(action) || (!none && !(Number.isInteger(pr) && pr > 0 && /^[0-9a-f]{40}$/.test(sha)))) throw new Error('output: not a value of the closed set');
  appendFileSync(file, `action=${action}\npr=${none ? '' : pr}\nsha=${none ? '' : sha}\n`);
}
