// Places each confirmed missed fault at the stage of the review that lost it, from the run's private record, and names
// the remedy for that stage: `node review/learn/diagnose.mjs --cases <file> --out <file>`. A case here is one a person
// confirmed and gave a `fault`: `{ file, line?, base?, testable? }`, `testable` when code can test for it. Nothing is
// applied; the private review repo is only read and only counts are printed.

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { ghApi } from '../post.mjs';
import { place } from '../records.mjs';
import { readRecords } from './outcomes.mjs';

const REMEDIES = ['context-map', 'check', 'lesson', 'evidence-rule', 'verdict-rule'];

/** `{ stage, remedy }` of one fault in one record; with a context-map remedy also the proposed map `entry`. */
export function diagnose(record, fault) {
  const stage = place(record, fault);
  const remedy = {
    'not-received': 'context-map',
    'not-raised': fault.testable === true ? 'check' : 'lesson',
    refuted: 'evidence-rule',
    passed: 'verdict-rule',
  }[stage] ?? null;
  if (remedy !== 'context-map') return { stage, remedy };
  // every changed path is proposed; the person who takes the entry over narrows it
  const changed = record.finder?.changed ?? [];
  const others = changed.filter((p) => p !== fault.file);
  return { stage, remedy, entry: { when: others.length ? others : changed, read: [fault.file] } };
}

export function main(argv, { api = ghApi, say = console.log } = {}) {
  try {
    const options = {};
    for (let i = 0; i < argv.length; i += 2) {
      const key = /^--(cases|out)$/.exec(argv[i])?.[1];
      if (!key || argv[i + 1] === undefined) throw new Error('usage');
      options[key] = argv[i + 1];
    }
    if (!options.cases || !options.out) throw new Error('usage');
    const { cases } = JSON.parse(readFileSync(options.cases, 'utf8'));
    const records = new Map(readRecords(api).records.map((r) => [r.issue, r]));
    const left = { 'no-fault': 0, 'no-record': 0 };
    const diagnoses = [];
    for (const c of cases.filter((x) => x.confirmed === true && x.label === 'faulty')) {
      const record = records.get(c.source?.record);
      if (typeof c.fault?.file !== 'string') left['no-fault'] += 1;
      else if (!record) left['no-record'] += 1;
      else diagnoses.push({ head: c.head, record: record.issue, ...diagnose(record, c.fault) });
    }
    writeFileSync(options.out, `${JSON.stringify({ diagnoses }, null, 2)}\n`);
    const count = (remedy) => diagnoses.filter((d) => d.remedy === remedy).length;
    say(`${REMEDIES.map((r) => `${r} ${count(r)}`).join(', ')}, none ${count(null)}, left out: ${Object.entries(left).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    return 0;
  } catch {
    say('diagnose: failed');
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv.slice(2));
