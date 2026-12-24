#!/bin/sh
# The API refuses to run as a superuser: a superuser skips the rules that keep businesses apart.
set -eu
psql -v ON_ERROR_STOP=1 -v pw="$DB_PASSWORD" -U postgres <<'SQL'
CREATE ROLE dineflow LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD :'pw';
CREATE DATABASE dineflow OWNER dineflow;
SQL
