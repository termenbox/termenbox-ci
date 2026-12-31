// The ready flow: one state for each open pull request of the source that is not a draft, kept as the `flow` commit
// status on its head. Every run reads them all again, so a second event, a missed one and a stale status are the same
// case; a head whose state is unchanged gets nothing, and a head that could not be read through the API keeps what it
// has. No code of a pull request runs: the objects are read from a bare clone, and the rules are those of the base
// branch. It prints three counts.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { openChange } from '../review/change.mjs';
import { outOfScope } from '../review/hardstop.mjs';
import { ciApi } from './api.mjs';
import { SOURCE_URL, bareClone, git } from './git.mjs';

const SOURCE = 'termenbox/termenbox-source';
// `ci-quick` is what a pull request push posts in place of `ci`; the base branch's rules say what it is good for
const CONTEXTS = ['ci', 'ci-quick', 'go-getter', 'docs'];
// the weekly scorecard and the walkthrough jobs of this repo open pull requests as this app, on these branches
const DOCS_APP = 'termenbox-ci-publisher[bot]';
const DOCS_BRANCH = /^docs\/(scorecard-\d{4}-\d{2}-\d{2}|media-\d+)$/;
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
    // a run that is gone vouches for nothing; any other failed read is not an answer
    const run = id ? await conclusion(id).catch((e) => { if (e.status === 404) return null; throw e; }) : null;
    out[name] = { state: s.state, by: s.creator?.login, run };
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

/** True while a commit of the pull request carries the trailer that keeps it outside the flow. */
function exempt({ gitDir, cfg, tip, head, now }) {
  const { skip_trailer: trailer, skip_trailer_until: until } = cfg.auto_land ?? {};
  if (!trailer || !(now.toISOString().slice(0, 10) < until)) return false;
  try {
    return git(gitDir, ['log', '--format=%B', `${tip}..${head}`, '--']).toString('utf8').split('\n').some((l) => l.trimEnd() === trailer);
  } catch {
    return false; // a head that cannot be read gets its state, which says so
  }
}

/** The state by the base branch's rules, from the clone and `seen`, what the API said of the head. */
function decide({ pr, gitDir, work, cfg, tip, seen }) {
  const change = openChange({ gitDir, scratch: work, baseTip: tip, head: pr.head.sha });
  const docsJob = pr.user?.login === DOCS_APP && DOCS_BRANCH.test(pr.head.ref ?? '');
  const scope = outOfScope({ pr: docsJob ? { ...pr, user: { login: cfg.agent_app } } : pr, tip, change, gitDir, work });
  if (scope === 'unlisted-author') return { state: 'stop', reason: 'foreign-author' };
  const flow = join(work, 'flow');
  // the base branch's code gets the git directory and no token
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, GIT_DIR: gitDir, GIT_WORK_TREE: join(flow, 'tree'), GIT_INDEX_FILE: join(flow, 'no-index') };
  const node = (args, input) => JSON.parse(execFileSync(process.execPath, args, { cwd: join(flow, 'tree'), env, input, encoding: 'utf8', timeout: 120_000, stdio: ['pipe', 'pipe', 'ignore'] }));
  const facts = {
    ...seen,
    stops: scope ? node([CLASSIFY, flow, tip, change.base, change.head]) : {},
    paths: change.changed,
    entries: linesOf(gitDir, change.base, change.head),
    changes: change.entries.map((e) => ({ path: e.path, from: e.from ?? null })),
    labels: (pr.labels ?? []).map((l) => l.name),
    behind: change.base !== tip,
  };
  return node([DECIDE, flow], JSON.stringify(facts));
}

/** A failed API read throws; a change the rules cannot read is a stop. */
async function stateOf({ api, pr, gitDir, work, cfg, tip, statuses }) {
  if (pr.head.repo?.full_name !== SOURCE) return { state: 'stop', reason: 'foreign-author' };
  if (pr.base.ref !== 'develop') return { state: 'stop', reason: 'release' };
  const seen = { contexts: await contextsOf(statuses, api.conclusion), stacked: ((await api.pull(pr.number)).stack?.size ?? 1) > 1 };
  try {
    return decide({ pr, gitDir, work, cfg, tip, seen });
  } catch {
    return { state: 'stop', reason: 'unreadable' }; // fails closed
  }
}

// a status belongs to a commit, so pull requests on one head share it: the most blocking one speaks for all
const rank = (description) => (description.startsWith('stop') ? 0 : description.startsWith('needs') ? 1 : 2);

/** `{ open, posted, failed }`. `failed` counts heads whose status could not be read or written. */
export async function reconcile({ api, remote, token, work, target, now = new Date() }) {
  const prs = (await api.pulls()).filter((p) => p.draft === false).sort((a, b) => a.number - b.number);
  const count = { open: prs.length, posted: 0, failed: 0 };
  if (!prs.length) return count;
  const gitDir = join(work, 'source.git');
  bareClone(gitDir, remote, ['refs/heads/develop', ...prs.map((p) => `refs/pull/${Number(p.number)}/head`)], token);
  const tip = git(gitDir, ['rev-parse', '--verify', 'refs/heads/develop']).toString().trim();
  const cfg = JSON.parse(git(gitDir, ['cat-file', 'blob', `${tip}:.github/process.json`]).toString('utf8'));
  const heads = new Map();
  for (const pr of prs) {
    if (exempt({ gitDir, cfg, tip, head: pr.head.sha, now })) continue;
    heads.set(pr.head.sha, [...(heads.get(pr.head.sha) ?? []), pr]);
  }
  for (const [sha, sharing] of heads) {
    try {
      const statuses = await api.statuses(sha);
      const found = [];
      for (const pr of sharing) found.push(describe(await stateOf({ api, pr, gitDir, work: mkdtempSync(join(work, 'pr-')), cfg, tip, statuses })));
      const description = found.sort((a, b) => rank(a) - rank(b))[0];
      if (statuses.find((s) => s.context === 'flow')?.description === description) continue;
      await api.post(sha, { context: 'flow', state: ['failure', 'pending', 'success'][rank(description)], description, ...(target ? { target_url: target } : {}) });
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
    if (count.failed) process.exitCode = 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
