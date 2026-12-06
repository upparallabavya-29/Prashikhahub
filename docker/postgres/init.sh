#!/bin/sh
# One database and login per service; no login can connect to another's database.
set -eu
for service in registration exam evaluation cards public notifications; do
  psql -v ON_ERROR_STOP=1 -v name="$service" -v db="${service}_db" -v pass="$SERVICE_DB_PASSWORD" \
    --username "$POSTGRES_USER" --dbname postgres <<'SQL'
CREATE ROLE :"name" LOGIN PASSWORD :'pass';
CREATE DATABASE :"db" OWNER :"name";
REVOKE CONNECT ON DATABASE :"db" FROM PUBLIC;
SQL
done
