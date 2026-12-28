#!/usr/bin/env node
// The reading of docs/meters/acp-adapter-overhead.md (termenbox-source; plan own-rust-acp-adapter, step 3.4) against a
// built termenbox-server: the built-in adapter and the Node `claude-agent-acp`, each through its own process of that
// one server binary, set up alike.
//
//   node scripts/acp-adapter-overhead.mjs --server <termenbox-server> --adapter <claude-agent-acp> \
//     --claude <claude binary> [--starts 10, at most 14] [--work <scratch dir>]
//
// No login, no spend, no prompt: a server gets an empty HOME, a cleared environment, a dummy key and an API endpoint
// that is closed. Stdout carries numbers and fixed text only (the workflow log is public); everything else is on stderr.
//
// The script is the client: a WebSocket on loopback, signed in with its own throwaway keys. "Ready" is from sending
// `new_workspace` to the server's listing of it, which the server sends after the adapter answered `session/new`.
// Starts of the arms alternate, after one discarded warm-up start of each. Memory is Private_Dirty, read 8 s after ready:
//   node: every process of that session's adapter, never `claude` or what `claude` starts;
//   own:  growth of the server's own process over that start, summed over the starts and divided by them, plus what the
//         server's other processes beside `claude` took, divided by the sessions held. This server runs no Node session
//         and its sessions stay open, so no start can reuse heap that an earlier session freed.
// Exit 1 if an arm did not give all its starts.

import { execFileSync, spawn } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : args[i + 1]; };
const need = (n) => {
  if (!opt(n)) { console.error(`--${n} <path> is required`); process.exit(2); }
  return resolve(opt(n));
};
const serverBin = realpathSync(need('server'));
const adapterPath = need('adapter');
const adapter = realpathSync(adapterPath);
const claude = realpathSync(need('claude'));
const STARTS = Number(opt('starts', 10));
// The server takes at most 16 sessions: the measured starts and the warm-up.
if (!Number.isInteger(STARTS) || STARTS < 1 || STARTS > 14) { console.error('--starts is 1 to 14'); process.exit(2); }
const SETTLE_MS = 8000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const root = mkdtempSync(join(realpathSync(resolve(opt('work', tmpdir()))), 'acp-overhead-'));
const [work, bin] = ['work', 'bin'].map((d) => { mkdirSync(join(root, d)); return join(root, d); });
symlinkSync(claude, join(bin, 'claude'));
const groups = new Set();
const servers = new Set();
const killGroup = (pid) => { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } };
process.on('exit', () => {
  servers.forEach((s) => s.kill('SIGKILL')); // the agents die with it (PR_SET_PDEATHSIG)
  groups.forEach(killGroup);
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(1));

// --- /proc ---
function processes() {
  return readdirSync('/proc').filter((d) => /^\d+$/.test(d)).flatMap((d) => {
    try {
      const stat = readFileSync(`/proc/${d}/stat`, 'utf8');
      const [state, ppid, pgrp] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return state === 'Z' ? [] : [{ pid: Number(d), ppid: Number(ppid), pgrp: Number(pgrp) }];
    } catch { return []; }
  });
}
const isClaude = (pid) => { try { return readlinkSync(`/proc/${pid}/exe`) === claude; } catch { return false; } };
function privateKb(pid) {
  const found = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8').match(/^Private_Dirty:\s+(\d+)/m);
  if (!found) throw new Error('no Private_Dirty');
  return Number(found[1]);
}
const children = (server) => processes().filter((p) => p.ppid === server.pid).map((p) => p.pid);
// Every process under `pid` (itself included) or in its group, without the `claude` subtrees.
function tree(pid, group) {
  const all = processes();
  const under = (p, test) => { for (let q = p; q; q = q.pid === pid ? undefined : all.find((x) => x.pid === q.ppid)) if (test(q.pid)) return true; return false; };
  const mine = all.filter((p) => (group && p.pgrp === pid) || under(p, (x) => x === pid));
  return { mine, beside: mine.filter((p) => !under(p, isClaude)) };
}
const privateSum = (list) => list.reduce((n, p) => n + privateKb(p.pid), 0);
// The server's processes that are neither the server nor `claude`'s.
function helpers(server) {
  const list = tree(server.pid, false).beside.filter((p) => p.pid !== server.pid);
  return { count: list.length, kb: privateSum(list) };
}

// --- the server ---
const freePort = () => new Promise((ok) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); });
});
const b64 = (bytes) => Buffer.from(bytes).toString('base64url');

async function startServer(tag) {
  const [home, config, tmp] = ['home', 'config', 'tmp'].map((d) => { const at = join(root, tag, d); mkdirSync(at, { recursive: true }); return at; });
  const signer = generateKeyPairSync('ed25519');
  const signerPublic = b64(signer.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
  const claim = b64(randomBytes(32));
  const toml = (v) => JSON.stringify(v);
  writeFileSync(join(config, 'acp-agents.toml'), [
    `max_sessions = ${STARTS + 2}`,
    'builtin = true',
    // The server takes only the agent names it knows from a client, and `claude` stays its own adapter: the Node
    // adapter's entry goes under another known name.
    '[agents.codex]',
    `command = ${toml(process.execPath)}`,
    `args = [${toml(adapter)}]`,
    `env = { CLAUDE_CODE_EXECUTABLE = ${toml(claude)} }`,
    'env_remove = ["CLAUDECODE"]',
    '',
  ].join('\n'));
  // The folder-trust gate would ask before a start; the owner's yes is recorded beforehand, so HOME stays empty.
  writeFileSync(join(config, 'acp-trusted.json'), JSON.stringify([work]));
  const [port, udp, closed] = [await freePort(), await freePort(), await freePort()];
  const server = spawn(serverBin, [], {
    cwd: root,
    stdio: ['ignore', 2, 2],
    env: {
      PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp, BROWSER: '/bin/true', LANG: 'C.UTF-8',
      TERMENBOX_CONFIG_DIR: config, TERMENBOX_HOST: '127.0.0.1', TERMENBOX_PORT: String(port), TERMENBOX_UDP_PORT: String(udp),
      TERMENBOX_PUBLIC_IP: '127.0.0.1', TERMENBOX_LAN_ONLY: '1', TERMENBOX_TUNNEL: 'off', TERMENBOX_DIRECTORY_URL: '', TERMENBOX_TELEMETRY: 'off',
      TERMENBOX_BACKEND: 'acp', TERMENBOX_CERT_KEYS: `bench=${signerPublic}`, TERMENBOX_CLAIM_SECRET: claim,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${closed}`, ANTHROPIC_API_KEY: 'dummy-probe-key',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', CLAUDE_CODE_MAX_RETRIES: '1', ENABLE_TOOL_SEARCH: 'false',
    },
  });
  servers.add(server);
  server.on('error', (e) => { console.error(`server: ${e.message}`); process.exit(1); });
  for (let i = 0; ; i++) {
    if (await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false)) break;
    if (i > 200 || server.exitCode !== null) throw new Error('the server did not come up');
    await sleep(100);
  }
  return { server, port, signer, claim };
}

async function connect({ port, signer, claim }) {
  const device = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const dpk = b64(await crypto.subtle.exportKey('raw', device.publicKey));
  const payload = Buffer.from(JSON.stringify({ v: 1, kid: 'bench', sub: 1, login: 'bench', dpk, exp: Math.floor(Date.now() / 1000) + 3600 }));
  const cert = `${b64(payload)}.${b64(sign(null, payload, signer.privateKey))}`;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const waiters = new Set();
  let dead;
  const fail = (why) => { dead = new Error(why); waiters.forEach((w) => w.reject(dead)); };
  ws.addEventListener('close', () => fail('the server closed the connection'));
  ws.addEventListener('error', () => fail('the connection failed'));
  ws.addEventListener('message', (e) => {
    if (typeof e.data !== 'string') return;
    const m = JSON.parse(e.data);
    waiters.forEach((w) => w.take(m));
  });
  const send = (m) => ws.send(JSON.stringify(m));
  // Sends `message` and resolves with what `pick` makes of the first server message it accepts; `error` rejects.
  const ask = (message, pick, ms = 120000) => new Promise((ok, no) => {
    if (dead) return no(dead);
    const done = (f, v) => { clearTimeout(timer); waiters.delete(waiter); f(v); };
    const waiter = {
      take: (m) => {
        if (m.type === 'error') return done(no, new Error(`server error: ${m.message}`));
        const got = pick(m);
        if (got !== undefined) done(ok, got);
      },
      reject: (e) => done(no, e),
    };
    const timer = setTimeout(() => done(no, new Error(`no answer to ${message.type} in ${ms} ms`)), ms);
    waiters.add(waiter);
    send(message);
  });
  await new Promise((ok, no) => { ws.addEventListener('open', ok); ws.addEventListener('error', () => no(new Error('cannot connect'))); });
  const challenge = await ask({ type: 'hello', protocol: 3 }, (m) => (m.type === 'challenge' ? m : undefined));
  const signature = b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, device.privateKey,
    Buffer.from(`termenbox-auth-v1\n${challenge.server_id}\n${challenge.nonce}`)));
  await ask({ type: 'auth', cert, signature, server_token: claim }, (m) => (m.type === 'auth_ok' ? true : undefined));
  return { ask, send, close: () => ws.close() };
}

// --- the two arms ---
const arms = {
  own: { agent: 'claude', ready: [], growth: [], helpers: 0, helperKb: 0, error: null },
  node: { agent: 'codex', ready: [], memory: [], serverGrowth: [], error: null },
};

// Start `i` of an arm; 0 is the warm-up, which is not recorded.
async function start(name, i) {
  const arm = arms[name];
  const { server, client } = arm;
  const label = `${name}-${i}`;
  const known = new Set(children(server));
  const before = privateKb(server.pid);
  const began = performance.now();
  const id = await client.ask(
    { type: 'new_workspace', name: label, backend: 'acp', dir: work, template: arm.agent },
    (m) => (m.type === 'workspaces' ? m.workspaces.find((w) => w.name === label)?.id : undefined),
  );
  const ready = performance.now() - began;
  await sleep(SETTLE_MS);
  const grown = privateKb(server.pid) - before;
  const started = children(server).filter((p) => !known.has(p));
  const session = started.find((p) => (name === 'own' ? isClaude(p) : readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0').includes(adapter)));
  if (!session) throw new Error('no process was started for the session');
  groups.add(session);
  if (name === 'own') {
    const now = helpers(server);
    arm.helpers = Math.max(arm.helpers, now.count - arm.baseline.count);
    arm.helperKb = (now.kb - arm.baseline.kb) / (i + 1); // per session held
    if (i) arm.growth.push(grown);
  } else {
    const { mine, beside } = tree(session, true);
    if (!mine.some((p) => isClaude(p.pid))) throw new Error('no claude process under the session');
    if (i) {
      arm.memory.push(privateSum(beside));
      arm.serverGrowth.push(grown);
    }
    client.send({ type: 'close_workspace', workspace: id });
    for (let n = 0; children(server).includes(session); n++) {
      if (n > 100) throw new Error('the closed session did not end');
      await sleep(100);
    }
    groups.delete(session);
  }
  if (i) arm.ready.push(ready);
}

// --- what the Node arm needs installed: the npm packages beside it ---
function size(path) {
  const s = lstatSync(path);
  if (!s.isDirectory()) return s.size;
  return readdirSync(path).reduce((n, d) => n + size(join(path, d)), 0);
}
// Every package under a `node_modules`, the nested ones too.
function installed(modules) {
  return readdirSync(modules).filter((d) => !d.startsWith('.'))
    .flatMap((d) => (d.startsWith('@') ? readdirSync(join(modules, d)).map((e) => join(d, e)) : [d]))
    .flatMap((name) => {
      const path = join(modules, name);
      return [{ name, path }, ...(existsSync(join(path, 'node_modules')) ? installed(join(path, 'node_modules')) : [])];
    });
}
const adapterModules = join(adapterPath.slice(0, adapterPath.lastIndexOf('/node_modules/')), 'node_modules');
function packages() {
  // The adapter brings its own `claude` as a platform package; it is not needed beside the owner's.
  const isBundled = (p) => /^@anthropic-ai\/claude-.*(linux|darwin|win32)/.test(p.name);
  const list = installed(adapterModules);
  const bundled = list.filter(isBundled).reduce((n, p) => n + size(p.path), 0);
  return { count: list.filter((p) => !isBundled(p)).length, mb: (size(adapterModules) - bundled) / 1e6, bundled: bundled / 1e6 };
}
// The version a program says, digits only: what else it prints does not reach the public log.
const version = (program, env) => execFileSync(program, ['--version'], { env, encoding: 'utf8' }).match(/\d+\.\d+\.\d+(-[0-9a-z.]+)?/i)?.[0] ?? 'unknown';

try {
  const quiet = { HOME: root, PATH: '/usr/bin:/bin', DISABLE_AUTOUPDATER: '1' };
  const adapterVersion = JSON.parse(readFileSync(join(adapterModules, '@agentclientprotocol/claude-agent-acp/package.json'), 'utf8')).version;
  // This also reads the `claude` binary once, so the first start of neither arm pays for a cold disk.
  console.log(`versions claude=${version(claude, quiet)} claude-agent-acp=${adapterVersion} termenbox-server=${version(serverBin, quiet)} node=${process.versions.node}`);
  for (const [name, arm] of Object.entries(arms)) {
    const up = await startServer(name);
    arm.server = up.server;
    arm.client = await connect(up);
  }
  await sleep(SETTLE_MS);
  arms.own.baseline = helpers(arms.own.server);
  for (let i = 0; i <= STARTS; i++) {
    for (const name of i % 2 ? ['node', 'own'] : ['own', 'node']) {
      const arm = arms[name];
      if (arm.error) continue;
      try {
        await start(name, i);
      } catch (e) {
        arm.error = e;
        console.error(`${name} arm, ${i ? `start ${i}` : 'warm-up'}: ${e.stack}`);
        if (name === 'own' && !i) console.log('error: the built-in adapter did not start. Is it in this ref? The reason is in the encrypted log.');
      }
    }
  }
  Object.values(arms).forEach((arm) => arm.client.close());
} catch (e) {
  console.error(e.stack);
  process.exitCode = 1;
}

// --- report: numbers only ---
const median = (v) => {
  const s = [...v].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const sum = (v) => v.reduce((a, b) => a + b, 0);
const mb = (kb) => (kb / 1024).toFixed(2);
const sec = (ms) => (ms / 1000).toFixed(2);
for (const [name, arm] of Object.entries(arms)) {
  const n = arm.ready.length;
  console.log(`arm=${name} starts=${n}/${STARTS}`);
  if (n < STARTS) process.exitCode = 1;
  if (!n) continue;
  if (name === 'own') {
    const server = sum(arm.growth) / n;
    console.log(`  added_private_mb per_session=${mb(server + arm.helperKb)} (server=${mb(server)} other_processes=${mb(arm.helperKb)}; server growth of one start median=${mb(median(arm.growth))} worst=${mb(Math.max(...arm.growth))})`);
    console.log(`  processes_beside_claude max=${arm.helpers}`);
    const flat = arm.growth.filter((kb) => kb <= 0).length;
    if (flat) console.log(`  flag: ${flat} of ${n} starts grew the server by zero or less, so per_session may read low`);
  } else {
    console.log(`  added_private_mb median=${mb(median(arm.memory))} worst=${mb(Math.max(...arm.memory))}`);
    console.log(`  not_in_the_meter server_growth_mb per_session=${mb(sum(arm.serverGrowth) / arm.serverGrowth.length)}`);
  }
  console.log(`  ready_s median=${sec(median(arm.ready))} worst=${sec(Math.max(...arm.ready))}`);
}
if (arms.own.ready.length === STARTS && arms.node.ready.length === STARTS) {
  console.log(`ready_ratio own/node median=${(median(arms.own.ready) / median(arms.node.ready)).toFixed(2)}`);
}
if (arms.own.ready.length) console.log(`needed_beyond_claude own: processes_run_beside_claude=${arms.own.helpers} (nothing was installed for this arm; a package count is not measured)`);
const p = packages();
console.log(`needed_beyond_claude node: node_runtime=1 npm_packages=${p.count} npm_mb=${p.mb.toFixed(1)} (bundled claude, not needed, mb=${p.bundled.toFixed(1)})`);
console.log('same_events: not measured. No test or script runs one recorded scenario through both arms; testdata/acp/claude holds the Node adapter\'s own ACP output.');
process.exit(process.exitCode ?? 0);
