// The relay and status app of the public repos: one ready pull request gets one `review` commit status on its head. It
// calls no model itself: `start` is how a review is asked for, and only a listed author's pull request reaches it.
// `api(method, path, body)` acts as the status app. A status is public, so its words come from a closed set and never
// from the change, a gate or an error. The verdict only advises: nothing is merged or approved.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openChange } from './change.mjs';
import { ANCHOR, prices } from './gates/prices.mjs';
import { workflows } from './gates/workflows.mjs';
import { verdict } from './verdict.mjs';

export const PROFILES = {
  'termenbox/termenbox-prices': { gate: 'prices', check: prices, models: false },
  'termenbox/termenbox-native-ci': { gate: 'workflows', check: workflows, models: true },
};

const STATUS = {
  pass: ['success', 'pass'],
  block: ['failure', 'blocked'],
  hold: ['failure', 'held for the owner'],
  'no-verdict': ['error', 'no verdict'],
  waiting: ['pending', 'waiting for review'],
  unlisted: ['pending', 'not checked: author not listed'],
};

/** The gate of the repo over the change of `pr`; throws when the change cannot be read. */
function gate({ check }, { pr, gitDir, work, anchor }) {
  const change = openChange({ gitDir, scratch: work, baseTip: pr.base.sha, head: pr.head.sha });
  // the anchor is neither side of the change, so `change.read` does not answer for it
  const read = (sha, path) => {
    if (sha !== anchor) return change.read(sha, path);
    try {
      return execFileSync('git', ['--git-dir', gitDir, 'cat-file', 'blob', `${sha}:${path}`], { encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return null;
    }
  };
  return check({ changed: change.changed, base: change.base, head: change.head, read, anchor }).result;
}

/**
 * Handles pull request `number` of the public repo `repo`. `gitDir` holds its base, head and the price anchor;
 * `authors` is the list of logins that are checked. `start({ repo, number, head, gates })` asks for a model review.
 * Returns `'posted'`, `'skipped'` (nothing to say: unknown repo, draft, not open) or `'failed'`.
 */
export async function relay({ repo, number, gitDir, authors, api, start, anchor = ANCHOR, scratch = tmpdir() }) {
  const profile = Object.hasOwn(PROFILES, repo) ? PROFILES[repo] : null;
  if (!profile) return 'skipped';
  let work;
  try {
    const pr = await api('GET', `repos/${repo}/pulls/${number}`);
    if (pr.state !== 'open' || pr.draft !== false) return 'skipped';
    const head = pr.head.sha;
    const post = async (word) => {
      // a change into another branch was read against that branch, so it gets no success
      const passable = typeof pr.base.ref === 'string' && pr.base.ref === pr.base.repo?.default_branch;
      const [state, description] = STATUS[word === 'pass' && !passable ? 'no-verdict' : word];
      await api('POST', `repos/${repo}/statuses/${head}`, { state, context: 'review', description });
      return 'posted';
    };
    if (!Array.isArray(authors) || !authors.length || !authors.every((a) => typeof a === 'string' && a !== '')) return await post('no-verdict');
    if (!authors.includes(pr.user?.login)) return await post('unlisted');

    let gates;
    try {
      work = mkdtempSync(join(scratch, 'relay-'));
      gates = { [profile.gate]: gate(profile, { pr, gitDir, work, anchor }) };
    } catch {
      return await post('no-verdict');
    }
    // the gate alone: final where no model runs, and a failed or unreadable one asks no model anywhere
    const found = verdict({ open: [], gates, wanted: [profile.gate], models: false }).verdict;
    if (!profile.models || found === 'block' || found === 'no-verdict') return await post(found);

    await post('waiting');
    try {
      await start({ repo, number, head, gates });
    } catch {
      return await post('no-verdict');
    }
    return 'posted';
  } catch {
    return 'failed';
  } finally {
    if (work) rmSync(work, { recursive: true, force: true });
  }
}
