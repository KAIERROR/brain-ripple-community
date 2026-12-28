#!/usr/bin/env bash
# Starts the local demo, runs the AI teammate end-to-end tests against it, then removes the demo's containers and data.
# DEMO_* choose the Bridges and the runner (scripts/dev.mjs). Used by CI; `pnpm dev:demo` is for trying it by hand.
set -euo pipefail

# Stops here when Docker does not answer in time.
node scripts/wait-for-docker.mjs

log=$(mktemp)
setsid pnpm dev:demo > "$log" 2>&1 &
demo=$!
cleanup() {
  status=$?
  if [ "$status" != 0 ]; then echo '--- demo log'; tail -n 300 "$log"; fi
  kill -TERM -- "-$demo" 2>/dev/null || true
  wait "$demo" 2>/dev/null || true
  docker compose --profile demo down --remove-orphans --volumes || true
  exit "$status"
}
trap cleanup EXIT

ready=
for _ in $(seq 1 180); do
  if curl -fsS "http://127.0.0.1:$API_PORT/health" >/dev/null 2>&1 && curl -fsS "http://localhost:$WEB_PORT/" >/dev/null 2>&1; then
    ready=1
    break
  fi
  kill -0 "$demo" 2>/dev/null || break
  sleep 1
done
if [ -z "$ready" ]; then echo 'The demo did not start.' >&2; exit 1; fi

pnpm --filter @brain-ripple/web e2e agents.spec.ts --workers=1 --reporter=list
