#!/usr/bin/env bash
# Builds and runs each vault-helper test (one executable per *Tests.swift, with every source file).
# Nothing here reads or writes the real Keychain: the tests check queries and pure checks only.
set -euo pipefail
cd "$(dirname "$0")"

if [[ "$(uname -s)" != Darwin ]]; then
  echo "vault-helper tests: macOS only, skipped"
  exit 0
fi

out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
sources=()
for file in *.swift; do
  [[ "$file" == *Tests.swift ]] || sources+=("$file")
done

# Arguments: test files to run (any path; the file name is used), for scripts/prove-red.mjs. Default: all.
tests=()
for arg in "$@"; do tests+=("$(basename "$arg")"); done
[[ ${#tests[@]} -gt 0 ]] || tests=(*Tests.swift)

for test in "${tests[@]}"; do
  [[ "$test" == *Tests.swift && -f "$test" ]] || { echo "✖ not a vault-helper test file: $test"; exit 2; }
  name="${test%.swift}"
  xcrun swiftc -swift-version 5 -parse-as-library "${sources[@]}" "$test" -o "$out/$name"
  "$out/$name"
done
