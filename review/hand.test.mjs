// node --test review/hand.test.mjs : the hand-over between jobs, run for real with openssl and a throwaway pair.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('a sealed file opens with the private half and with no other', () => {
  const t = mkdtempSync(join(tmpdir(), 'hand-'));
  mkdirSync(join(t, 'review'));
  mkdirSync(join(t, '.github/keys'), { recursive: true });
  cpSync(new URL('hand.sh', import.meta.url).pathname, join(t, 'review/hand.sh'));
  const pair = (name) => {
    const priv = join(t, `${name}.pem`);
    assert.equal(spawnSync('openssl', ['genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:3072', '-out', priv]).status, 0);
    return priv;
  };
  const priv = pair('priv');
  assert.equal(spawnSync('openssl', ['pkey', '-in', priv, '-pubout', '-out', join(t, '.github/keys/log-seal.pub.pem')]).status, 0);
  const hand = (args, key = '') => spawnSync('bash', [join(t, 'review/hand.sh'), ...args], { env: { PATH: process.env.PATH, LOG_OPEN_KEY: key }, encoding: 'utf8' });
  writeFileSync(join(t, 'stored.json'), '{"a":1}\n');
  assert.equal(hand(['seal', join(t, 'stored.json'), join(t, 'sealed')]).status, 0);
  assert.deepEqual(readdirSync(join(t, 'sealed')).sort(), ['stored.json.enc', 'stored.json.key.enc']);
  const open = (key) => hand(['open', join(t, 'sealed'), 'stored.json', join(t, 'out.json')], key);
  assert.notEqual(open(readFileSync(pair('other'), 'utf8')).status, 0);
  const got = open(readFileSync(priv, 'utf8'));
  assert.equal(got.status, 0, got.stderr);
  assert.equal(readFileSync(join(t, 'out.json'), 'utf8'), '{"a":1}\n');
});

test('the digest pair seals to its own public half and opens with its own private half only', () => {
  const t = mkdtempSync(join(tmpdir(), 'hand-'));
  mkdirSync(join(t, 'review'));
  mkdirSync(join(t, '.github/keys'), { recursive: true });
  cpSync(new URL('hand.sh', import.meta.url).pathname, join(t, 'review/hand.sh'));
  const pair = (name) => {
    const priv = join(t, `${name}.pem`);
    assert.equal(spawnSync('openssl', ['genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:3072', '-out', priv]).status, 0);
    assert.equal(spawnSync('openssl', ['pkey', '-in', priv, '-pubout', '-out', join(t, `.github/keys/${name}-seal.pub.pem`)]).status, 0);
    return readFileSync(priv, 'utf8');
  };
  const log = pair('log'), digest = pair('digest');
  const hand = (args, env = {}) => spawnSync('bash', [join(t, 'review/hand.sh'), ...args], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
  writeFileSync(join(t, 'reads.json'), '{"a":1}\n');
  assert.equal(hand(['seal', join(t, 'reads.json'), join(t, 'sealed'), 'digest']).status, 0);
  const open = (env) => hand(['open', join(t, 'sealed'), 'reads.json', join(t, 'out.json'), 'digest'], env);
  assert.notEqual(open({ DIGEST_OPEN_KEY: log }).status, 0);
  assert.notEqual(open({ LOG_OPEN_KEY: digest }).status, 0);
  const got = open({ DIGEST_OPEN_KEY: digest });
  assert.equal(got.status, 0, got.stderr);
  assert.equal(readFileSync(join(t, 'out.json'), 'utf8'), '{"a":1}\n');
  assert.notEqual(hand(['seal', join(t, 'reads.json'), join(t, 'sealed'), 'other']).status, 0);
});
