// The calls of the owner queue: the source with the reporter app's token, the runs of this repo with the job's own.
import { all, call, ciApi } from './api.mjs';

const API = 'https://api.github.com';
const SOURCE = `${API}/repos/termenbox/termenbox-source`;
const CI = `${API}/repos/termenbox/termenbox-ci`;
const COMMENTS = `query($number: Int!, $after: String) { repository(owner: "termenbox", name: "termenbox-source") { issue(number: $number) {
  comments(first: 100, after: $after) { pageInfo { hasNextPage endCursor }
    nodes { databaseId body createdAt isMinimized lastEditedAt author { __typename login } editor { __typename login }
      userContentEdits(first: 100) { pageInfo { hasNextPage } nodes { editedAt deletedAt diff editor { __typename login } } } } } } } }`;

// GraphQL names an app without the `[bot]` that the config and REST have; only a bot gets it, so no user can pass as one
const login = (a) => (a ? `${a.login}${a.__typename === 'Bot' ? '[bot]' : ''}` : null);

// `diff` is the whole body of a revision, newest first. Null when a revision is missing: it could not be said who did what
function editsOf(history) {
  if (!history || history.pageInfo.hasNextPage || history.nodes.some((e) => e.deletedAt || e.diff === null)) return null;
  return history.nodes.map((e) => ({ at: e.editedAt, editor: login(e.editor), body: e.diff.replace(/\r\n/g, '\n') })).reverse();
}

export function queueApi(token, ciToken) {
  const get = (path) => call(token, `${SOURCE}${path}`);
  const { pulls, statuses } = ciApi(token, ciToken);
  return {
    pulls,
    statuses,
    config: async () => JSON.parse(Buffer.from((await get('/contents/.github/process.json?ref=develop')).content, 'base64').toString('utf8')),
    /** The oldest open issue of a label, made with its body the first time. */
    issue: async (label, title, body) => (await get(`/issues?labels=${label}&state=open&sort=created&direction=asc&per_page=1`))[0] ?? call(token, `${SOURCE}/issues`, { title, body, labels: [label] }),
    async comments({ number }) {
      const out = [];
      let after = null;
      for (let page = 0; page < 50; page++) {
        const answer = await call(token, `${API}/graphql`, { query: COMMENTS, variables: { number, after } });
        if (answer.errors) throw new Error('api: graphql');
        const { nodes, pageInfo } = answer.data.repository.issue.comments;
        out.push(...nodes.map((n) => ({ id: n.databaseId, body: n.body.replace(/\r\n/g, '\n'), createdAt: n.createdAt, minimized: n.isMinimized, editedAt: n.lastEditedAt, author: login(n.author), editor: login(n.editor), edits: editsOf(n.userContentEdits) })));
        if (!pageInfo.hasNextPage) return out;
        after = pageInfo.endCursor;
      }
      throw new Error('api: a list too long to read whole');
    },
    comment: ({ number }, body) => call(token, `${SOURCE}/issues/${number}/comments`, { body }),
    edit: (id, body) => call(token, `${SOURCE}/issues/comments/${id}`, { body }, 'PATCH'),
    retitle: ({ number }, title) => call(token, `${SOURCE}/issues/${number}`, { title }, 'PATCH'),
    /** Pull requests merged into `develop` since, with their first 100 file names. */
    async merged(since) {
      const out = [];
      for (let page = 1; page <= 20; page++) {
        const got = await get(`/pulls?state=closed&base=develop&sort=updated&direction=desc&per_page=100&page=${page}`);
        for (const p of got.filter((x) => x.merged_at >= since)) out.push({ number: p.number, title: p.title, files: (await get(`/pulls/${p.number}/files?per_page=100`)).map((f) => f.filename) });
        if (got.length < 100 || got.at(-1).updated_at < since) break;
      }
      return out.sort((a, b) => a.number - b.number);
    },
    /** The finished `ci` status of each commit of `develop` of the day, and of the one before it. */
    async developCi(since) {
      const dayBefore = new Date(Date.parse(since) - 86400e3).toISOString();
      const commits = await all(token, `${SOURCE}/commits?sha=develop&since=${dayBefore}`);
      const out = [];
      for (const c of commits) {
        const done = (await statuses(c.sha)).find((s) => s.context === 'ci' && s.state !== 'pending');
        if (done) out.push({ at: done.created_at, state: done.state });
      }
      return out;
    },
    reviewRuns: async (since) => (await call(ciToken, `${CI}/actions/workflows/pr-review.yaml/runs?per_page=1&created=%3E%3D${since}`)).total_count,
  };
}
