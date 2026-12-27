// The daily heartbeat of the ready flow, written by the source's own ledger script of the base branch into the ledger
// repository. Every other job runs with the ledger off; this one turns it on for its own child processes. It prints one
// word.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { call } from './api.mjs';
import { SOURCE_URL, bareClone, git } from './git.mjs';

const CODE = ['scripts/ledger.mjs', 'scripts/ledger-flush.mjs', '.github/process.json'];

/** `'written'`, or `'present'` when the ledger already holds today's. Throws when it cannot be sure the ledger has it. */
export function heartbeat({ remote, token, work, now, ticks, openPrs, env }) {
  const gitDir = join(work, 'source.git');
  bareClone(gitDir, remote, ['refs/heads/develop'], token, ['--depth=1']);
  const dir = join(work, 'code');
  for (const path of CODE) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), git(gitDir, ['cat-file', 'blob', `refs/heads/develop:${path}`]));
  }
  const state = join(work, 'state');
  // the script locks inside its state directory and does not make it before the first flush
  mkdirSync(join(state, 'termenbox-ledger'), { recursive: true });
  const child = { ...env, PATH: process.env.PATH, HOME: process.env.HOME, XDG_STATE_HOME: state, LEDGER_BOX: 'ci', LEDGER_OFF: '0' };
  const ledger = (...args) => execFileSync(process.execPath, [join(dir, 'scripts/ledger.mjs'), ...args], { env: child, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'ignore'] });
  const day = now.toISOString().slice(0, 10);
  const today = () => Number(ledger('count', '--repo', '--type', 'sys.heartbeat', '--box', 'ci', '--since', day));
  ledger('flush'); // brings the local clone up to date
  if (today() > 0) return 'present';
  ledger('record', 'sys.heartbeat', 'src=ci', `day=${day}`, `ticks=${ticks}`, `open_prs=${openPrs}`);
  ledger('flush');
  // `record` never fails its caller: only the count tells
  if (!(today() > 0)) throw new Error('record: the heartbeat is not in the ledger');
  return 'written';
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { SOURCE_TOKEN, LEDGER_TOKEN, GITHUB_TOKEN, OPEN_PRS, RUNNER_TEMP } = process.env;
  const work = mkdtempSync(join(RUNNER_TEMP ?? tmpdir(), 'record-'));
  const now = new Date();
  try {
    // passes of the last 24 hours
    const since = new Date(now - 86400e3).toISOString().slice(0, 19);
    const runs = await call(GITHUB_TOKEN, `https://api.github.com/repos/termenbox/termenbox-ci/actions/workflows/pr-ready.yaml/runs?per_page=1&created=%3E%3D${since}Z`);
    console.log(heartbeat({ remote: SOURCE_URL, token: SOURCE_TOKEN, work, now, ticks: runs.total_count, openPrs: Number(OPEN_PRS), env: { LEDGER_TOKEN } }));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
