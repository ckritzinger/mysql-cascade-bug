#!/usr/bin/env bash
# Runs the repro against each MySQL version with a fresh stack (volumes wiped between runs).
# Usage: ./run.sh            # 8.4 and 9.6
#        ./run.sh 8.4        # one version
set -euo pipefail
cd "$(dirname "$0")"

if [ $# -gt 0 ]; then VERSIONS=("$@"); else VERSIONS=(8.4 9.6); fi

mkdir -p out
if [ ! -d runner/node_modules ]; then
  echo "Install runner deps first: (cd runner && pnpm install)" >&2
  exit 1
fi

down() { docker compose down -v --remove-orphans >/dev/null 2>&1 || true; }
trap down EXIT

for V in "${VERSIONS[@]}"; do
  echo "=================== MySQL $V ==================="
  export MYSQL_VERSION="$V"
  down
  docker compose up -d --wait mysql mongo
  docker compose up -d powersync
  printf 'Waiting for PowerSync readiness'
  for _ in $(seq 1 90); do
    curl -sf http://localhost:18080/probes/readiness >/dev/null 2>&1 && break
    printf '.'; sleep 1
  done
  echo

  status=0
  (cd runner && MYSQL_VERSION="$V" pnpm -s start) || status=$?

  # Binlog evidence. The mysql images don't ship mysqlbinlog, so use SHOW BINLOG EVENTS:
  # Table_map events name the table; the following *_rows events reference it by table_id.
  mysql_q() { docker compose exec -T mysql mysql -uroot -proot -N -B -e "$1" 2>/dev/null; }
  : > "out/binlog-$V.txt"
  for f in $(mysql_q 'SHOW BINARY LOGS' | awk '{print $1}'); do
    mysql_q "SHOW BINLOG EVENTS IN '$f'" >> "out/binlog-$V.txt" || true
  done

  echo
  echo "Binlog row events per app table (MySQL $V), from out/binlog-$V.txt:"
  printf '  %-10s %6s %6s %6s\n' table Write Update Delete
  awk -F'\t' '
    $3 == "Table_map" && match($6, /\(app\.[a-z0-9_]+\)/) {
      split($6, a, " "); tbl[a[2]] = substr($6, RSTART + 5, RLENGTH - 6)
    }
    $3 ~ /^(Write|Update|Delete)_rows/ {
      split($6, a, " "); t = tbl[a[2]]; if (t == "") next
      ev = $3; sub(/_rows.*/, "", ev); n[t, ev]++; seen[t] = 1
    }
    END {
      for (t in seen) printf "  %-10s %6d %6d %6d\n", t, n[t, "Write"], n[t, "Update"], n[t, "Delete"]
    }' "out/binlog-$V.txt" | sort

  if [ $status -ne 0 ]; then
    echo "Runner failed for $V; service logs in out/powersync-$V.log"
  fi
  docker compose logs powersync > "out/powersync-$V.log" 2>&1 || true
done
