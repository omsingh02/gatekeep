#!/usr/bin/env bash
# Checks both ways into the 3.0 schema on a real Postgres:
#   1. an empty database gets 0001_baseline.sql
#   2. a 2.1.1 database (the 2.x migrations replayed on plain Postgres with db/ci/supabase-stub.sql,
#      then seeded with db/ci/seed-2x.sql) gets 0001_from_supabase_2x.sql
# and that both end up with the same tables. It makes and drops the databases gk_ci_plain and gk_ci_2x.
# Usage: PGHOST=127.0.0.1 PGPORT=5432 PGUSER=postgres PGPASSWORD=... db/ci/check-upgrade.sh
set -euo pipefail
cd "$(dirname "$0")/../.."

: "${PGHOST:?Set PGHOST, PGPORT, PGUSER and PGPASSWORD}" "${PGPORT:?}" "${PGUSER:?}" "${PGPASSWORD:?}"
export PGHOST PGPORT PGUSER PGPASSWORD
export PGOPTIONS='-c client_min_messages=error'
PLAIN=gk_ci_plain
UPGRADED=gk_ci_2x
BLOCKED=gk_ci_2x_blocked
OLD=gk_ci_2x_old
NOFN=gk_ci_2x_nofn
failures=0

run() { psql -X -q -v ON_ERROR_STOP=1 "$@"; }
q() { psql -X -At -v ON_ERROR_STOP=1 -d "$1" -c "$2"; }
url() { echo "postgres://$PGUSER:$PGPASSWORD@$PGHOST:$PGPORT/$1"; }
# pg reads PGOPTIONS too, which would hide the upgrade's notices
migrate() { local db=$1; shift; env -u PGOPTIONS DATABASE_URL="$(url "$db")" "$@" node scripts/db-migrate.mjs; }
check() { # description, actual, expected
  if [ "$2" = "$3" ]; then echo "ok    $1"; else
    echo "FAIL  $1"; echo "        expected: $3"; echo "        actual:   $2"; failures=$((failures + 1))
  fi
}
cleanup() { [ -n "${KEEP:-}" ] || for db in $PLAIN $UPGRADED $BLOCKED $OLD $NOFN; do run -d postgres -c "DROP DATABASE IF EXISTS $db"; done; }
trap cleanup EXIT

for db in $PLAIN $UPGRADED $BLOCKED $OLD $NOFN; do run -d postgres -c "DROP DATABASE IF EXISTS $db"; done
for db in $PLAIN $UPGRADED; do run -d postgres -c "CREATE DATABASE $db"; done

echo "== building a 2.1.1 database"
run -d $UPGRADED -f db/ci/supabase-stub.sql
for file in supabase/migrations/*.sql; do
  # One of them ends in a SELECT whose result is no use here
  PGOPTIONS='-c client_min_messages=error -c search_path=public,extensions' run -d $UPGRADED -f "$file" > /dev/null
done
run -d $UPGRADED -f db/ci/seed-2x.sql
check "2.1.1 schema detected" "$(q $UPGRADED 'select public.gatekeep_schema_version()')" "20261214000100"
# Two broken copies for the refusals below
run -d postgres -c "CREATE DATABASE $BLOCKED TEMPLATE $UPGRADED" -c "CREATE DATABASE $OLD TEMPLATE $UPGRADED" -c "CREATE DATABASE $NOFN TEMPLATE $UPGRADED"
run -d $BLOCKED -c 'create table public.users (id int)'
run -d $OLD -c 'drop function public.gatekeep_schema_version()'
# The real hosted project has no cleanup_expired_data()
run -d $NOFN -c 'drop function public.cleanup_expired_data()'

echo "== migrating an empty database"
migrate $PLAIN
check "baseline applied" "$(q $PLAIN 'select string_agg(name, $$,$$) from public.gatekeep_migrations')" "0001_baseline.sql"
check "second run changes nothing" "$(migrate $PLAIN)" "Database is up to date."

echo "== upgrading the 2.1.1 database"
# EnvOwner is no owner by app_metadata, only by OWNER_EMAILS (written the way people type it)
output=$(migrate $UPGRADED OWNER_EMAILS=" EnvOwner@Example.com , nobody@example.com" 2>&1)
echo "$output" | sed 's/^/        /'
check "upgrade applied" "$(q $UPGRADED 'select string_agg(name, $$,$$ order by name) from public.gatekeep_migrations')" "0001_baseline.sql,0001_from_supabase_2x.sql"
check "second run changes nothing" "$(migrate $UPGRADED)" "Database is up to date."

check "owners carried over, not the bystander" \
  "$(q $UPGRADED 'select string_agg(email, $$,$$ order by email) from public.users')" \
  "envowner@example.com,legacy@example.com,owner@example.com"
check "ids kept" "$(q $UPGRADED 'select count(*) from public.users u join auth.users a on a.id = u.id and a.email = u.email')" "3"
check "bcrypt hash kept" "$(q $UPGRADED "select password_hash from public.users where email = 'owner@example.com'")" \
  '$2a$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ012'
check "no password, empty hash" "$(q $UPGRADED "select password_hash = '' from public.users where email = 'envowner@example.com'")" "t"
check "plain two-factor secret carried over" \
  "$(q $UPGRADED "select totp_secret_enc || ' ' || (totp_enabled_at is not null) from public.users where email = 'owner@example.com'")" \
  "plain:JBSWY3DPEHPK3PXP true"
check "encrypted two-factor secret not carried over" \
  "$(q $UPGRADED "select totp_secret_enc is null and totp_enabled_at is null from public.users where email = 'legacy@example.com'")" "t"
check "...and said so" "$(echo "$output" | grep -c 'Two-factor for legacy@example.com was not carried over')" "1"

check "rows kept (files, folders, deliveries, recipients, delivery files, sessions, codes, activity, settings)" \
  "$(q $UPGRADED 'select concat_ws($$,$$, (select count(*) from public.files), (select count(*) from public.folders), (select count(*) from public.deliveries), (select count(*) from public.delivery_recipients), (select count(*) from public.delivery_files), (select count(*) from public.delivery_sessions), (select count(*) from public.verification_codes), (select count(*) from public.activity), (select count(*) from public.owner_settings))')" \
  "2,1,1,1,1,1,1,1,1"
check "no foreign key left on auth.users" \
  "$(q $UPGRADED "select count(*) from pg_constraint where connamespace = 'public'::regnamespace and confrelid = 'auth.users'::regclass")" "0"
check "owner foreign keys point at users" \
  "$(q $UPGRADED "select count(*) from pg_constraint where connamespace = 'public'::regnamespace and contype = 'f' and confrelid = 'public.users'::regclass")" "7"
check "no policies left on Gatekeep tables" "$(q $UPGRADED "select count(*) from pg_policies where schemaname = 'public' and tablename <> 'keepalive'")" "0"
check "a table that is not Gatekeep's keeps its policy" "$(q $UPGRADED "select count(*) from pg_policies where schemaname = 'public' and tablename = 'keepalive'")" "1"
check "1.x tables gone" "$(q $UPGRADED "select count(*) from pg_class where relnamespace = 'public'::regnamespace and relname in ('file_access', 'access_log')")" "0"
check "only the two kept functions remain" \
  "$(q $UPGRADED "select string_agg(proname, ',' order by proname) from pg_proc p where pronamespace = 'public'::regnamespace and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')")" \
  "check_folder_depth,update_updated_at_column"
check "left the Realtime publication" "$(q $UPGRADED "select count(*) from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public'")" "0"
check "no uuid-ossp defaults" "$(q $UPGRADED "select count(*) from information_schema.columns where table_schema = 'public' and column_default like '%uuid_generate%'")" "0"
check "row-level security on every table" "$(q $UPGRADED "select count(*) from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and not relrowsecurity")" "0"
check "no API role holds a grant" "$(q $UPGRADED "select count(*) from information_schema.role_table_grants where table_schema = 'public' and grantee in ('anon', 'authenticated', 'service_role')")" "0"
q $UPGRADED 'create table public.zz_probe (id int)' > /dev/null
check "a later table gets no grant either" "$(q $UPGRADED "select count(*) from information_schema.role_table_grants where table_name = 'zz_probe' and grantee in ('anon', 'authenticated', 'service_role')")" "0"
q $UPGRADED 'drop table public.zz_probe' > /dev/null
if psql -X -q -d $UPGRADED -c 'set role authenticated; select 1 from public.users limit 1' > /dev/null 2>&1; then
  check "authenticated cannot read users" "it can" "it cannot"
else
  check "authenticated cannot read users" "it cannot" "it cannot"
fi
check "auth and storage left alone" \
  "$(q $UPGRADED "select (select count(*) from auth.users) || ',' || (select count(*) from auth.mfa_factors) || ',' || (select count(*) from pg_policies where schemaname = 'storage')")" "4,3,1"

echo "== refusing what it cannot upgrade"
blocked=$(migrate $BLOCKED 2>&1 || true)
check "an existing table called users is reported" "$(echo "$blocked" | grep -c 'public.users, public.user_sessions or public.auth_tokens already exists')" "1"
check "...and nothing was changed" \
  "$(q $BLOCKED "select (select count(*) from pg_class where relname = 'file_access') || ',' || (to_regclass('public.gatekeep_migrations') is null) || ',' || (select count(*) from pg_proc where proname = 'gk_issue_code')")" "1,true,1"
old=$(migrate $OLD 2>&1 || true)
check "a database that is not 2.1.1 is refused" "$(echo "$old" | grep -c 'not a 2.1.1 schema')" "1"

echo "== upgrading a database that lacks cleanup_expired_data()"
migrate $NOFN > /dev/null 2>&1 || true
check "the upgrade still applies" "$(q $NOFN 'select string_agg(name, $$,$$ order by name) from public.gatekeep_migrations')" "0001_baseline.sql,0001_from_supabase_2x.sql"

echo "== comparing with the baseline"
tables="'activity','auth_tokens','deliveries','delivery_files','delivery_recipients','delivery_sessions','files','folders','user_sessions','users','verification_codes','owner_settings'"
declare -A shape=(
  [columns]="select table_name || '.' || column_name || ' ' || data_type || ' null=' || is_nullable || ' default=' || coalesce(column_default, '') from information_schema.columns where table_schema = 'public' and table_name in ($tables) order by 1"
  [indexes]="select tablename || ' ' || indexdef from pg_indexes where schemaname = 'public' and tablename in ($tables) order by 1"
  [constraints]="select conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) from pg_constraint where connamespace = 'public'::regnamespace and conrelid::regclass::text in ($tables) order by 1"
  [triggers]="select tgrelid::regclass || ' ' || tgname from pg_trigger where not tgisinternal and tgrelid::regclass::text in ($tables) order by 1"
)
for kind in columns indexes constraints triggers; do
  if diff <(q $PLAIN "${shape[$kind]}") <(q $UPGRADED "${shape[$kind]}") > /tmp/gk-check-$kind.diff; then
    check "same $kind as the baseline" "same" "same"
  else
    check "same $kind as the baseline" "$(head -6 /tmp/gk-check-$kind.diff)" "same"
  fi
done

echo
if [ $failures -eq 0 ]; then echo "All checks passed."; else echo "$failures check(s) failed."; exit 1; fi
