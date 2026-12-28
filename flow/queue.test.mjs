import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { queueApi } from './queue-api.mjs';
import { decisions, ledgerReader, redMinutes, requestOf, spend, sync } from './queue.mjs';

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
    const c = { id: ++id, author: CFG.status_app, body, createdAt: NOW.toISOString(), minimized: false, editedAt: null, editor: null, edits: [], ...over };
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

// a batch of one card per entry, each `[n, due, marks]`; an edit is that body after `editor` set the marks
const batchOf = (cards) => `<!-- flow:cards day=2026-12-27 -->\n${cards.map(([n, due, marks]) => `<!-- card key=${SESSION}:q-${n}:0 raised=${hours(-30)} due=${due} -->\nq\n- [${marks[0]}] a (recommended)\n- [${marks[1]}] b\n<!-- /card -->`).join('\n\n')}`;
const edit = (at, editor, cards) => ({ at: hours(at), editor, body: batchOf(cards) });
const flowComment = (edits, cards, over = {}) => ({ author: CFG.status_app, body: batchOf(cards), createdAt: hours(-30), minimized: false, edits, ...over });
const picks = (...comments) => decisions(comments, CFG).map((d) => d.picked);
const DUE = hours(-6);
const off = [[1, DUE, '  ']];
const on = [[1, DUE, ' x']];
const made = edit(-30, CFG.status_app, off);

test('a tick counts only from an unminimised flow comment, set on time by someone known who is not the agent app', () => {
  assert.deepEqual(picks(flowComment([made, edit(-10, 'owner', on)], on)), [1]);
  assert.deepEqual(picks(flowComment([made, edit(-10, CFG.agent_app, on)], on)), [null]);
  assert.deepEqual(picks(flowComment([made, edit(-10, null, on)], on)), [null], 'an unknown editor');
  assert.deepEqual(picks(flowComment([made, edit(-10, 'owner', on)], on, { minimized: true })), [null]);
  assert.deepEqual(picks(flowComment([], on)), [null], 'no history');
  assert.deepEqual(picks(flowComment(null, on)), [null], 'a history that cannot be read whole');
  assert.deepEqual(picks(flowComment([made, edit(-5, 'owner', on)], on)), [null], 'late');
  const both = [[1, DUE, 'xx']];
  assert.deepEqual(picks(flowComment([made, edit(-10, 'owner', both)], both)), [null], 'two ticks');
  assert.deepEqual(picks(flowComment([made, edit(-10, 'owner', on)], on, { author: 'stranger' })), [], 'not a card of the flow');
});

test('a box belongs to who last changed it, and an edit elsewhere in the batch neither lends nor takes a tick', () => {
  const two = (a, b) => [[1, DUE, a], [2, hours(6), b]];
  const start = edit(-30, CFG.status_app, two('  ', '  '));
  assert.deepEqual(picks(flowComment([start, edit(-10, CFG.agent_app, two(' x', '  ')), edit(-9, 'owner', two(' x', ' x'))], two(' x', ' x'))), [null, 1]);
  assert.deepEqual(picks(flowComment([start, edit(-10, 'owner', two(' x', '  ')), edit(-1, 'owner', two(' x', ' x'))], two(' x', ' x'))), [1, 1]);
  assert.deepEqual(picks(flowComment([start, edit(-10, 'owner', two(' x', '  ')), edit(-1, CFG.agent_app, two(' x', ' x'))], two(' x', ' x'))), [1, null]);
  assert.deepEqual(picks(flowComment([start, edit(-10, 'owner', two(' x', '  ')), edit(-1, 'owner', two('x ', '  '))], two('x ', '  '))), [1, null], 'a change after the deadline');
});

test('a queued choice is refused when minimised or edited by another writer, and cannot rebuild a marker', () => {
  const ask = (over, text) => requestOf({ body: request(1, text), author: CFG.agent_app, minimized: false, editedAt: null, editor: null, ...over }, CFG);
  assert.ok(ask({}));
  assert.ok(ask({ editedAt: hours(-1), editor: 'owner' }));
  assert.equal(ask({ minimized: true }), null);
  assert.equal(ask({ editedAt: hours(-1), editor: 'stranger' }), null);
  assert.equal(ask({ editedAt: hours(-1), editor: null }), null);
  assert.doesNotMatch(ask({}, 'a <!<!---- /card ---->> b').question, /<!--|-->/);
});

test('a flow status of another creator is not read', async () => {
  const w = world({ prs: [{ number: 7, flow: 'stop:edge' }] });
  w.api.statuses = async () => [{ context: 'flow', creator: { login: 'stranger' }, description: 'stop:edge' }];
  await w.run();
  assert.equal(bodies(w, 'owner-queue', '<!-- flow:stop ').length, 0);
});

test('a digest lists what happened since the one before it', async () => {
  const w = world();
  const since = [];
  w.api.merged = async (s) => { since.push(s); return []; };
  await w.run();
  await w.run(new Date('2026-12-29T07:00:00.000Z'));
  await w.run(new Date('2026-12-31T06:00:00.000Z'));
  assert.deepEqual(since, [hours(-24), NOW.toISOString(), '2026-12-29T07:00:00.000Z']);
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
    const version = (editedAt, diff, over = {}) => ({ editedAt, diff, deletedAt: null, editor: { __typename: 'User', login: 'agent' }, ...over });
    const node = { databaseId: 5, body: 'b', createdAt: 'c', isMinimized: false, lastEditedAt: 'e', author: { __typename: 'Bot', login: 'reporter' }, editor: { __typename: 'User', login: 'agent' } };
    const history = (nodes, hasNextPage = false) => ({ ...node, userContentEdits: { pageInfo: { hasNextPage }, nodes } });
    const nodes = [history([version('e', 'b'), version('c', 'a\r\n')]), history([version('e', 'b')], true), history([version('e', '', { deletedAt: 'd' })]), history([version('e', null)])];
    return { ok: true, json: async () => (url.endsWith('/graphql') ? { data: { repository: { issue: { comments: { nodes, pageInfo: { hasNextPage: false } } } } } } : []) };
  };
  try {
    const api = queueApi('t', 't');
    const got = await api.comments({ number: 2 });
    assert.deepEqual(got[0], { id: 5, body: 'b', createdAt: 'c', minimized: false, editedAt: 'e', author: 'reporter[bot]', editor: 'agent', edits: [{ at: 'c', editor: 'agent', body: 'a\n' }, { at: 'e', editor: 'agent', body: 'b' }] });
    assert.deepEqual(got.slice(1).map((c) => c.edits), [null, null, null]);
    await api.edit(5, 'new');
    await api.retitle({ number: 2 }, 't2');
    assert.deepEqual(calls.slice(1).map((c) => c.slice(0, 2)), [['PATCH', '/repos/termenbox/termenbox-source/issues/comments/5'], ['PATCH', '/repos/termenbox/termenbox-source/issues/2']]);
    await api.issue('owner-queue', 't', 'b').catch(() => {});
    assert.ok(calls.some(([, url]) => url.includes('labels=owner-queue') && url.includes('sort=created&direction=asc')), 'the oldest open issue of a label');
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
