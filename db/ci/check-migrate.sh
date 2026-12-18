#!/usr/bin/env bash
# Runs the migration runner against an empty Postgres and checks that it applies the baseline once.
# It makes and drops the database gk_ci_plain.
# Usage: PGHOST=127.0.0.1 PGPORT=5432 PGUSER=postgres PGPASSWORD=... db/ci/check-migrate.sh
set -euo pipefail
cd "$(dirname "$0")/../.."

: "${PGHOST:?Set PGHOST, PGPORT, PGUSER and PGPASSWORD}" "${PGPORT:?}" "${PGUSER:?}" "${PGPASSWORD:?}"
export PGHOST PGPORT PGUSER PGPASSWORD
DB=gk_ci_plain
failures=0

run() { psql -X -q -v ON_ERROR_STOP=1 "$@"; }
q() { psql -X -At -v ON_ERROR_STOP=1 -d "$DB" -c "$1"; }
migrate() { DATABASE_URL="postgres://$PGUSER:$PGPASSWORD@$PGHOST:$PGPORT/$DB" node scripts/db-migrate.mjs; }
check() { # description, actual, expected
  if [ "$2" = "$3" ]; then echo "ok    $1"; else
    echo "FAIL  $1"; echo "        expected: $3"; echo "        actual:   $2"; failures=$((failures + 1))
  fi
}
trap 'run -d postgres -c "DROP DATABASE IF EXISTS $DB"' EXIT

run -d postgres -c "DROP DATABASE IF EXISTS $DB" -c "CREATE DATABASE $DB"

echo "== migrating an empty database"
migrate
check "baseline applied" "$(q 'select string_agg(name, $$,$$ order by name) from public.gatekeep_migrations')" "0001_baseline.sql"
check "second run changes nothing" "$(migrate)" "Database is up to date."
check "identity tables exist" \
  "$(q "select count(*) from information_schema.tables where table_schema = 'public' and table_name in ('users', 'user_sessions', 'auth_tokens')")" "3"

echo
if [ $failures -eq 0 ]; then echo "All checks passed."; else echo "$failures check(s) failed."; exit 1; fi
