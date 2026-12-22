-- Operator-only provisioning for a protected minsky database (PostgreSQL 17).
-- Run once as the postgres superuser on the local socket, never through a client login:
--   psql -X -U postgres -d minsky -v ON_ERROR_STOP=1 -f protected.sql
-- The login event trigger refuses every minsky_clients member whose effective
-- synchronous_commit is not on, whether the value came from a startup option, a
-- role setting or a database setting. The local postgres operator retains maintenance access.
-- Recovery if the guard itself must be removed: connect as postgres with
--   PGOPTIONS='-c event_triggers=off'  then  DROP EVENT TRIGGER minsky_login_guard;
-- The function body is pinned by SHA-256 in the readiness check; edit both together.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
DO $$
BEGIN
  IF current_database() <> 'minsky' OR session_user <> 'postgres'
     OR current_user <> 'postgres' OR current_setting('server_version_num')::int NOT BETWEEN 170000 AND 179999
     OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname='minsky_clients' AND NOT rolcanlogin)
  THEN RAISE EXCEPTION 'unexpected provisioning target'; END IF;
END $$;
CREATE SCHEMA minsky_guard AUTHORIZATION postgres;
REVOKE ALL ON SCHEMA minsky_guard FROM PUBLIC;
CREATE FUNCTION minsky_guard.login_guard() RETURNS event_trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $guard$
BEGIN
  IF session_user <> 'postgres' AND pg_has_role(session_user, 'minsky_clients', 'member')
     AND (current_setting('synchronous_commit') <> 'on' OR pg_is_in_recovery()) THEN
    RAISE EXCEPTION 'minsky login refused' USING ERRCODE = '28000';
  END IF;
END;
$guard$;
ALTER FUNCTION minsky_guard.login_guard() OWNER TO postgres;
REVOKE ALL ON FUNCTION minsky_guard.login_guard() FROM PUBLIC;
CREATE EVENT TRIGGER minsky_login_guard ON login EXECUTE FUNCTION minsky_guard.login_guard();
ALTER EVENT TRIGGER minsky_login_guard ENABLE ALWAYS;
ALTER DATABASE minsky SET synchronous_commit = on;
COMMIT;
