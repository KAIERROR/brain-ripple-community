#!/usr/bin/env bash
# CI: a browser (Chromium unless another one is named) and its system packages for the browser tests. The package
# servers sometimes refuse a request, so only this download is tried again. A failed test is never run again.
set -uo pipefail
browser="${1:-chromium}"
cd "$(dirname "$0")/.."

for pause in 15 45 0; do
  pnpm --filter @brain-ripple/web exec playwright install --with-deps "$browser" && exit 0
  [ "$pause" = 0 ] && break
  echo "The browser install failed, trying again in $pause seconds." >&2
  sleep "$pause"
done
echo 'The browser install failed 3 times.' >&2
exit 1
