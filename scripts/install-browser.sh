#!/usr/bin/env bash
# CI: a browser (Chromium unless another one is named) and its system packages for the browser tests. The package
# servers sometimes refuse a request, so only this download is tried again. A failed test is never run again.
set -uo pipefail
browser="${1:-chromium}"
cd "$(dirname "$0")/.."

# The package servers can also be very slow or stop answering without an error, and then nothing would try again. On
# GitHub's own machines, fetch the packages first with a time limit, and ask the runner's other servers when that runs
# out. The exit code still comes from the loop at the end alone. Of what apt does, only reading the package lists and
# downloading are ever stopped, never an install. APT_MIRRORS is for the test only.
mirrors="${APT_MIRRORS:-/etc/apt/apt-mirrors.txt}"
update() { sudo timeout --kill-after=10 "$1" apt-get update; }
fetch() {
  sudo timeout --kill-after=10 "$1" apt-get install -y --no-install-recommends --download-only -- "${packages[@]}"
}
other_servers() {
  grep -qE 'azure\.archive.*priority:1$' "$mirrors" || return 0
  sudo sed -i -E '/azure\.archive/s/priority:1$/priority:9/' "$mirrors" &&
    echo 'Asking the other package servers first.' >&2
}
prefetch() {
  update 60 || { other_servers; update 120; } || return
  read -r -d '' -a packages < <(pnpm --filter @brain-ripple/web exec playwright install-deps --dry-run "$browser" |
    sed -nE '/^Missing system dependencies/,$s/^  ([a-z0-9][a-z0-9.+-]*[a-z0-9+])$/\1/p')
  [ "${#packages[@]}" -gt 0 ] || return
  fetch 60 || { other_servers; fetch 120; }
}
# The install below reads the package lists again, without a limit. Stop that command when it has run for 3 minutes: the
# install then fails, and the loop goes on as after any other failure. One run of this script stops it at most twice.
stop_stuck_update() {
  trap 'kill $(jobs -p) 2>/dev/null; wait; exit' TERM
  for _ in 1 2; do
    until
      age="$(ps -eo etimes=,args= | sed -nE 's/^ *([0-9]+) apt-get update$/\1/p')"
      sudo pkill -TERM --older 180 -fx 'apt-get update'
    do sleep 5 & wait $!; done
    echo "Stopped reading the package lists after $age seconds." >&2
    sleep 10 & wait $!
    sudo pkill -KILL --older 180 -fx 'apt-get update'
  done
}
echo "RUNNER_ENVIRONMENT=${RUNNER_ENVIRONMENT:-}, $(pkill --version 2>&1 | head -n 1)" >&2
if [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] && [ -e "$mirrors" ]; then
  SECONDS=0
  if prefetch; then echo "Fetched the packages ahead in $SECONDS seconds." >&2
  else echo "Did not fetch all packages ahead ($SECONDS seconds), the install fetches what is missing." >&2; fi
  # Signal 0 stops nothing. The status is 0 or 1 when pkill understands the question, and higher when it does not.
  pkill -0 --older 180 -fx 'apt-get update' 2>/dev/null
  if [ $? -le 1 ]; then
    stop_stuck_update &
    watcher=$!
    trap 'kill "$watcher" 2>/dev/null; wait "$watcher" 2>/dev/null' EXIT
  else
    echo 'This pkill does not take --older, so nothing stops a slow read of the package lists.' >&2
  fi
fi

for pause in 15 45 0; do
  pnpm --filter @brain-ripple/web exec playwright install --with-deps "$browser" && exit 0
  [ "$pause" = 0 ] && break
  echo "The browser install failed, trying again in $pause seconds." >&2
  sleep "$pause"
done
echo 'The browser install failed 3 times.' >&2
exit 1
