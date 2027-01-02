#!/usr/bin/env bash
# Use a dedicated test server. Count every database because some fixtures create their own.
set -eu
"$@" &
suite=$!
peak=0
while kill -0 "$suite" 2>/dev/null; do
  if ! clients=$(psql -XAt -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM pg_stat_activity
      WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()"); then
    echo "::warning::Could not sample PostgreSQL connections. Check the test server's connection limit."
    break
  fi
  if (( clients > peak )); then peak=$clients; fi
  sleep 1
done
echo "Peak PostgreSQL test connections sampled: $peak"
# Leave a quarter of the 500 slots for changes in class order and bursts between samples.
if (( peak > 375 )); then
  echo "::warning::Backend tests used $peak PostgreSQL connections (budget 375). Check pool lifetime in per-test fixtures."
fi
wait "$suite"
