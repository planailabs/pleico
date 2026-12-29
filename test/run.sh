#!/usr/bin/env bash
# Builds pleico and runs all its tests side by side, in about a minute. Run it in `nix develop`.
#   test/run.sh [file ...]    only these end-to-end files, such as test/e2e.test.mjs
# Needs `npm ci --omit=optional` in claude-service. Prints a summary and the failures.
set -u
cd "$(dirname "$0")/.."
out=$(mktemp -d)
trap 'rm -r "$out"' EXIT
export PLEICO_BIN=$out/pleico
if ! timeout 170 blood build pleico.main -o "$PLEICO_BIN" > "$out/build.log" 2>&1; then cut -c1-600 "$out/build.log" | tail -60; exit 1; fi
files=("$@"); [ ${#files[@]} -gt 0 ] || files=(test/*.test.mjs)
timeout 100 blood test > "$out/unit.log" 2>&1 & unit=$!
(cd claude-service && timeout 60 node --test > "$out/service.log" 2>&1) & service=$!
timeout 110 node --test "${files[@]}" < /dev/null > "$out/e2e.log" 2>&1; e2e=$?
wait $unit; unit=$?
wait $service; service=$?
echo "unit: $(grep -oE 'passed=[0-9]+ failed=[0-9]+.*refused=[0-9]+' "$out/unit.log")"
echo "service: $(grep -E '^# (pass|fail)' "$out/service.log" | tr '\n' ' ')"
echo "end to end: $(grep -E '^# (pass|fail)' "$out/e2e.log" | tr '\n' ' ')"
[ $unit = 0 ] || cut -c1-600 "$out/unit.log" | tail -40
[ $service = 0 ] || grep -A20 -E '^not ok' "$out/service.log" | cut -c1-600 | head -60
[ $e2e = 0 ] || { grep -E '^ *not ok' "$out/e2e.log"; grep -A24 -E '^    not ok|^not ok .*[^s]$' "$out/e2e.log" | grep -vE '^\s+(at |duration_ms|type:|---|async|location|failureType|code:|name:|operator)' | cut -c1-700 | head -120; }
[ $unit = 0 ] && [ $service = 0 ] && [ $e2e = 0 ]
