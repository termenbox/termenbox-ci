// What the owner sees of the ready flow, written on two private issues of the source (design 5.3): "Owner queue" holds
// one card per hard stop, one batch of decision cards a day and the list of pull requests in their window, edited in
// place; "Process report" gets one digest a day. Only a hard-stop card mentions the owner. A choice is queued by a
// comment of the agent app that starts `<!-- flow:ask key=<session>:<tool>:<n> -->`: the question, then one `- ` line
// per option, the recommended one first. The log gets counts only.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { bareClone, git } from './git.mjs';
import { queueApi } from './queue-api.mjs';

const HOUR = 3600e3;
const DAILY_HOUR = 6;
const BATCH = 20;
const KEY = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:[A-Za-z0-9_-]{1,40}:\\d{1,3}';
const ASK = new RegExp(`^<!-- flow:ask key=(${KEY}) -->`);
const CARD = new RegExp(`<!-- card key=(${KEY}) raised=(\\S+) due=(\\S+) -->\\n([\\s\\S]*?)\\n<!-- /card -->`, 'g');

// removed until none is left: one pass can join the pieces around a marker into a new one
const unmarked = (s) => { const t = s.replace(/<!--|-->/g, ''); return t === s ? s : unmarked(t); };
// text from a request can neither ping anyone nor look like a marker or a box of the flow's own
const clean = (s, max) => unmarked(s).replace(/@/g, '@\u200b').replace(/^\s*\[[ xX]\]\s*/, '').replace(/\s+/g, ' ').trim().slice(0, max);

/** A queued choice, or null. */
export function requestOf(comment, cfg) {
  const key = ASK.exec(comment.body)?.[1];
  const known = (login) => [cfg.agent_app, cfg.owner_login].includes(login);
  if (!key || comment.minimized || !known(comment.author) || (comment.editedAt !== null && !known(comment.editor))) return null;
  const lines = comment.body.split('\n').slice(1);
  const options = lines.filter((l) => l.startsWith('- ')).map((l) => clean(l.slice(2), 200)).filter(Boolean);
  const question = clean(lines.filter((l) => !l.startsWith('- ')).join(' '), 600);
  return question && options.length > 1 && options.length <= 8 ? { key, question, options } : null;
}

const cardsOf = (body) => [...body.matchAll(CARD)].map(([, key, raised, due, inner]) => ({ key, raised, due, marks: inner.split('\n').filter((l) => /^- \[[ xX]\] /.test(l)).map((l) => (l[3] === ' ' ? ' ' : 'x')).join('') }));

/** The box a card had ticked at its deadline, if whoever last changed its boxes is known and is not the agent app. */
function pickOf({ key, due, marks }, versions, cfg) {
  let state = ' '.repeat(marks.length);
  let by = null;
  for (const v of versions) {
    if (Date.parse(v.at) > Date.parse(due)) break;
    const next = cardsOf(v.body).find((c) => c.key === key)?.marks;
    if (next !== undefined && next !== state) [state, by] = [next, v.editor];
  }
  const ticked = [...state].flatMap((m, i) => (m === 'x' ? [i] : []));
  return ticked.length === 1 && by !== null && by !== cfg.agent_app ? ticked[0] : null;
}

/**
 * The decision cards of the flow's comments, `{ key, raised, due, picked }`. The comment's edit history says who set each
 * card's boxes and when: a change after the deadline, or in another card, does not touch a pick. A minimised comment, or a
 * history that cannot be read whole (`edits` null), picks nothing; two ticks on one card count as none.
 */
export function decisions(comments, cfg) {
  return comments.filter((c) => c.author === cfg.status_app && c.body.startsWith('<!-- flow:cards ')).flatMap((c) =>
    cardsOf(c.body).map((card) => ({ key: card.key, raised: card.raised, due: card.due, picked: c.minimized ? null : pickOf(card, c.edits ?? [], cfg) })));
}

/** Minutes in the last 24 hours during which the newest finished `ci` status of `develop` was not a success. */
export function redMinutes(events, now) {
  const from = now.getTime() - 24 * HOUR;
  let red = null;
  let total = 0;
  for (const e of [...events].sort((a, b) => a.at.localeCompare(b.at))) {
    const at = Math.max(Date.parse(e.at), from);
    if (e.state !== 'success') red ??= at;
    else if (red !== null) { total += at - red; red = null; }
  }
  if (red !== null) total += now.getTime() - red;
  return Math.round(total / 60_000);
}

/** Unattended fix starts of the last 24 hours and the tokens of the unattended runs seen in them, from ledger lines. */
export function spend(lines, now) {
  const since = new Date(now.getTime() - 24 * HOUR).toISOString();
  const byId = new Map();
  for (const line of lines) {
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!['fix.start', 'run.start', 'run.usage'].includes(r?.type)) continue;
    if (!byId.has(r.id) || (r.rev ?? 0) > (byId.get(r.id).rev ?? 0)) byId.set(r.id, r);
  }
  const all = [...byId.values()];
  const unattended = new Set(all.filter((r) => r.type === 'run.start' && r.d?.unattended).map((r) => r.run));
  const tokens = all.filter((r) => r.type === 'run.usage' && r.ts >= since && unattended.has(r.run))
    .flatMap((r) => Object.values(r.d.models ?? {})).flatMap((t) => Object.values(t)).reduce((n, v) => n + v, 0);
  return { starts: all.filter((r) => r.type === 'fix.start' && r.ts >= since).length, tokens };
}

const AREAS = [['docs', /^(docs|openspec)\/|\.md$/], ['client', /^packages\/client\//], ['core', /^packages\/core\//], ['native', /^packages\/native\//], ['server', /^packages\//], ['ci', /^\.github\//], ['scripts', /^scripts\//]];
/** The area most files of a pull request are in. */
function areaOf(files) {
  const n = new Map();
  for (const f of files) {
    const area = AREAS.find(([, re]) => re.test(f))?.[0] ?? 'other';
    n.set(area, (n.get(area) ?? 0) + 1);
  }
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'other';
}

const list = (items) => items.join(', ') || 'none';
const refs = (prs) => list(prs.map((p) => `#${p.number}`));
const stateOf = (p) => p.flow.split(' ')[0];

// what happened is listed from where the digest before ended, so a late or early run drops and repeats nothing
async function digest({ api, cfg, now, ready, queue, previous }) {
  const dayAgo = new Date(now.getTime() - 24 * HOUR).toISOString();
  const since = /^<!-- to=(\S+) -->$/m.exec(previous?.body ?? '')?.[1] ?? dayAgo;
  const merged = await api.merged(since);
  const areas = new Map();
  for (const p of merged) areas.set(areaOf(p.files), (areas.get(areaOf(p.files)) ?? 0) + 1);
  const reverted = merged.filter((p) => p.title.startsWith('revert'));
  const stopped = ready.filter((p) => p.flow.startsWith('stop:'));
  const ledger = await api.ledger(now);
  const defaulted = decisions(queue, cfg).filter((d) => d.picked === null && d.due > since && d.due <= now.toISOString());
  return [
    `<!-- flow:digest day=${now.toISOString().slice(0, 10)} -->`,
    `<!-- to=${now.toISOString()} -->`,
    '### The last 24 hours',
    `- Landed: ${merged.length}${merged.length ? ` (${list([...areas].sort().map(([a, n]) => `${a} ${n}`))}): ${refs(merged)}` : ''}`,
    `- Reverted: ${reverted.length}${reverted.length ? ` (${refs(reverted)})` : ''}`,
    `- Red minutes on develop: ${redMinutes(await api.developCi(dayAgo), now)}`,
    `- Stop rate of open ready pull requests: ${stopped.length} of ${ready.length}`,
    // needs:review waits for the flow, not for an agent
    `- Waiting on an agent: ${refs(ready.filter((p) => p.flow.startsWith('needs:') && stateOf(p) !== 'needs:review'))}`,
    `- Unattended fix starts: ${ledger ? `${ledger.starts} (${ledger.tokens} tokens)` : 'not read'}`,
    `- Reviewer runs: ${await api.reviewRuns(dayAgo)} of ${cfg.reviewer.cap_24h}`,
    `- Hard stops open: ${refs(stopped)}`,
    `- Decisions defaulted: ${list(defaulted.map((d) => d.key))}`,
  ].join('\n');
}

function batch(requests, now) {
  const due = new Date(now.getTime() + 24 * HOUR).toISOString();
  return [
    `<!-- flow:cards day=${now.toISOString().slice(0, 10)} -->`,
    '### Decision cards',
    'The work goes on with the recommendation. At the deadline it is confirmed; to choose otherwise, tick one box before then.',
    ...requests.map((r) => [
      '',
      `<!-- card key=${r.key} raised=${r.raised} due=${due} -->`,
      `**${r.question}** (by ${due.slice(0, 16).replace('T', ' ')} UTC)`,
      ...r.options.map((o, i) => `- [ ] ${o}${i ? '' : ' (recommended)'}`),
      '<!-- /card -->',
    ].join('\n')),
  ].join('\n');
}

/** One pass. `{ cards, window, batch, digest }`, what this run wrote. */
export async function sync({ api, cfg, now }) {
  const wrote = { cards: 0, window: 0, batch: 0, digest: 0 };
  const ready = [];
  for (const pr of (await api.pulls()).filter((p) => p.draft === false).sort((a, b) => a.number - b.number)) {
    const flow = (await api.statuses(pr.head.sha)).find((s) => s.context === 'flow' && s.creator?.login === cfg.status_app);
    ready.push({ number: pr.number, flow: flow?.description ?? '' });
  }
  const issue = await api.issue('owner-queue', 'Owner queue', 'Written by the ready flow. A hard stop waits for your word in chat: `merge <number>`. A decision card goes on with its recommendation unless you tick another box before its deadline. To keep a pull request from landing, label it `hold`.');
  let queue = await api.comments(issue);
  const own = () => queue.filter((c) => c.author === cfg.status_app);

  const stops = [];
  for (const pr of ready.filter((p) => p.flow.startsWith('stop:'))) {
    const reason = stateOf(pr).slice('stop:'.length);
    const marker = `<!-- flow:stop pr=${pr.number} reason=${reason} -->`;
    const card = own().find((c) => c.body.startsWith(marker));
    stops.push(card?.createdAt ?? now.toISOString());
    if (card) continue;
    await api.comment(issue, `${marker}\n@${cfg.owner_login} hard stop on #${pr.number}: ${reason}. It lands only on your word, \`merge ${pr.number}\`; there is no deadline.`);
    wrote.cards++;
  }

  const waiting = ready.filter((p) => stateOf(p) === 'window');
  const window = ['<!-- flow:window -->', '### In the window', ...(waiting.length ? waiting.map((p) => `- #${p.number} ${p.flow.replace(/^window since:(\d+).*$/, (_, s) => `since ${new Date(s * 1000).toISOString().slice(11, 16)} UTC`)}`) : ['None.'])].join('\n');
  const shown = own().find((c) => c.body.startsWith('<!-- flow:window -->'));
  if (shown ? shown.body !== window : waiting.length) {
    await (shown ? api.edit(shown.id, window) : api.comment(issue, window));
    wrote.window = 1;
  }

  const day = now.toISOString().slice(0, 10);
  const daily = now.getUTCHours() >= DAILY_HOUR;
  if (daily && !own().some((c) => c.body.startsWith(`<!-- flow:cards day=${day} -->`))) {
    const carded = new Set(decisions(queue, cfg).map((d) => d.key));
    const requests = queue.flatMap((c) => {
      const r = requestOf(c, cfg);
      if (!r || carded.has(r.key)) return [];
      carded.add(r.key);
      return [{ ...r, raised: new Date(c.createdAt).toISOString() }];
    }).slice(0, BATCH);
    if (requests.length) {
      await api.comment(issue, batch(requests, now));
      wrote.batch = 1;
    }
  }
  queue = await api.comments(issue);

  const open = decisions(queue, cfg).filter((d) => d.picked === null && d.due > now.toISOString());
  const since = [...stops, ...open.map((d) => d.raised)].sort()[0];
  const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const title = since ? `Owner queue: ${count(stops.length, 'hard stop')}, ${count(open.length, 'decision')}, oldest ${Math.floor((now - Date.parse(since)) / (24 * HOUR))}d` : 'Owner queue: empty';
  if (title !== issue.title) await api.retitle(issue, title);

  if (daily) {
    const report = await api.issue('process-report', 'Process report', 'Written by the ready flow: one digest a day.');
    const digests = (await api.comments(report)).filter((c) => c.author === cfg.status_app && c.body.startsWith('<!-- flow:digest '));
    if (!digests.some((c) => c.body.startsWith(`<!-- flow:digest day=${day} -->`))) {
      await api.comment(report, await digest({ api, cfg, now, ready, queue, previous: digests.at(-1) }));
      wrote.digest = 1;
    }
  }
  return wrote;
}

/** The ledger's records of this month and the last, or null when the ledger cannot be read. */
export function ledgerReader(remote, token) {
  return async (now) => {
    if (!token) return null;
    const dir = mkdtempSync(join(tmpdir(), 'queue-ledger-'));
    try {
      bareClone(dir, remote, ['refs/heads/main'], token, ['--depth=1']);
      const months = [now, new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))].map((d) => d.toISOString().slice(0, 7));
      const files = git(dir, ['ls-tree', '-r', '--name-only', 'refs/heads/main', '--', 'events']).toString().split('\n').filter((f) => months.some((m) => f.includes(`/${m}/`)));
      return spend(files.flatMap((f) => git(dir, ['cat-file', 'blob', `refs/heads/main:${f}`]).toString().split('\n')), now);
    } catch {
      return null; // the digest says so
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { SOURCE_TOKEN, LEDGER_TOKEN, GITHUB_TOKEN } = process.env;
  const api = queueApi(SOURCE_TOKEN, GITHUB_TOKEN);
  api.ledger = ledgerReader('https://github.com/termenbox/termenbox-ledger.git', LEDGER_TOKEN);
  const wrote = await sync({ api, cfg: await api.config(), now: new Date() });
  console.log(Object.entries(wrote).map(([k, v]) => `${k}=${v}`).join(' '));
}
