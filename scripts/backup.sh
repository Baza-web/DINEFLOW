#!/bin/sh
# Saves the whole database to one file and proves that every business is in it.
#   DATABASE_URL=... scripts/backup.sh backups/2026-12-23.dump
# A plain pg_dump is refused by row-level security, and the option its error message suggests saves a
# file with no businesses in it, without an error. Restoring: see docs/DEPLOYMENT.md.
set -eu
: "${DATABASE_URL:?Missing required environment variable DATABASE_URL}"
file=${1:?Usage: scripts/backup.sh <file>}
export PGOPTIONS="-c app.tenant_id=platform"
[ ! -e "$file" ] || { echo "$file already exists" >&2; exit 1; }
before=$(psql "$DATABASE_URL" -Atc 'SELECT count(*) FROM tenants')
pg_dump "$DATABASE_URL" --enable-row-security --no-owner --no-privileges -Fc -f "$file"
saved=$(pg_restore --data-only --table=tenants -f - "$file" | awk '/^\\\./{on=0} on{n++} /^COPY /{on=1} END{print n+0}')
if [ "$saved" -lt 1 ] || [ "$saved" -lt "$before" ]; then
  echo "The backup holds $saved businesses, but the database has $before. Do not rely on it." >&2
  mv "$file" "$file.bad"; exit 1
fi
echo "Saved $saved businesses to $file"
