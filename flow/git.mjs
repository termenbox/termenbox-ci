// A bare clone of the source, to read objects only: nothing is checked out. The token goes to git in the environment,
// never in a URL or a file.
import { execFileSync } from 'node:child_process';

export const SOURCE_URL = 'https://github.com/termenbox/termenbox-source.git';

export function git(gitDir, args, token) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (token) Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraheader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` });
  return execFileSync('git', ['--git-dir', gitDir, ...args], { env, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });
}

export function bareClone(gitDir, remote, refs, token, extra = []) {
  execFileSync('git', ['init', '-q', '--bare', gitDir], { stdio: 'ignore' });
  git(gitDir, ['fetch', '-q', '--no-tags', ...extra, remote, ...refs.map((r) => `+${r}:${r}`)], token);
}
