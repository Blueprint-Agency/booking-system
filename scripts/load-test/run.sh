#!/bin/bash
# One load test against the stack from stack.sh, with k6 on the same host.
#   run.sh <label> <seconds> MODE=<mode> [N=..] [VUS=..] [CLASS=..]
#   run.sh u50 45 MODE=users N=50
# Modes are described in load.js. Run one at a time: they share the CPU.
# The output is kept in results/<label>.txt, the host's samples beside it.
set -euo pipefail
cd "$(dirname "$0")"
label=$1
secs=$2
shift 2

args=(-e BASE=http://bench-be:4000 -e "D=${secs}s")
for pair in "$@"; do args+=(-e "$pair"); done

mkdir -p results
docker rm -f bench-k6 >/dev/null 2>&1 || true
python3 monitor.py "$secs" > "results/$label.host.txt" &
monitor=$!
docker run --rm --name bench-k6 --network bench-net --cpu-shares 256 --memory 400m -v "$PWD:/b:ro" -w /b \
  grafana/k6 run -q "${args[@]}" load.js > "results/$label.txt" 2>&1 || true
wait "$monitor"

awk '
  NR == 1 || /GUARD/ { next }
  { busy += $2; api += $4; db += $5; n++; if ($2 > peak) peak = $2 }
  $9 == "FAIL" { fails++; next }
  $9 > health { health = $9 }
  END { if (n) printf "host: busy avg %d%% max %d%% | api %d%% db %d%% | prod health max %dms fails %d\n", busy/n, peak, api/n, db/n, health, fails }
' "results/$label.host.txt" >> "results/$label.txt"
grep GUARD "results/$label.host.txt" >> "results/$label.txt" || true
grep -v '^$' "results/$label.txt" | tail -14
