#!/bin/bash
# Custom step shell (`defaults.run.shell: quiet {0}`). Runs the step script the way a step without `shell:` does (bash -e, no pipefail), sends
# every byte of its output to an encrypted-later log file and prints only the exit code, so the public log never
# carries source, paths, test names or compiler output.
# a run in the private source repo shows its output
[ -n "${QUIET_OFF:-}" ] && exec bash --noprofile --norc -e "$1"
log="${RUNNER_TEMP:-/tmp}/quiet.log"
bash --noprofile --norc -e "$1" >>"$log" 2>&1
rc=$?
if [ "$rc" -ne 0 ]; then
  # for the failure report (.github/actions/finish): the step id and its first command line, in the log only
  cmd=$(grep -v -e '^[[:space:]]*$' -e '^[[:space:]]*#' "$1" 2>/dev/null | head -n1 | cut -c1-80)
  echo "::termenbox-step-failed:: id=${GITHUB_ACTION:-} exit=$rc cmd=$cmd" >>"$log"
fi
echo "step finished: exit $rc"
exit $rc
