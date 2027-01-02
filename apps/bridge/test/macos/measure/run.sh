#!/bin/bash
# Runs measure.ts twice: from this shell, and from launchd, where nothing has been let into Documents and Desktop yet.
set -u
here=$(cd "$(dirname "$0")" && pwd); node=$(command -v node); out=$(mktemp -d)
echo '== from this shell'
for mode in names places time; do "$node" "$here/measure.ts" $mode; done
echo '== from launchd'
ask() { # <label> <arguments…>: runs it as an agent of this user, 25 seconds at most
  local label="measure.$1"; shift
  local arguments; arguments=$(printf '<string>%s</string>' "$node" "$here/measure.ts" "$@")
  cat > "$out/$label.plist" <<P
<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>$label</string>
<key>ProgramArguments</key><array>$arguments</array><key>RunAtLoad</key><true/>
<key>StandardOutPath</key><string>$out/$label.out</string><key>StandardErrorPath</key><string>$out/$label.err</string></dict></plist>
P
  launchctl bootstrap "gui/$(id -u)" "$out/$label.plist" || { echo "launchd did not take $label"; return; }
  for _ in $(seq 25); do sleep 1; launchctl print "gui/$(id -u)/$label" 2> /dev/null | grep -q 'state = running' || break; done
  launchctl print "gui/$(id -u)/$label" 2> /dev/null | grep -q 'state = running' && echo "$label still waits after 25 seconds: a window asks"
  launchctl bootout "gui/$(id -u)/$label" 2> /dev/null
  cat "$out/$label.out"; head -c 600 "$out/$label.err"
}
# Independent of each other, so at the same time: half a minute in all.
ask names names > "$out/1" & ask list-Documents list Documents > "$out/2" & ask list-Desktop list Desktop > "$out/3" &
ask list-iCloud list iCloud > "$out/4" & ask places places > "$out/5" &
wait
cat "$out"/[1-5]
