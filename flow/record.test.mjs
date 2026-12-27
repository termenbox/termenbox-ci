import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';

import { counts, heartbeat } from './record.mjs';

const root = mkdtempSync(join(tmpdir(), 'flow-record-'));
after(() => rmSync(root, { recursive: true, force: true }));

// a stand-in for the source's ledger: the same commands, the "remote" is a file
const LEDGER = `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const [cmd, ...args] = process.argv.slice(2);
const remote = process.env.LEDGER_REPO_URL;
const spool = process.env.XDG_STATE_HOME + '/spool';
if (process.env.LEDGER_OFF === '1') process.exit(0);
if (cmd === 'record' && !process.env.STUB_DROP) appendFileSync(spool, JSON.stringify([process.env.LEDGER_BOX, ...args]) + '\\n');
if (cmd === 'flush') { if (process.env.STUB_FAIL || !existsSync(process.env.XDG_STATE_HOME + '/termenbox-ledger')) process.exit(1); if (existsSync(spool)) { appendFileSync(remote, readFileSync(spool)); (await import('node:fs')).unlinkSync(spool); } }
if (cmd === 'count') console.log(existsSync(remote) ? readFileSync(remote, 'utf8').split('\\n').filter(Boolean).length : 0);
`;

function source() {
  const dir = mkdtempSync(join(root, 'src-'));
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a]);
  git('init', '-q', '-b', 'develop');
  for (const [p, text] of Object.entries({ 'scripts/ledger.mjs': LEDGER, 'scripts/ledger-flush.mjs': '', '.github/process.json': '{}' })) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  git('add', '-A');
  git('commit', '-qm', 'c');
  return dir;
}
const beat = (dir, ledger, env = {}) => heartbeat({ remote: dir, work: mkdtempSync(join(root, 'w-')), now: new Date('2026-05-04T10:00:00Z'), ticks: 7, openPrs: 2, env: { LEDGER_OFF: '1', LEDGER_REPO_URL: ledger, ...env } });

test('one heartbeat a day, from box ci, although the job runs with the ledger off', () => {
  const dir = source();
  const ledger = join(mkdtempSync(join(root, 'l-')), 'events');
  assert.equal(beat(dir, ledger), 'written');
  assert.equal(beat(dir, ledger), 'present');
  assert.deepEqual(JSON.parse(readFileSync(ledger, 'utf8')), ['ci', 'sys.heartbeat', 'src=ci', 'day=2026-05-04', 'ticks=7', 'open_prs=2']);
});

test('a ledger that cannot be reached fails the job', () => {
  assert.throws(() => beat(source(), join(root, 'none'), { STUB_FAIL: '1' }));
});

test('a record the ledger dropped without a word fails the job', () => {
  const ledger = join(mkdtempSync(join(root, 'l-')), 'events');
  assert.throws(() => beat(source(), ledger, { STUB_DROP: '1' }), /not in the ledger/);
});

test('the job counts the ready pull requests and the passes itself', async () => {
  const api = { pulls: async () => [{ draft: false }, { draft: true }, { draft: false }], passes: async (since) => (since === '2026-05-03T10:00:00Z' ? 9 : 0) };
  assert.deepEqual(await counts(api, new Date('2026-05-04T10:00:00Z')), { openPrs: 2, ticks: 9 });
});
