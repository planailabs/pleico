#!/usr/bin/env bash
# Builds pleico and runs all its tests side by side, in less than a minute. Run it in `nix develop`.
#   test/run.sh [file ...]    only these end-to-end files, such as test/e2e.test.mjs
# Needs `npm ci --omit=optional` in claude-service. Prints a summary and the failures.
# PLEICO_TEST_JOBS: how many files run at once.
set -u
cd "$(dirname "$0")/.."
# In memory where there is some: hundreds of small databases, and each waits for the disk with every write.
[ -n "${TMPDIR-}" ] || ! [ -w /dev/shm ] || export TMPDIR=/dev/shm
out=$(mktemp -d)
trap 'rm -r "$out"' EXIT
export out PLEICO_BIN=$out/pleico
# The first build after an update of Blood takes about three minutes, any other one seconds.
if ! timeout 500 blood build pleico.main -o "$PLEICO_BIN" > "$out/build.log" 2>&1; then cut -c1-600 "$out/build.log" | tail -60; exit 1; fi
files=("$@"); [ ${#files[@]} -gt 0 ] || files=(test/*.test.mjs)

timeout 100 blood test > "$out/unit.log" 2>&1 & unit=$!
(cd claude-service && timeout 60 node --test > "$out/service.log" 2>&1) & service=$!
# Each file by itself, so that one that hangs is named and doesn't take the others along.
one() { # file
  local log; log=$out/e2e-$(basename "$1" .test.mjs).log
  timeout 75 node --test "$1" < /dev/null > "$log" 2>&1
  local code=$?
  [ $code != 124 ] || echo "not ok - $1 did not end within 75 seconds; what it said last: $(tail -5 "$log" | tr '\n' ' ' | cut -c1-600)" >> "$log"
  return $code
}
export -f one
printf '%s\0' "${files[@]}" | xargs -0 -P "${PLEICO_TEST_JOBS:-8}" -I{} bash -c 'one {}'; e2e=$?
wait $unit; unit=$?
wait $service; service=$?
count() { cat "$out"/e2e-*.log | grep -E "^# $1 " | awk '{ n += $3 } END { print n + 0 }'; }
echo "unit: $(grep -oE 'passed=[0-9]+ failed=[0-9]+.*refused=[0-9]+' "$out/unit.log")"
echo "service: $(grep -E '^# (pass|fail)' "$out/service.log" | tr '\n' ' ')"
echo "end to end: # pass $(count pass) # fail $(count fail)"
[ $unit = 0 ] || cut -c1-600 "$out/unit.log" | tail -40
[ $service = 0 ] || grep -A20 -E '^not ok' "$out/service.log" | cut -c1-600 | head -60
[ $e2e = 0 ] || for log in "$out"/e2e-*.log; do
  grep -E '^ *not ok' "$log"
  grep -A24 -E '^    not ok|^not ok .*[^s]$' "$log" | grep -vE '^\s+(at |duration_ms|type:|---|async|location|failureType|code:|name:|operator)' | cut -c1-700 | head -60
done
[ $unit = 0 ] && [ $service = 0 ] && [ $e2e = 0 ]
