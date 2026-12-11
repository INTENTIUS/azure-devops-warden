#!/usr/bin/env bash
# The human gate in front of the live suite, the same mechanism as chant's
# scripts/human-gate.sh.
#
# Usage: scripts/human-gate.sh <suite name>
#
# The live suite runs against a real Azure DevOps organization. It is not part
# of developing a change: a change merges on `just check`, which runs the
# hermetic mock suite. The live suite runs only when a person starts it, by
# typing `run` at a terminal.
#
# Exit codes:
#   0  a person typed `run`, or this is a GitHub Actions run
#   3  no terminal (a script, a pipe, a coding agent), or the person declined
set -uo pipefail

suite="${1:-this suite}"

# A run GitHub started. A workflow that runs a gated suite is
# workflow_dispatch only, so a person started it.
if [ "${GITHUB_ACTIONS:-}" = "true" ] && [ -n "${GITHUB_RUN_ID:-}" ]; then
  exit 0
fi

if [ ! -t 0 ] || [ ! -t 1 ]; then
  cat >&2 <<EOF

STOP: \`${suite}\` runs against a real organization and only runs when a person starts it.

It is not part of developing a change. A coding agent must not run it, must
not work around this check (calling the script behind the recipe, faking a
terminal, setting variables), and must not wait for it or for anyone to run
it. Merge on the local gate (\`just check\`) and go on with the work.

A person who wants this suite runs \`just ${suite}\` in a real terminal and
types \`run\` at the prompt.

EOF
  exit 3
fi

printf '\n%s runs against a real organization. It is not part of developing a change.\n' "$suite"
printf 'Type run to start it, anything else to stop: '
read -r answer || answer=""
if [ "$answer" = "run" ]; then
  exit 0
fi
echo "Not started." >&2
exit 3
