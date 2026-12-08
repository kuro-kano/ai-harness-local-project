#!/bin/sh
# Starts the runner without its secrets in /proc/<pid>/environ, which every program of the same
# user can read (DESIGN.md "Secret ของ runner"). They move to descriptor 3, and exec replaces the
# environment the kernel shows. Arguments go to node.
set -eu

exec 3<<EOF
RUNNER_SECRET=${RUNNER_SECRET-}
CLAUDE_CODE_OAUTH_TOKEN=${CLAUDE_CODE_OAUTH_TOKEN-}
EOF
unset RUNNER_SECRET CLAUDE_CODE_OAUTH_TOKEN
export RUNNER_SECRETS_FD=3

# Two other ways to the same values, also open to every program of this user: a core dump that it
# forces, and Node's debugger, which SIGUSR1 turns on. The hard limit also holds for Claude Code.
ulimit -c 0
exec node --disable-sigusr1 "$@"
