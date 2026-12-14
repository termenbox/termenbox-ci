#!/usr/bin/env python3
"""Re-run the tests a blocking job saw fail, once, and say which passed the second time. It reports and never changes a result.

Used by .github/actions/rerun-failed after a failed test step. Subcommands:

  names  --kind cargo|vitest --log FILE --out FILE [--max N]   the failing tests (cargo) or test files (vitest) of the job's quiet log,
                                                                 one per line in --out; prints `<count> run` or `<count> skip` (none, or more than N)
  report --kind K --names FILE --rerun FILE --job J --sha S --run-url U --summary FILE --comment FILE
                                                                 reads the re-run's output; --summary gets one line of counts only (the run
                                                                 summary is public), --comment the private issue comment with the names, scrubbed

Names pass through the same scrubber as every other post of this repo (ci_failure.scrub). Any error exits non-zero and writes nothing.
"""
import argparse
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ci_failure as cf  # noqa: E402

MAX_RERUN = 20  # more failures than this is a broken change, not a flake: nothing is re-run
TEST_FILE = re.compile(r"\S+\.(?:test|spec)\.[jt]sx?")


def failing(kind, text):
    """Failing cargo test names, or failing vitest test files, in order of appearance."""
    text = cf.ANSI.sub("", text)
    if kind == "cargo":
        found = [m.group(1) for m in cf.CARGO.finditer(text)]
    else:
        found = []
        for m in cf.VITEST.finditer(text):
            # `FAIL a.test.ts > suite > case` (a test) or `FAIL a.test.ts [ a.test.ts ]` (a suite that did not load)
            first = re.split(r" > | \[ ", m.group(1))[0].strip()
            if TEST_FILE.fullmatch(first):
                found.append(first)
    # a name that starts with `-` would be read as an option by the runner
    return list(dict.fromkeys(n for n in found if not n.startswith("-")))


def outcomes(kind, text):
    """(passed, failed) of the re-run's output, by the same names `failing` returns."""
    text = cf.ANSI.sub("", text)
    if kind == "cargo":
        passed, failed = cf.parse_results(text)
        return set(passed) - set(failed), set(failed)
    failed = set(failing("vitest", text))
    passed = {m.group(1) for m in cf.R_VITEST.finditer(text)} - failed
    return passed, failed


def read_lines(path):
    return [l for l in cf.read(path).splitlines() if l.strip()]


def build_report(kind, names, rerun_text, job, sha, run_url, environ):
    """(summary line of counts, issue comment). A name that is not seen passing on the re-run counts as failed again."""
    if not re.fullmatch(r"[0-9a-f]{7,40}", sha or ""):
        sha = "unknown"
    passed, failed_again = outcomes(kind, rerun_text)
    if not passed and not failed_again:
        # no test line at all: the re-run did not build or did not start, so nothing is known about any name
        unit = "test" if kind == "cargo" else "test file"
        summary = (f"Re-run of the {len(names)} failed {unit}{'' if len(names) == 1 else 's'} (once, report only): build error, "
                   "nothing ran. The job stays red.")
        return summary, "\n".join([f"**{job}** re-run on `{sha}`", "", f"Run: {run_url}", "", summary])
    flaked = [n for n in names if n in passed]
    real = [n for n in names if n not in passed]
    unit = "test" if kind == "cargo" else "test file"
    plural = "" if len(names) == 1 else "s"
    summary = (f"Re-run of the {len(names)} failed {unit}{plural} (once, report only): {len(flaked)} passed on re-run (flaked), "
               f"{len(real)} failed again. The job stays red.")
    lines = [f"**{job}** re-run on `{sha}`", "", f"Run: {run_url}", "", summary]
    for title, group in (("Flaked (passed on re-run)", flaked), ("Real (failed again)", real)):
        group = cf.clean_names(group, environ)
        if group:
            lines += ["", title + ":"] + [f"- `{cf.short_name(n, 240)}`" for n in group[: cf.MAX_FAILED_LISTED]]
    body = "\n".join(lines)
    if len(body) > cf.BODY_BUDGET:
        body = body[: cf.BODY_BUDGET - 16] + "\n[...cut...]"
    return summary, body


def main(argv=None):
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    n = sub.add_parser("names")
    for k in ("kind", "log", "out"):
        n.add_argument("--" + k, required=True)
    n.add_argument("--max", type=int, default=MAX_RERUN)
    r = sub.add_parser("report")
    for k in ("kind", "names", "rerun", "job", "sha", "run-url", "summary", "comment"):
        r.add_argument("--" + k, required=True)
    a = ap.parse_args(argv)
    if a.kind not in ("cargo", "vitest"):
        raise ValueError("kind")
    if a.cmd == "names":
        found = cf.clean_names(failing(a.kind, cf.read(a.log)), os.environ)
        run = 0 < len(found) <= a.max
        with open(a.out, "w", encoding="utf-8") as f:
            f.write("\n".join(found) + "\n" if run else "")
        print(f"{len(found)} {'run' if run else 'skip'}")
    else:
        summary, body = build_report(a.kind, read_lines(a.names), cf.read(a.rerun), a.job, a.sha, a.run_url, os.environ)
        with open(a.summary, "w", encoding="utf-8") as f:
            f.write(summary + "\n")
        with open(a.comment, "w", encoding="utf-8") as f:
            f.write(body)


if __name__ == "__main__":
    try:
        main()
    except Exception:  # never a traceback: it could carry log text
        print("rerun_failed: failed", file=sys.stderr)
        sys.exit(1)
