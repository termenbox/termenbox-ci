// The lander: `node lander.mjs pick | update | merge | record`, one job each. Off unless the source's base branch says
// `auto_land.enabled`. `pick` reads every gate again and chooses at most one pull request; `update` merges the base into
// its head; `merge` runs the base branch's land.sh, pinned to the sha that passed the gates. A key of the lander app
// becomes a token inside the one step that writes, and only when there is something to write. No code of a pull request
// runs here. Each prints one word.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { all, call, ciApi } from './api.mjs';
import { SOURCE_URL, bareClone, git } from './git.mjs';
import { emit } from './output.mjs';
import { sourceLedger } from './record.mjs';
import { exempt, stateOf } from './run.mjs';

const SOURCE = 'termenbox/termenbox-source';
const API = 'https://api.github.com';
const MINT = fileURLToPath(new URL('../.github/actions/app-token/mint.sh', import.meta.url));
const LABEL = 'auto-land';
const PAUSE = 'auto-land-pause';

const hasLabel = (pr, name) => (pr.labels ?? []).some((l) => l.name === name);

/** A `hold` counts until someone other than the agent app takes it off. */
async function held(api, cfg, pr) {
  if (hasLabel(pr, 'hold')) return true;
  let on = false;
  for (const e of await api.timeline(pr.number)) {
    if (e.label?.name !== 'hold') continue;
    if (e.event === 'labeled') on = true;
    else if (e.event === 'unlabeled' && e.actor?.login !== cfg.agent_app) on = false;
  }
  return on;
}

/** The pull request's own state: open, ready, queued, not held. The base is judged by the caller. */
async function waits(api, cfg, pr) {
  if (pr.state !== 'open' || pr.draft !== false || pr.head.repo?.full_name !== SOURCE || !hasLabel(pr, LABEL) || (await held(api, cfg, pr))) return true;
  const last = new Map();
  for (const r of await api.reviews(pr.number)) if (r.state !== 'COMMENTED') last.set(r.user?.login, r.state);
  return [...last.values()].includes('CHANGES_REQUESTED');
}

/** True while nothing may land: a pause, a `develop` that is not green or too far ahead of its runs, the cap. */
async function closed(api, cfg, now) {
  const { max_in_flight: flight, cap_24h: cap } = cfg.auto_land;
  if ((await api.pauses()).length) return true;
  let waiting = 0;
  for (const sha of await api.developCommits()) {
    const ci = (await api.statuses(sha)).find((s) => s.context === 'ci' && s.creator?.login === cfg.status_app);
    if (!ci || ci.state === 'pending') {
      waiting++;
      continue;
    }
    return !(ci.state === 'success' && waiting < flight) || (await api.landings(new Date(now - 86400e3))) >= cap;
  }
  return true; // no finished run among the newest commits
}

async function queueSlow(api, cfg) {
  const seconds = (await api.queueWaits()).sort((a, b) => a - b);
  return !(seconds.length && seconds[Math.floor(seconds.length / 2)] < cfg.auto_land.ci_wait_p50_seconds_max);
}

// The change of `head` against its base, byte for byte but for what moves when the base does: blob names and line
// numbers. (`git patch-id` ignores whitespace, and its `--verbatim` needs a newer git than every box has.)
const change = (gitDir, tip, head) => {
  const base = git(gitDir, ['merge-base', tip, head]).toString().trim();
  return git(gitDir, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', '--full-index', base, head, '--']).toString('latin1').replace(/^index .*$/gm, '').replace(/^@@ .*$/gm, '@@');
};

/**
 * Whether the lander's update-branch made this merge. A git author name or email is anyone's to set, so GitHub is asked:
 * the account it gives the commit to, and its own signature as the committer.
 */
async function landerMerge(api, cfg, sha) {
  const c = await api.commit(sha);
  return c.author?.login === cfg.lander_app && c.committer?.login === 'web-flow' && c.commit?.verification?.verified === true;
}

/** `head` and the heads before it that the lander's base merges left with the same change, newest first. */
async function carried(api, cfg, gitDir, tip, head) {
  const heads = [head];
  const same = change(gitDir, tip, head);
  for (let at = head; ; ) {
    const [before, merged, more] = git(gitDir, ['log', '-1', '--format=%P', at, '--']).toString().trim().split(' ');
    if (!merged || more) return heads;
    try {
      git(gitDir, ['merge-base', '--is-ancestor', merged, tip]);
    } catch {
      return heads;
    }
    if (change(gitDir, tip, before) !== same || !(await landerMerge(api, cfg, at))) return heads;
    heads.push((at = before));
  }
}

/**
 * When the unbroken `window` state of these heads began, or null when the newest head is not in it. A head's own wait for
 * CI, before its first window, does not break it; every other state does, on this head and on all before it.
 */
async function windowSince(api, cfg, heads) {
  let since = null;
  for (const [i, sha] of heads.entries()) {
    let waited = false;
    for (const s of (await api.statuses(sha)).filter((x) => x.context === 'flow' && x.creator?.login === cfg.status_app)) {
      if (s.description?.startsWith('needs:ci')) waited = true;
      else if (waited || !s.description?.startsWith('window')) return since;
      else since = Math.min(since ?? Infinity, Date.parse(s.created_at));
    }
    if (i === 0 && since === null) return null;
  }
  return since;
}

/**
 * `{ action: 'none' | 'update' | 'merge', pr?, sha? }`. `records(pr, heads)` gives the review records of those heads in
 * the shape of review/verdict.mjs `effects`; none are stored yet, so only a head that needs no review passes.
 */
export async function pick({ api, remote, token, work, now = new Date(), records = async () => [] }) {
  const none = { action: 'none' };
  const cfg = await api.config();
  if (cfg.auto_land?.enabled !== true) return none;
  if ((await closed(api, cfg, now)) || (await queueSlow(api, cfg))) return none;
  const prs = [];
  for (const pr of (await api.pulls()).sort((a, b) => a.number - b.number)) {
    if (pr.base.ref === 'develop' && !(await waits(api, cfg, pr))) prs.push(pr);
  }
  if (!prs.length) return none;
  const gitDir = join(work, 'source.git');
  bareClone(gitDir, remote, ['refs/heads/develop', ...prs.map((p) => `refs/pull/${Number(p.number)}/head`)], token);
  const tip = git(gitDir, ['rev-parse', '--verify', 'refs/heads/develop']).toString().trim();
  for (const pr of prs) {
    const sha = pr.head.sha;
    if (exempt({ gitDir, cfg, tip, head: sha, now })) continue;
    const heads = await carried(api, cfg, gitDir, tip, sha);
    const statuses = await api.statuses(sha);
    const found = await stateOf({ api, pr, gitDir, work: mkdtempSync(join(work, 'pr-')), cfg, tip, statuses, reviews: await records(pr, heads) });
    if (found.state !== 'window') continue;
    const paths = git(gitDir, ['diff', '--name-only', '--no-renames', '-z', `${tip}...${sha}`, '--']).toString().split('\0').filter(Boolean);
    const light = paths.every((p) => /^docs\/(plans|skills)\//.test(p));
    const minutes = light ? cfg.auto_land.veto_minutes_plans_skills : cfg.auto_land.veto_minutes;
    const since = await windowSince(api, cfg, heads);
    if (since === null || !(now - since >= minutes * 60e3)) continue;
    if (!found.behind) return { action: 'merge', pr: pr.number, sha };
    let updates = 0;
    for (const at of git(gitDir, ['log', '--merges', '--format=%H', `${tip}..${sha}`, '--']).toString().split('\n').filter(Boolean)) {
      if (await landerMerge(api, cfg, at)) updates++;
    }
    if (updates < cfg.auto_land.max_update_rounds) return { action: 'update', pr: pr.number, sha };
  }
  return none;
}

/** The pull request a writing step may still act on, read again at the moment of the write, or null. */
async function current({ api, pr, sha, app }) {
  if (!pr || !sha || !app.appId || !app.appKey) return null;
  const cfg = await api.config();
  if (cfg.auto_land?.enabled !== true || (await api.pauses()).length) return null;
  const found = await api.pull(pr);
  if (found.head.sha !== sha || (await waits(api, cfg, found))) return null;
  return { cfg, found };
}

export function mintToken({ appId, appKey, permissions }) {
  return execFileSync('bash', [MINT], { env: { PATH: process.env.PATH, APP_ID: appId, APP_KEY: appKey, REPO: SOURCE, PERMISSIONS: JSON.stringify(permissions), MINT_STDOUT: '1' }, encoding: 'utf8' }).trim();
}

export async function update({ api, pr, sha, app, mint = mintToken }) {
  if (!(await current({ api, pr, sha, app }))) return 'idle';
  await api.update(mint({ ...app, permissions: { contents: 'write' } }), pr, sha);
  return 'ran';
}

const run = (cmd, args, options) => spawnSync(cmd, args, { ...options, stdio: 'inherit' }).status;

/** `source` is a checkout of the source's base branch: its land.sh does the one write. */
export async function merge({ api, pr, sha, app, source, mint = mintToken, exec = run, now = new Date() }) {
  const at = await current({ api, pr, sha, app });
  if (!at) return 'idle';
  if (at.found.base.ref !== 'develop') throw new Error('lander: the base is not develop');
  if (await closed(api, at.cfg, now)) return 'idle';
  // statuses are read by land.sh itself, with the same token
  const token = mint({ ...app, permissions: { contents: 'write', pull_requests: 'write', statuses: 'read' } });
  const code = exec('sh', ['scripts/land.sh', String(pr)], { cwd: source, env: { PATH: process.env.PATH, HOME: process.env.HOME, GH_TOKEN: token, LAND_PHASE: 'merge', LAND_SHA: sha, LAND_WORD: 'auto', LAND_NO_LEDGER: '1' } });
  // 1 is a refusal, which the record job writes down
  if (code !== 0 && code !== 1) throw new Error('lander: land.sh did not run to an answer');
  return 'ran';
}

const AREAS = [['docs', ['docs/']], ['client', ['packages/client/']], ['server', ['packages/server/']], ['core', ['packages/core/']], ['native', ['packages/native/']], ['scripts', ['scripts/', '.github/', '.claude/']]];

/** The ledger record of a merge run, as `ledger.mjs record` arguments. */
export async function outcome({ api, pr, sha }) {
  const cfg = await api.config();
  const found = await api.pull(pr);
  if (!(found.merged && found.merged_by?.login === cfg.lander_app && found.head.sha === sha)) return ['land.aborted', `pr=${pr}`, `sha=${sha}`, 'reason=land-refused'];
  const paths = await api.files(pr);
  const area = AREAS.find(([, roots]) => paths.length && paths.every((p) => roots.some((r) => p.startsWith(r))))?.[0] ?? 'other';
  const lines = found.additions + found.deletions;
  const tier = lines <= 400 ? 'small' : lines <= 1500 ? 'medium' : 'large';
  const updates = (await api.commits(pr)).filter((c) => c.parents.length > 1).length;
  return ['pr.landed', 'repo=src', `pr=${pr}`, `sha=${sha}`, 'word=auto', `area=${area}`, `tier=${tier}`, `lines=${lines}`, `rounds=${updates + 1}`, `updates=${updates}`, 'waited_ms=0'];
}

export function landerApi(sourceToken, ciToken) {
  const repo = `${API}/repos/${SOURCE}`;
  const ci = `${API}/repos/termenbox/termenbox-ci`;
  const config = async () => JSON.parse(Buffer.from((await call(sourceToken, `${repo}/contents/.github/process.json?ref=develop`)).content, 'base64').toString('utf8'));
  return {
    ...ciApi(sourceToken, ciToken),
    config,
    pauses: () => call(sourceToken, `${repo}/issues?state=open&labels=${PAUSE}&per_page=1`),
    timeline: (n) => all(sourceToken, `${repo}/issues/${n}/timeline`),
    reviews: (n) => all(sourceToken, `${repo}/pulls/${n}/reviews`),
    commit: (sha) => call(sourceToken, `${repo}/commits/${sha}`),
    files: async (n) => (await all(sourceToken, `${repo}/pulls/${n}/files`)).map((f) => f.filename),
    commits: (n) => all(sourceToken, `${repo}/pulls/${n}/commits`),
    developCommits: async () => (await call(sourceToken, `${repo}/commits?sha=develop&per_page=20`)).map((c) => c.sha),
    landings: async (since) => {
      const cfg = await config();
      let n = 0;
      for (let page = 1; page <= 5; page++) {
        const got = await call(sourceToken, `${repo}/pulls?state=closed&base=develop&sort=updated&direction=desc&per_page=100&page=${page}`);
        for (const p of got) {
          if (p.merged_at && new Date(p.merged_at) >= since && (await call(sourceToken, `${repo}/pulls/${p.number}`)).merged_by?.login === cfg.lander_app) n++;
        }
        if (got.length < 100 || new Date(got.at(-1).updated_at) < since) return n;
      }
      throw new Error('api: a list too long to read whole');
    },
    // seconds each job of the newest finished CI runs waited for a runner
    queueWaits: async () => {
      const { workflow_runs: runs } = await call(ciToken, `${ci}/actions/workflows/ci.yaml/runs?status=completed&per_page=5`);
      const out = [];
      for (const r of runs) {
        for (const j of (await call(ciToken, `${ci}/actions/runs/${r.id}/jobs?per_page=100`)).jobs) {
          if (j.started_at && j.conclusion !== 'skipped') out.push((Date.parse(j.started_at) - Date.parse(j.created_at)) / 1000);
        }
      }
      return out;
    },
    update: async (token, n, sha) => {
      const res = await fetch(`${repo}/pulls/${n}/update-branch`, { method: 'PUT', body: JSON.stringify({ expected_head_sha: sha }), headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`api: ${res.status}`);
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const step = process.argv[2];
  const { SOURCE_TOKEN, GITHUB_TOKEN, LEDGER_TOKEN, LANDER_APP_ID, LANDER_APP_KEY, ACTION, PR, SHA, RUNNER_TEMP } = process.env;
  const api = landerApi(SOURCE_TOKEN, GITHUB_TOKEN);
  const work = mkdtempSync(join(RUNNER_TEMP ?? tmpdir(), 'lander-'));
  // a step acts only on the action it is for
  const mine = (action) => (ACTION === action ? { pr: Number(PR), sha: SHA } : { pr: null, sha: '' });
  const app = { appId: LANDER_APP_ID, appKey: LANDER_APP_KEY };
  try {
    if (step === 'pick') {
      const found = await pick({ api, remote: SOURCE_URL, token: SOURCE_TOKEN, work });
      emit(found);
      console.log(found.action);
    } else if (step === 'update') console.log(await update({ api, app, ...mine('update') }));
    else if (step === 'merge') console.log(await merge({ api, app, ...mine('merge'), source: 'source' }));
    else if (step === 'record') {
      const { pr, sha } = mine('merge');
      if (pr) {
        const ledger = sourceLedger({ remote: SOURCE_URL, token: SOURCE_TOKEN, work, env: { LEDGER_TOKEN } });
        ledger('record', ...(await outcome({ api, pr, sha })), 'src=ci');
        ledger('flush');
      }
      console.log(pr ? 'written' : 'none');
    } else throw new Error('lander: pick, update, merge or record');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
