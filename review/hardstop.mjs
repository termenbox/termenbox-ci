// Who may be reviewed, and which change may not: both decided by what the source's base branch records, never by a
// list kept here. Anything that cannot be read throws, and the caller then asks no model.

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// the flow code and what it imports and reads
const CODE = ['scripts/flow.mjs', 'scripts/check-security-surface.mjs', '.github/process.json'];
const CLASSIFY = fileURLToPath(new URL('./classify.mjs', import.meta.url));

/**
 * `'unlisted-author'`, `'hard-stop'` or null for the pull request `pr` whose change is `change`. Only code of a base
 * on `develop` is run: any other base is a stop by itself.
 */
export function outOfScope({ pr, change, gitDir, work }) {
  const tip = pr.base.sha;
  const dir = join(work, 'flow');
  const empty = join(dir, 'tree');
  mkdirSync(empty, { recursive: true });
  const show = (path) => execFileSync('git', ['--git-dir', gitDir, 'cat-file', 'blob', `${tip}:${path}`], { maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'] });
  const config = JSON.parse(show('.github/process.json'));
  const listed = [config.owner_login, config.agent_app];
  if (!listed.every((l) => typeof l === 'string' && l !== '')) throw new Error('hardstop: no author list');
  if (!listed.includes(pr.user?.login)) return 'unlisted-author';
  if (pr.base.ref !== 'develop') return 'hard-stop';
  for (const path of CODE) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), show(path));
  }
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, GIT_DIR: gitDir, GIT_WORK_TREE: empty, GIT_INDEX_FILE: join(dir, 'no-index') };
  const out = execFileSync(process.execPath, [CLASSIFY, dir, tip, change.base, change.head], { cwd: empty, env, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'ignore'] });
  const reasons = JSON.parse(out);
  if (reasons === null || typeof reasons !== 'object' || Array.isArray(reasons)) throw new Error('hardstop: no answer');
  return Object.keys(reasons).length ? 'hard-stop' : null;
}
