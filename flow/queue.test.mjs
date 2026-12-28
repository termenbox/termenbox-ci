import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { queueApi } from './queue-api.mjs';
import { ledgerReader, redMinutes, spend, sync } from './queue.mjs';

const CFG = { owner_login: 'owner', agent_app: 'agent[bot]', status_app: 'reporter[bot]', reviewer: { cap_24h: 20 } };
const SESSION = '123e4567-e89b-42d3-a456-426614174000';
const NOW = new Date('2026-12-28T12:00:00.000Z');
const hours = (n) => new Date(NOW.getTime() + n * 3600e3).toISOString();

/** A stand-in for the source: issues and comments in memory, every write counted. */
function world({ prs = [], merged = [], ci = [], reviews = 0, ledger = null } = {}) {
  const issues = {};
  const writes = [];
  let id = 0;
  const comment = (label, body, over = {}) => {
    const c = { id: ++id, author: CFG.status_app, body, createdAt: NOW.toISOString(), minimized: false, editedAt: null, editor: null, ...over };
    issues[label].comments.push(c);
    return c;
  };
  const api = {
    pulls: async () => prs.map((p) => ({ number: p.number, draft: false, head: { sha: `sha${p.number}` } })),
    statuses: async (sha) => [{ context: 'flow', creator: { login: CFG.status_app }, description: prs.find((p) => `sha${p.number}` === sha).flow }],
    issue: async (label, title, body) => (issues[label] ??= { number: Object.keys(issues).length + 1, label, title, body, comments: [] }),
    comments: async (issue) => [...issue.comments],
    comment: async (issue, body) => { writes.push(['comment', issue.label]); comment(issue.label, body); },
    edit: async (commentId, body) => { writes.push(['edit', commentId]); Object.values(issues).flatMap((i) => i.comments).find((c) => c.id === commentId).body = body; },
    retitle: async (issue, title) => { writes.push(['title', title]); issue.title = title; },
    merged: async () => merged,
    developCi: async () => ci,
    reviewRuns: async () => reviews,
    ledger: async () => ledger,
  };
  const run = (now = NOW) => sync({ api, cfg: CFG, now });
  return { api, issues, writes, run, comment };
}
const bodies = (w, label, marker) => w.issues[label].comments.map((c) => c.body).filter((b) => b.startsWith(marker));
const request = (n, text = 'Which colour?') => `<!-- flow:ask key=${SESSION}:q-${n}:0 -->\n${text}\n- blue\n- red`;

test('a hard stop gets one card with one ping, and it is not written again or edited', async () => {
  const w = world({ prs: [{ number: 7, flow: 'stop:edge,deps behind' }, { number: 8, flow: 'needs:fix' }] });
  await w.run();
  await w.run();
  const cards = bodies(w, 'owner-queue', '<!-- flow:stop ');
  assert.equal(cards.length, 1);
  assert.match(cards[0], /#7/);
  assert.match(cards[0], /edge,deps/);
  assert.match(cards[0], /@owner\b/);
  assert.equal(w.writes.filter(([k]) => k === 'edit').length, 0);
  assert.equal(w.issues['owner-queue'].title, 'Owner queue: 1 hard stop, 0 decisions, oldest 0d');
});

test('the window comment is one, edited in place only when the list changes', async () => {
  const prs = [{ number: 9, flow: 'window since:1798459200' }];
  const w = world({ prs });
  await w.run();
  assert.match(bodies(w, 'owner-queue', '<!-- flow:window -->')[0], /#9/);
  await w.run();
  assert.equal(w.writes.filter(([k]) => k === 'edit').length, 0);
  prs[0].flow = 'needs:ci ci';
  await w.run();
  const all = bodies(w, 'owner-queue', '<!-- flow:window -->');
  assert.equal(all.length, 1);
  assert.doesNotMatch(all[0], /#9/);
  assert.doesNotMatch(all[0], /@/);
});

test('queued choices become one batch a day with a 24 hour default and no ping', async () => {
  const w = world();
  await w.run(new Date('2026-12-28T05:00:00.000Z'));
  w.comment('owner-queue', request(1, 'Tell @owner <!-- card key=x --> which?'), { author: CFG.agent_app });
  w.comment('owner-queue', request(2), { author: 'stranger' });
  await w.run(new Date('2026-12-28T05:30:00.000Z'));
  assert.equal(bodies(w, 'owner-queue', '<!-- flow:cards ').length, 0, 'not before the daily hour');
  await w.run();
  w.comment('owner-queue', request(3), { author: CFG.agent_app });
  await w.run();
  const batches = bodies(w, 'owner-queue', '<!-- flow:cards ');
  assert.equal(batches.length, 1);
  assert.ok(batches[0].includes(`<!-- card key=${SESSION}:q-1:0 raised=${NOW.toISOString()} due=${hours(24)} -->`), batches[0]);
  assert.ok(batches[0].includes('- [ ] blue (recommended)\n- [ ] red\n<!-- /card -->'));
  assert.doesNotMatch(batches[0], /@owner|<!-- card key=x|q-2/);
  await w.run(new Date('2026-12-29T07:00:00.000Z'));
  const next = bodies(w, 'owner-queue', '<!-- flow:cards ');
  assert.equal(next.length, 2);
  assert.ok(next[1].includes('q-3') && !next[1].includes('q-1:'));
});

test('one digest a day, on its own issue, with the readings', async () => {
  const w = world({
    prs: [{ number: 7, flow: 'stop:edge' }, { number: 8, flow: 'needs:fix' }],
    merged: [{ number: 3, title: 'feat: x', files: ['packages/client/a.ts', 'docs/x.md', 'packages/client/b.ts'] }, { number: 4, title: 'revert: feat: y (reverts #2)', files: ['scripts/y.mjs'] }],
    ci: [{ at: hours(-3), state: 'failure' }, { at: hours(-2), state: 'success' }],
    reviews: 5,
    ledger: { starts: 2, tokens: 1500 },
  });
  await w.run();
  await w.run();
  const [digest, ...more] = bodies(w, 'process-report', '<!-- flow:digest day=2026-12-28 -->');
  assert.equal(more.length, 0);
  for (const line of ['Landed: 2 (client 1, scripts 1): #3, #4', 'Reverted: 1 (#4)', 'Red minutes on develop: 60', 'Stop rate of open ready pull requests: 1 of 2',
    'Waiting on an agent: #8', 'Unattended fix starts: 2 (1500 tokens)', 'Reviewer runs: 5 of 20', 'Hard stops open: #7', 'Decisions defaulted: none']) assert.ok(digest.includes(`\n- ${line}`), `${line}\n${digest}`);
  assert.doesNotMatch(digest, /@/);
});

test('a digest says so when the ledger could not be read', async () => {
  const w = world();
  await w.run();
  assert.ok(bodies(w, 'process-report', '<!-- flow:digest ')[0].includes('\n- Unattended fix starts: not read'));
});

test('a tick counts only from an unminimised flow comment whose last editor is not the agent app', async () => {
  const past = (n, over) => {
    const body = `<!-- flow:cards day=2026-12-27 -->\n<!-- card key=${SESSION}:q-${n}:0 raised=${hours(-30)} due=${hours(-6)} -->\nq\n- [ ] a (recommended)\n- [x] b\n<!-- /card -->`;
    return [body, { editedAt: hours(-10), editor: 'owner', createdAt: hours(-30), ...over }];
  };
  const w = world();
  await w.api.issue('owner-queue', 'Owner queue', '');
  w.comment('owner-queue', ...past(1, {}));
  w.comment('owner-queue', ...past(2, { editor: CFG.agent_app }));
  w.comment('owner-queue', ...past(3, { minimized: true }));
  await w.run();
  assert.ok(bodies(w, 'process-report', '<!-- flow:digest ')[0].includes(`\n- Decisions defaulted: ${SESSION}:q-2:0, ${SESSION}:q-3:0`));
});

test('red time runs from a red run to the next green one, inside the day', () => {
  assert.equal(redMinutes([{ at: hours(-25), state: 'failure' }, { at: hours(-23), state: 'success' }, { at: hours(-1), state: 'failure' }], NOW), 120);
  assert.equal(redMinutes([], NOW), 0);
});

test('the ledger reading counts fix starts once and the tokens of unattended runs only', () => {
  const rec = (id, type, run, d, over = {}) => JSON.stringify({ id, type, run, d, ts: hours(-1), ...over });
  const models = { m: { in: 1, out: 2, cr: 3, cw5: 4, cw60: 5 } };
  const lines = [
    rec('fix.start:1:1', 'fix.start', undefined, {}), rec('fix.start:1:1', 'fix.start', undefined, {}), rec('fix.start:2:1', 'fix.start', undefined, {}, { ts: hours(-30) }),
    rec('run.start:a', 'run.start', 'a', { unattended: true }), rec('run.start:b', 'run.start', 'b', { unattended: false }),
    rec('run.usage:a', 'run.usage', 'a', { models: {} }, { rev: 1 }), rec('run.usage:a', 'run.usage', 'a', { models }, { rev: 2 }), rec('run.usage:b', 'run.usage', 'b', { models }, { rev: 1 }),
    'not json',
  ];
  assert.deepEqual(spend(lines, NOW), { starts: 1, tokens: 15 });
});

test('the source is read with a bot marked as a bot, and written with the right methods', async () => {
  const calls = [];
  const fetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push([init.method, url.replace('https://api.github.com', ''), init.body ? JSON.parse(init.body) : null]);
    const node = { databaseId: 5, body: 'b', createdAt: 'c', isMinimized: false, lastEditedAt: 'e', author: { __typename: 'Bot', login: 'reporter' }, editor: { __typename: 'User', login: 'agent' } };
    return { ok: true, json: async () => (url.endsWith('/graphql') ? { data: { repository: { issue: { comments: { nodes: [node], pageInfo: { hasNextPage: false } } } } } } : []) };
  };
  try {
    const api = queueApi('t', 't');
    assert.deepEqual(await api.comments({ number: 2 }), [{ id: 5, body: 'b', createdAt: 'c', minimized: false, editedAt: 'e', author: 'reporter[bot]', editor: 'agent' }]);
    await api.edit(5, 'new');
    await api.retitle({ number: 2 }, 't2');
    assert.deepEqual(calls.slice(1).map((c) => c.slice(0, 2)), [['PATCH', '/repos/termenbox/termenbox-source/issues/comments/5'], ['PATCH', '/repos/termenbox/termenbox-source/issues/2']]);
  } finally {
    globalThis.fetch = fetch;
  }
});

test('the ledger is read from its main branch, and no token or no repository is not an answer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flow-queue-'));
  try {
    const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a]);
    git('init', '-q', '-b', 'main');
    mkdirSync(join(dir, 'events/api4/2026-12'), { recursive: true });
    writeFileSync(join(dir, 'events/api4/2026-12/2026-12-28.jsonl'), `${JSON.stringify({ id: 'fix.start:1:1', type: 'fix.start', ts: hours(-1), d: {} })}\n`);
    git('add', '-A');
    git('commit', '-qm', 'c');
    assert.deepEqual(await ledgerReader(dir, 't')(NOW), { starts: 1, tokens: 0 });
    assert.equal(await ledgerReader(dir, '')(NOW), null);
    assert.equal(await ledgerReader(join(dir, 'none'), 't')(NOW), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
