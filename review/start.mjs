// Starts the review of a ready, green pull request: `node review/start.mjs`, a job of the ready flow that may start a
// workflow and checks out no code of the source. It reads the states an earlier or the same pass posted. A head is asked for once: the `review-start` commit status is written on it before the workflow is
// dispatched, so a failure after that asks for none and the review is then started by hand. It reads no code of the
// change, only the source's settings, and what it writes is a number, a sha and fixed words. It prints one count.

import { pathToFileURL } from 'node:url';

import { call, ciApi } from '../flow/api.mjs';
import { queueApi } from '../flow/queue-api.mjs';
import { startReview } from './anthropic.mjs';
import { startsOf } from './run.mjs';

/** The switch: off, nothing is read and nothing is started. */
export const AUTO_START = false;

const CI = 'https://api.github.com/repos/termenbox/termenbox-ci';
export const CONTEXT = 'review-start';

/**
 * Asks for at most one review and returns how many it asked for. One at a time: the review workflow's concurrency group
 * keeps a single waiting run and drops the others.
 */
export async function startNext({ api, enabled = AUTO_START, now = Date.now() }) {
  if (enabled !== true) return 0;
  const prs = (await api.pulls()).filter((p) => p.draft === false).sort((a, b) => a.number - b.number);
  const { status_app: app } = await api.config();
  let runs;
  for (const pr of prs) {
    const statuses = await api.statuses(pr.head.sha);
    // newest first: the state the flow gave this head last
    const state = statuses.find((s) => s.context === 'flow' && app && s.creator?.login === app)?.description ?? '';
    if (state.split(' ')[0] !== 'needs:review' || statuses.some((s) => s.context === CONTEXT)) continue;
    runs ??= await api.runs();
    // a run started now would wait behind another, or be refused by the daily cap: a later pass asks
    if (runs.workflow_runs.some((r) => r.status !== 'completed') || startReview(startsOf(runs), now).state !== 'start') return 0;
    await api.post(pr.head.sha, { context: CONTEXT, state: 'success', description: 'review asked' });
    await api.dispatch({ pr: String(pr.number), head: pr.head.sha });
    return 1;
  }
  return 0;
}

export function startApi(sourceToken, ciToken) {
  const { pulls, statuses, post } = ciApi(sourceToken, ciToken);
  const workflow = `${CI}/actions/workflows/pr-review.yaml`;
  return {
    pulls,
    statuses,
    post,
    config: queueApi(sourceToken, ciToken).config,
    runs: () => call(ciToken, `${workflow}/runs?per_page=100`),
    // answered with no body, which `call` cannot read
    dispatch: async (inputs) => {
      const res = await fetch(`${workflow}/dispatches`, { method: 'POST', body: JSON.stringify({ ref: 'main', inputs }), headers: { authorization: `Bearer ${ciToken}`, accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`api: ${res.status}`);
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    console.log(`started=${await startNext({ api: startApi(process.env.SOURCE_TOKEN, process.env.GITHUB_TOKEN) })}`);
  } catch {
    console.log('start: failed');
    process.exitCode = 1;
  }
}
