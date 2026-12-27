// The one place a value leaves a job: an int or a full sha, checked before it is written. The repository is public.
import { appendFileSync } from 'node:fs';

export function line(key, value) {
  const int = Number.isInteger(value) && value >= 0;
  if (!/^[a-z_]+$/.test(key) || !(int || /^[0-9a-f]{40}$/.test(value))) throw new Error('output: not a closed value');
  return `${key}=${value}\n`;
}

export const output = (key, value) => appendFileSync(process.env.GITHUB_OUTPUT, line(key, value));
