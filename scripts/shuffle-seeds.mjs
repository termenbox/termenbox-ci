// node scripts/shuffle-seeds.mjs seeds [--seed S] [--runs N] [--salt X] : the seeds of a shuffled run, one per line.
// node scripts/shuffle-seeds.mjs counts FILE                           : "P passed, F failed" summed over the cargo and vitest result lines of FILE.
// The nightly shuffled run prints its seeds so a failure that depends on order is replayed with the same seed. Counts only, never a name.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const MAX_SEED = Number.MAX_SAFE_INTEGER - 64; // vitest takes a JS number; the runs of one night are consecutive
const MAX_RUNS = 10;

export function seeds({ seed = "", runs = "3", salt = "" } = {}) {
  const n = runs === "" ? 3 : Number(runs);
  if (!Number.isInteger(n) || n < 1 || n > MAX_RUNS) throw new Error(`runs must be a whole number from 1 to ${MAX_RUNS}`);
  let first;
  if (seed === "") {
    // no seed given: derive one from the salt (the run id), so every night differs and the seed is still printed
    if (!/^\d{1,18}$/.test(salt)) throw new Error("no seed and no numeric salt");
    first = Number((BigInt(salt) * 2654435761n) % 1000000007n) + 1;
  } else {
    if (!/^\d{1,16}$/.test(seed)) throw new Error("seed must be a whole number");
    first = Number(seed);
    if (first < 1 || first > MAX_SEED) throw new Error("seed out of range");
  }
  return Array.from({ length: n }, (_, i) => first + i);
}

export function counts(text) {
  const plain = text.replace(/\x1b\[[0-9;]*m/g, "");
  let passed = 0, failed = 0;
  for (const m of plain.matchAll(/^test result: .*?(\d+) passed; (\d+) failed;/gm)) { passed += +m[1]; failed += +m[2]; }
  for (const m of plain.matchAll(/^\s*Tests\s+(.*)$/gm)) {
    passed += +(/(\d+) passed/.exec(m[1])?.[1] ?? 0);
    failed += +(/(\d+) failed/.exec(m[1])?.[1] ?? 0);
  }
  return `${passed} passed, ${failed} failed`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === "seeds") {
      const o = {};
      for (let i = 0; i < rest.length; i += 2) o[rest[i].replace(/^--/, "")] = rest[i + 1] ?? "";
      console.log(seeds(o).join("\n"));
    } else if (cmd === "counts") {
      console.log(counts(readFileSync(rest[0], "utf8")));
    } else throw new Error("usage: seeds [--seed S] [--runs N] [--salt X] | counts FILE");
  } catch (e) { console.error(e.message); process.exit(2); }
}
