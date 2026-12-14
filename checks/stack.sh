#!/bin/bash
# The throwaway stack of the checks. Usage: stack.sh fresh|down|<any docker compose command>.
# Its folders, secrets and logs are in checks/out/stack. `fresh` deletes that folder, so the place is fixed.
set -eu
export CHECK_DIR=$(cd "$(dirname "$0")" && pwd)
REPO=$(dirname "$CHECK_DIR")
STACK="$CHECK_DIR/out/stack"
# Compose prefers the shell's variables to --env-file: without -u, a real token exported there would reach this stack.
dc() {
  env -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_API_KEY -u HARNESS_PASSWORD -u SESSION_SECRET -u RUNNER_SECRET -u HARNESS_PORT \
    docker compose -p harness-check --env-file "$STACK/env" --project-directory "$STACK" -f "$REPO/compose.yaml" -f "$CHECK_DIR/override.yaml" "$@"
}
case "${1:?usage: stack.sh fresh|down|<docker compose command>}" in
  fresh)
    if [ -f "$STACK/env" ]; then dc down --timeout 5; fi
    rm -rf "$STACK"
    mkdir -p "$STACK"/{data,config,agents,workspaces,sessions,fake}
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj /CN=api.anthropic.com \
      -addext subjectAltName=DNS:api.anthropic.com -keyout "$STACK/fake/key.pem" -out "$STACK/fake/cert.pem" 2>/dev/null
    (
      umask 077
      {
        echo "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-fake-$(openssl rand -hex 16)"
        echo "ANTHROPIC_API_KEY=sk-ant-api03-fake-$(openssl rand -hex 16)"
        echo "HARNESS_PASSWORD=$(openssl rand -hex 16)"
        echo "SESSION_SECRET=$(openssl rand -hex 32)"
        echo "RUNNER_SECRET=$(openssl rand -hex 32)"
        echo "HARNESS_PORT=3900"
      } > "$STACK/env"
    )
    dc up -d --no-build --pull never ;;
  down) dc down --timeout 5 ;;
  *) dc "$@" ;;
esac
