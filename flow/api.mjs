// The few calls the flow makes: the source with the reporter app's token, the runs of this repo with the job's own.
const API = 'https://api.github.com';
const SOURCE = `${API}/repos/termenbox/termenbox-source`;
const CI = `${API}/repos/termenbox/termenbox-ci`;

export async function call(token, url, body, method = body ? 'POST' : 'GET') {
  const res = await fetch(url, { method, body: body && JSON.stringify(body), headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw Object.assign(new Error(`api: ${res.status}`), { status: res.status });
  return res.json();
}

export async function all(token, url) {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const got = await call(token, `${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    out.push(...got);
    if (got.length < 100) return out;
  }
  throw new Error('api: a list too long to read whole');
}

export function ciApi(sourceToken, ciToken) {
  return {
    pulls: () => all(sourceToken, `${SOURCE}/pulls?state=open`),
    pull: (n) => call(sourceToken, `${SOURCE}/pulls/${n}`),
    statuses: (sha) => all(sourceToken, `${SOURCE}/commits/${sha}/statuses`),
    conclusion: async (id) => (await call(ciToken, `${CI}/actions/runs/${id}`)).conclusion,
    // runs of the ready flow since an ISO time
    passes: async (since) => (await call(ciToken, `${CI}/actions/workflows/pr-ready.yaml/runs?per_page=1&created=%3E%3D${since}`)).total_count,
    post: (sha, body) => call(sourceToken, `${SOURCE}/statuses/${sha}`, body),
  };
}
