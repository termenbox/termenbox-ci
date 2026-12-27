// The ready flow: one state for each open pull request of the source that is not a draft, kept as the `flow` commit
// status on its head. Every run reads them all again, so a second event, a missed one and a stale status are the same
// case; a head whose state is unchanged gets nothing. No code of a pull request runs: the objects are read from a bare
// clone, and the rules are those of the base branch. It prints three counts.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { openChange } from '../review/change.mjs';
import { outOfScope } from '../review/hardstop.mjs';
import { ciApi } from './api.mjs';
import { SOURCE_URL, bareClone, git } from './git.mjs';
import { output } from './output.mjs';

const SOURCE = 'termenbox/termenbox-source';
const CONTEXTS = ['ci', 'go-getter', 'docs'];
const RUN_URL = /^https:\/\/github\.com\/termenbox\/termenbox-ci\/actions\/runs\/(\d+)$/;
const CLASSIFY = fileURLToPath(new URL('../review/classify.mjs', import.meta.url));
const DECIDE = fileURLToPath(new URL('./decide.mjs', import.meta.url));
const STATE = /^(needs:(ci|test|split|review|fix|rebase)|window|stop:[a-z0-9:,._-]+)( [a-z0-9:,._-]+)*$/;

/** The status description: the state word first, then closed words only. */
export function describe({ state, reason, behind, hold }) {
  const words = state === 'stop' ? [`stop:${reason}`] : [state, reason, behind && 'behind', hold && 'hold'];
  const text = words.filter(Boolean).join(' ');
  return STATE.test(text) ? text.slice(0, 140) : 'stop:unreadable';
}

/** `{ name: { state, by, run } }` from the statuses of a head, newest first. `run` is the linked ci run's conclusion. */
export async function contextsOf(statuses, conclusion) {
  const out = {};
  for (const name of CONTEXTS) {
    const s = statuses.find((x) => x.context === name);
    if (!s) continue;
    const id = RUN_URL.exec(s.target_url ?? '')?.[1];
    out[name] = { state: s.state, by: s.creator?.login, run: id ? await conclusion(id) : null };
  }
  return out;
}

function linesOf(gitDir, base, head) {
  const fields = git(gitDir, ['diff', '-M', '--numstat', '-z', '--no-ext-diff', '--no-textconv', base, head, '--']).toString('utf8').split('\0');
  const out = [];
  for (let i = 0; i < fields.length && fields[i]; i++) {
    const [added, removed, name] = fields[i].split('\t');
    // a rename has an empty name here and both names in the next two fields
    const path = name || fields[(i += 2)];
    out.push({ path, lines: added === '-' ? 0 : Number(added) + Number(removed) });
  }
  return out;
}

async function stateOf({ api, pr, gitDir, work, statuses }) {
  if (pr.head.repo?.full_name !== SOURCE) return { state: 'stop', reason: 'foreign-author' };
  if (pr.base.ref !== 'develop') return { state: 'stop', reason: 'release' };
  const tip = git(gitDir, ['rev-parse', '--verify', 'refs/heads/develop']).toString().trim();
  const change = openChange({ gitDir, scratch: work, baseTip: tip, head: pr.head.sha });
  const scope = outOfScope({ pr, tip, change, gitDir, work });
  if (scope === 'unlisted-author') return { state: 'stop', reason: 'foreign-author' };
  const flow = join(work, 'flow');
  // the base branch's code gets the git directory and no token
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, GIT_DIR: gitDir, GIT_WORK_TREE: join(flow, 'tree'), GIT_INDEX_FILE: join(flow, 'no-index') };
  const node = (args, input) => JSON.parse(execFileSync(process.execPath, args, { cwd: join(flow, 'tree'), env, input, encoding: 'utf8', timeout: 120_000, stdio: ['pipe', 'pipe', 'ignore'] }));
  const facts = {
    stops: scope ? node([CLASSIFY, flow, tip, change.base, change.head]) : {},
    contexts: await contextsOf(statuses, api.conclusion),
    paths: change.changed,
    entries: linesOf(gitDir, change.base, change.head),
    changes: change.entries.map((e) => ({ path: e.path, from: e.from ?? null })),
    labels: (pr.labels ?? []).map((l) => l.name),
    behind: change.base !== tip,
    stacked: ((await api.pull(pr.number)).stack?.size ?? 1) > 1,
  };
  return node([DECIDE, flow], JSON.stringify(facts));
}

/** `{ open, posted, failed }`. `failed` counts heads whose status could not be read or written. */
export async function reconcile({ api, remote, token, work, target }) {
  const prs = (await api.pulls()).filter((p) => p.draft === false);
  const count = { open: prs.length, posted: 0, failed: 0 };
  if (!prs.length) return count;
  const gitDir = join(work, 'source.git');
  bareClone(gitDir, remote, ['refs/heads/develop', ...prs.map((p) => `refs/pull/${Number(p.number)}/head`)], token);
  for (const pr of prs) {
    try {
      const statuses = await api.statuses(pr.head.sha);
      const scratch = mkdtempSync(join(work, 'pr-'));
      let state;
      try {
        state = await stateOf({ api, pr, gitDir, work: scratch, statuses });
      } catch {
        state = { state: 'stop', reason: 'unreadable' }; // fails closed
      }
      const description = describe(state);
      const last = statuses.find((s) => s.context === 'flow');
      if (last?.description === description) continue;
      await api.post(pr.head.sha, { context: 'flow', state: description.startsWith('stop') ? 'failure' : description.startsWith('window') ? 'success' : 'pending', description, ...(target ? { target_url: target } : {}) });
      count.posted++;
    } catch {
      count.failed++;
    }
  }
  return count;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { SOURCE_TOKEN, GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_RUN_ID, RUNNER_TEMP } = process.env;
  const work = mkdtempSync(join(RUNNER_TEMP ?? tmpdir(), 'flow-'));
  try {
    const count = await reconcile({ api: ciApi(SOURCE_TOKEN, GITHUB_TOKEN), remote: SOURCE_URL, token: SOURCE_TOKEN, work, target: `https://github.com/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}` });
    console.log(`open=${count.open} posted=${count.posted} failed=${count.failed}`);
    output('open_prs', count.open);
    if (count.failed) process.exitCode = 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
