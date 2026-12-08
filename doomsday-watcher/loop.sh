#!/usr/bin/env bash
# Runs watch.js every INTERVAL seconds for up to LOOP_MINUTES, so one Actions run covers the gaps
# between GitHub's (unreliable) scheduled starts. State persists in ./state between iterations.
set -u
INTERVAL="${INTERVAL:-120}"
LOOP_MINUTES="${LOOP_MINUTES:-330}"
end=$(( $(date +%s) + LOOP_MINUTES * 60 ))
n=0; fails=0
while :; do
  n=$((n+1))
  echo "::group::check #$n ($(TZ=Asia/Kolkata date '+%Y-%m-%d %H:%M:%S IST'))"
  if node "$(dirname "$0")/watch.js"; then :; else fails=$((fails+1)); echo "check #$n exited non-zero"; fi
  echo "::endgroup::"
  # first iteration in test-push mode only; afterwards plain checks
  export MODE=check
  if [ -f "${GITHUB_OUTPUT:-/nonexistent}" ] && grep -q '^expired=true' "$GITHUB_OUTPUT"; then echo "Watch window over; stopping loop."; break; fi
  now=$(date +%s)
  [ $(( now + INTERVAL )) -ge "$end" ] && break
  sleep "$INTERVAL"
done
echo "Loop done: $n checks, $fails non-zero exits."
exit 0
