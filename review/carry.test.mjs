// A verdict carries over a merge of the base branch that leaves the change as it was: the review job, the posting job
// and the step that hands the store to the next run, over a real repository. The model is a fake that counts its calls.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';

import { openChange } from './change.mjs';
import { main as post, openStore } from './post.mjs';
import { main } from './run.mjs';

const root = mkdtempSync(join(tmpdir(), 'review-carry-'));
after(() => rmSync(root, { recursive: true, force: true }));

const PLAN = '<!-- plan\nbranch: feat/x\n-->\n### 1.1 A step [ ]\nDo: the thing.\n';
const lines = (...changed) => `${Array.from({ length: 20 }, (_, i) => changed.find(([n]) => n === i + 1)?.[1] ?? `line ${i + 1}`).join('\n')}\n`;

/** A source repository with a reviewed feature branch `feat/x` off `develop`, its review posted. */
async function reviewed({ findings = [], base = lines(), branch = lines([10, 'changed by the branch']) } = {}) {
  const dir = mkdtempSync(join(root, 'repo-'));
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const write = (files) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    git('add', '-A');
  };
  const commit = (files) => {
    write(files);
    git('commit', '-qm', 'c');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  git('checkout', '-qb', 'develop');
  commit({
    '.github/process.json': JSON.stringify({ owner_login: 'owner', agent_app: 'agent[bot]' }),
    'scripts/check-security-surface.mjs': 'export const x = 1;\n',
    'scripts/flow.mjs': `export const CONFIG = {};\nexport const baseContext = () => ({});\nexport const changesBetween = () => [];\nexport const diffContext = (b) => b;\nexport const classify = () => ({});\n`,
    'docs/plan.md': PLAN,
    'a.py': base,
    'other.js': 'one\n',
  });
  git('checkout', '-qb', 'feat/x');
  commit({ 'a.py': branch });

  const usage = { input_tokens: 1, output_tokens: 1 };
  const calls = [];
  const client = {
    messages: {
      stream(request) {
        calls.push(request);
        const finder = !!request.output_config.format.schema.properties.findings;
        const value = finder
          ? { findings }
          : { answers: JSON.parse(request.messages[0].content).findings.map((f) => ({ id: f.id, mark: 'confirmed', cite: { file: 'a.py', line: 10 } })), items: [{ item: 'docs/plan.md step 1.1', state: 'met', evidence: 'a.py:10' }] };
        return { finalMessage: async () => ({ stop_reason: 'end_turn', usage, content: [{ type: 'text', text: JSON.stringify(value) }] }) };
      },
    },
  };

  const issues = [];
  const api = (method, path, body) => {
    const [, number, sub] = /\/issues(?:\/(\d+))?(?:\/(\w+))?/.exec(path);
    if (method === 'GET') {
      const q = new URL(path, 'http://x').searchParams;
      return q.get('page') === '1' ? structuredClone(issues.filter((i) => i.labels.some((l) => l.name === q.get('labels')))) : [];
    }
    if (!number) {
      issues.push({ number: issues.length + 1, title: body.title, body: body.body, state: 'open', labels: body.labels.map((name) => ({ name })) });
      return structuredClone(issues.at(-1));
    }
    const issue = issues[number - 1];
    if (method === 'DELETE') issue.labels = issue.labels.filter((l) => !path.endsWith(`/${l.name}`));
    else if (sub === 'labels') issue.labels.push(...body.labels.map((name) => ({ name })));
    else if (!sub) issue.body = body.body;
    return {};
  };
  const last = () => JSON.parse(issues[0].body.slice(issues[0].body.indexOf('```json\n') + 8, issues[0].body.lastIndexOf('\n```'))).last;

  /** The three jobs of one run over the head of `feat/x`; `calls` is how many times the model was asked. */
  async function review() {
    const job = mkdtempSync(join(root, 'job-'));
    const env = { RUNNER_TEMP: job, REVIEW_OUT: join(job, 'out'), REVIEW_PR_FILE: join(job, 'pr.json'), REVIEW_RUNS_FILE: join(job, 'runs.json'), REVIEW_GIT_DIR: join(dir, '.git'), REVIEW_PR: '7', ANTHROPIC_API_KEY: 'sk-test-0123456789abcdef' };
    writeFileSync(env.REVIEW_PR_FILE, JSON.stringify({ number: 7, state: 'open', draft: false, user: { login: 'agent[bot]' }, base: { sha: git('rev-parse', 'develop'), ref: 'develop' }, head: { sha: git('rev-parse', 'feat/x'), ref: 'feat/x', repo: { full_name: 'termenbox/termenbox-source' } } }));
    writeFileSync(env.REVIEW_RUNS_FILE, JSON.stringify({ workflow_runs: [] }));
    const io = { say: () => {}, makeClient: async () => client };
    openStore(env, { api, say: io.say });
    const before = calls.length;
    assert.equal(await main('finder', env, io), 0);
    assert.equal(await main('referee', env, io), 0);
    const code = post(env, { api, say: io.say });
    const judged = () => { try { return JSON.parse(readFileSync(join(env.REVIEW_OUT, 'judged.json'), 'utf8')).verdict; } catch { return undefined; } };
    return { code, calls: calls.length - before, ...(code ? { verdict: judged() } : {}) };
  }

  /** A commit on `develop`, then `develop` merged into `feat/x`. */
  const moveBase = (files) => {
    git('checkout', '-q', 'develop');
    commit(files);
    git('checkout', '-q', 'feat/x');
  };
  const merge = () => git('merge', '-q', '--no-edit', '--no-ff', 'develop');
  const head = () => git('rev-parse', 'feat/x');

  const first = await review();
  assert.ok(first.calls > 0);
  const patchId = () => openChange({ gitDir: join(dir, '.git'), scratch: mkdtempSync(join(root, 'id-')), baseTip: git('rev-parse', 'develop'), head: head() }).patchId();
  return { git, commit, write, moveBase, merge, head, patchId, review, last, issues };
}

test('a base merge that leaves the patch as it was buys no review and keeps the verdict', async () => {
  const r = await reviewed();
  assert.equal(r.last().verdict, 'pass');
  // also in the same file, away from the change, and twice over
  for (const files of [{ 'other.js': 'two\n' }, { 'a.py': lines([1, 'changed on develop']) }]) {
    r.moveBase(files);
    r.merge();
    assert.deepEqual(await r.review(), { code: 0, calls: 0 });
    assert.deepEqual([r.last().head, r.last().verdict, r.last().why], [r.head(), 'pass', 'clean']);
  }
});

test('a blocking verdict carries with its finding', async () => {
  const r = await reviewed({ findings: [{ severity: 'important', security: false, file: 'a.py', line: 10, failure: 'fails' }] });
  r.moveBase({ 'other.js': 'two\n' });
  r.merge();
  assert.deepEqual(await r.review(), { code: 0, calls: 0 });
  assert.deepEqual([r.last().head, r.last().verdict], [r.head(), 'block']);
});

const reviewedAgain = async (change) => {
  const r = await reviewed();
  change(r);
  assert.ok((await r.review()).calls > 0);
};

test('a conflict resolved by hand is reviewed again, also when it keeps the branch side', () => reviewedAgain((r) => {
  r.moveBase({ 'a.py': lines([10, 'changed on develop']) });
  assert.throws(() => r.merge());
  r.commit({ 'a.py': lines([10, 'changed by the branch']) });
}));

test('a merge edited by hand is reviewed again', () => reviewedAgain((r) => {
  r.moveBase({ 'other.js': 'two\n' });
  r.git('merge', '-q', '--no-commit', '--no-ff', 'develop');
  r.commit({ 'other.js': 'two\nslipped in\n' });
}));

test('a merge of something that is not on the base branch is reviewed again', () => reviewedAgain((r) => {
  r.git('checkout', '-qb', 'side', 'develop');
  r.commit({ 'side.js': 'side\n' });
  r.git('checkout', '-q', 'feat/x');
  r.git('merge', '-q', '--no-edit', '--no-ff', 'side');
}));

test('a hand edit of a merge that leaves the patch as it was is reviewed again', async () => {
  // the change moves to the second of two equal blocks: only line numbers differ, which the patch digest leaves out
  const block = (x) => ['def f():', 'a', 'b', 'c', x, 'd', 'e', 'f', ''].join('\n');
  const r = await reviewed({ base: block('old') + block('old'), branch: block('new') + block('old') });
  const before = r.patchId();
  r.moveBase({ 'other.js': 'two\n' });
  r.git('merge', '-q', '--no-commit', '--no-ff', 'develop');
  r.commit({ 'a.py': block('old') + block('new') });
  assert.equal(r.patchId(), before);
  assert.ok((await r.review()).calls > 0);
});

test('a merge of another branch that leaves the patch as it was is reviewed again', async () => {
  const r = await reviewed();
  const before = r.patchId();
  r.git('checkout', '-qb', 'side', 'develop');
  r.commit({ 'side.js': 'side\n' });
  r.git('rm', '-q', 'side.js');
  r.git('commit', '-qm', 'c');
  r.git('checkout', '-q', 'feat/x');
  r.git('merge', '-q', '--no-edit', '--no-ff', 'side');
  assert.equal(r.patchId(), before);
  assert.ok((await r.review()).calls > 0);
});

test('text after a bare carriage return counts in the patch digest', async () => {
  const r = await reviewed();
  const ids = ['index one', 'index two', '@@ one', '@@ two'].map((tail) => {
    r.commit({ 'a.py': lines([10, `x\r${tail}`]) });
    return r.patchId();
  });
  assert.equal(new Set(ids).size, ids.length);
});

test('a base merge that changes what the review is given is reviewed again', async () => {
  const lesson = { id: 'one', paths: ['a.py'], question: 'Is it so?', sources: ['a'.repeat(40)], added: '2026-01-01' };
  for (const files of [
    { '.github/process.json': JSON.stringify({ owner_login: 'owner', agent_app: 'agent[bot]', auto_land: { size: { small: { lines: 100, files: 10 } } } }) },
    { '.github/review-lessons.json': JSON.stringify({ lessons: [lesson] }) },
    { '.github/review-context.json': JSON.stringify({ entries: [{ when: ['a.py'], read: ['other.js'] }] }) },
  ]) {
    const r = await reviewed();
    r.moveBase(files);
    r.merge();
    assert.ok((await r.review()).calls > 0, Object.keys(files)[0]);
  }
});

test('a damaged entry in the store gives no verdict, also on a carried one', async () => {
  const r = await reviewed({ findings: [{ severity: 'important', security: false, file: 'a.py', line: 10, failure: 'fails' }] });
  r.issues[0].body = r.issues[0].body.replace('"raisedAt"', '"gone"');
  const stored = r.issues[0].body;
  r.moveBase({ 'other.js': 'two\n' });
  r.merge();
  const second = await r.review();
  assert.deepEqual(second, { code: 1, calls: 0, verdict: 'no-verdict' });
  assert.equal(r.issues[0].body, stored);
});

test('a commit of its own is reviewed, even one that leaves the patch as it was', () => reviewedAgain((r) => {
  r.commit({ 'other.js': 'two\n' });
  r.commit({ 'other.js': 'one\n' });
}));

test('a change of white space only is a changed patch', () => reviewedAgain((r) => {
  r.commit({ 'a.py': lines([10, '    changed by the branch']) });
}));

test('a base merge that changes the lines around the patch is reviewed again', () => reviewedAgain((r) => {
  r.moveBase({ 'a.py': lines([8, 'changed on develop']) });
  r.merge();
}));

test('a base merge that changes the intent is reviewed again', () => reviewedAgain((r) => {
  r.moveBase({ 'docs/plan.md': PLAN.replace('the thing', 'another thing') });
  r.merge();
}));

test('without a stored verdict nothing carries', async () => {
  for (const damage of [
    (issue) => { issue.body = 'garbled'; },
    (issue) => { issue.body = issue.body.replace('"verdict": "pass"', '"verdict": "no-verdict"'); },
    (issue) => { issue.body = issue.body.replace('"patch"', '"gone"'); },
  ]) {
    const r = await reviewed();
    damage(r.issues[0]);
    r.moveBase({ 'other.js': 'two\n' });
    r.merge();
    assert.ok((await r.review()).calls > 0);
  }
});
