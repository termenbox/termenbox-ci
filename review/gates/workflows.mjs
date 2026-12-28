// The model-free check of a pull request of a build repo: a change to what a job can run is held for the owner. The
// diff is not analysed and nothing is judged safe: only a few named documents pass, every other path is held, a new one
// included. Pure, with the inputs of the other gates. Returns `{ result: 'pass' | 'hold' | 'unreadable', why: [] }`.

/** Documents no job runs or installs. Matched whole, so the same name deeper in the tree is held. */
const UNRELATED = /^(?:README\.md|LICENSE|NOTICES|docs\/.*\.md)$/;

function check({ changed, base, head, read }) {
  const unreadable = (why) => ({ result: 'unreadable', why: [why] });
  if (!Array.isArray(changed) || !changed.length || !changed.every((p) => typeof p === 'string' && p !== '')) return unreadable('no change list');
  const held = [];
  for (const path of changed) {
    if (!UNRELATED.test(path)) { held.push(`${path}: a job may run it`); continue; }
    const now = read(head, path);
    // the old name of a renamed file is only in the base
    if (typeof now !== 'string' && now !== false && typeof read(base, path) !== 'string') return unreadable(`${path}: cannot be read`);
  }
  return { result: held.length ? 'hold' : 'pass', why: held };
}

export function workflows(input) {
  try {
    return check(input);
  } catch {
    return { result: 'unreadable', why: ['the check did not finish'] };
  }
}
