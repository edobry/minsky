-- One login for each program that uses the minsky database, with only the rights it needs.
--
-- Run as postgres on the local socket, after both schemas were restored:
--   psql -X -U postgres -d minsky -v ON_ERROR_STOP=1 -f logins.sql
-- Run it again whenever this file changes. It sets every login back to exactly the
-- rights below. It never sets or changes a password: the install command does that.
--
-- | Login                                  | Program                         | Rights                                      |
-- | -------------------------------------- | ------------------------------- | ------------------------------------------- |
-- | minsky_cli                             | command line, hooks, scripts    | all data, except sign-in data               |
-- | minsky_mcp                             | Minsky server                   | the same, plus its own OAuth tables         |
-- | minsky_cockpit                         | Cockpit                         | the same, plus passkeys and browser sign-ins |
-- | minsky_native_ops                      | Ops on the Mac                  | reads the same, writes what its jobs change |
-- | minsky_ops                             | Ops in Minikube                 | reads what its two jobs need, files tasks   |
-- | minsky_native_reviewer, minsky_reviewer | Reviewer on the Mac, in Minikube | its own tables, and the shared ones it uses |
-- | minsky_migrate                         | persistence migrate             | owns every table, so it can change them     |
-- | minsky_backup                          | physical backup                 | replication and server settings, no table   |
--
-- The tray has no login: it only starts the services, each with the service's own login.
-- No login is a superuser, and only minsky_migrate can create or change a table.
-- pg_hba.conf admits members of minsky_clients, and minsky_backup for replication.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $$
DECLARE
  item record;
  stranger text;
BEGIN
  IF current_database() <> 'minsky' OR session_user <> 'postgres' OR current_user <> 'postgres'
     OR pg_is_in_recovery()
     OR current_setting('server_version_num')::int NOT BETWEEN 170000 AND 179999
     OR to_regclass('drizzle.__drizzle_migrations') IS NULL
     OR to_regclass('drizzle.__drizzle_migrations_reviewer') IS NULL
     OR NOT EXISTS (SELECT FROM pg_extension WHERE extname = 'vector')
  THEN RAISE EXCEPTION 'this is not a restored minsky database on PostgreSQL 17'; END IF;

  -- The names are fixed, so an existing role is brought back to the intended attributes.
  FOR item IN
    SELECT name, attributes FROM (VALUES
      ('minsky_clients',         'NOLOGIN NOREPLICATION'),
      ('minsky_cli',             'LOGIN NOREPLICATION'),
      ('minsky_mcp',             'LOGIN NOREPLICATION'),
      ('minsky_cockpit',         'LOGIN NOREPLICATION'),
      ('minsky_native_ops',      'LOGIN NOREPLICATION'),
      ('minsky_ops',             'LOGIN NOREPLICATION'),
      ('minsky_native_reviewer', 'LOGIN NOREPLICATION'),
      ('minsky_reviewer',        'LOGIN NOREPLICATION'),
      ('minsky_migrate',         'LOGIN NOREPLICATION'),
      ('minsky_backup',          'LOGIN REPLICATION')
    ) AS wanted(name, attributes)
  LOOP
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = item.name) THEN
      EXECUTE format('CREATE ROLE %I', item.name);
    END IF;
    EXECUTE format('ALTER ROLE %I %s NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS',
      item.name, item.attributes);
    IF item.name NOT IN ('minsky_clients', 'minsky_backup')
       AND NOT pg_has_role(item.name, 'minsky_clients', 'MEMBER') THEN
      EXECUTE format('GRANT minsky_clients TO %I', item.name);
    END IF;
  END LOOP;

  -- WAL-G reads the server's settings before it starts a backup.
  IF NOT pg_has_role('minsky_backup', 'pg_read_all_settings', 'MEMBER') THEN
    GRANT pg_read_all_settings TO minsky_backup;
  END IF;

  -- pg_hba.conf trusts membership in minsky_clients, so nobody else may have it. And none
  -- of these logins may borrow the rights of another role, with the one exception above.
  SELECT string_agg(format('%s in %s', member::regrole, roleid::regrole), ', ') INTO stranger
  FROM pg_auth_members
  WHERE (member::regrole::text LIKE 'minsky\_%' OR roleid::regrole::text LIKE 'minsky\_%')
    AND (roleid::regrole::text, member::regrole::text) NOT IN (
      ('pg_read_all_settings', 'minsky_backup'),
      ('minsky_clients', 'minsky_cli'), ('minsky_clients', 'minsky_mcp'),
      ('minsky_clients', 'minsky_cockpit'), ('minsky_clients', 'minsky_native_ops'),
      ('minsky_clients', 'minsky_ops'), ('minsky_clients', 'minsky_native_reviewer'),
      ('minsky_clients', 'minsky_reviewer'), ('minsky_clients', 'minsky_migrate'));
  IF stranger IS NOT NULL THEN
    RAISE EXCEPTION 'unexpected role membership: %', stranger;
  END IF;

  -- With row security on and no policy, these logins would read empty tables without any
  -- error. Minsky has no policies, but a hosted database can have it switched on.
  FOR item IN
    SELECT format('ALTER TABLE %I.%I DISABLE ROW LEVEL SECURITY', n.nspname, c.relname) AS command
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'drizzle') AND c.relrowsecurity
  LOOP
    EXECUTE item.command;
  END LOOP;

  -- Changing a table takes its owner. Extension objects stay with postgres, and a
  -- sequence that belongs to a column follows its table.
  FOR item IN
    SELECT format('ALTER %s %I.%I OWNER TO minsky_migrate',
      CASE c.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW'
        WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END, n.nspname, c.relname) AS command
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'drizzle') AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
      AND c.relowner <> 'minsky_migrate'::regrole
      AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_class'::regclass
        AND d.objid = c.oid AND (d.deptype = 'e' OR (c.relkind = 'S' AND d.deptype IN ('a', 'i'))))
    UNION ALL
    SELECT format('ALTER TYPE %I.%I OWNER TO minsky_migrate', n.nspname, t.typname)
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname IN ('public', 'drizzle') AND t.typtype IN ('e', 'd')
      AND t.typowner <> 'minsky_migrate'::regrole
      AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_type'::regclass
        AND d.objid = t.oid AND d.deptype = 'e')
    UNION ALL
    SELECT format('ALTER ROUTINE %s OWNER TO minsky_migrate', p.oid::regprocedure)
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname IN ('public', 'drizzle') AND p.proowner <> 'minsky_migrate'::regrole
      AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass
        AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE item.command;
  END LOOP;
END $$;

-- The plan readings of the last six hours, without account, session or subscription.
-- The Reviewer reads this instead of the capacity tables.
CREATE OR REPLACE VIEW public.recent_plan_readings AS
SELECT md5('minsky-plan:' || subscription_id::text) AS subscription_key,
  provider, limit_id, scope, duration_minutes,
  observed_at_ms, received_at_ms, used_percent, reset_at_ms
FROM public.capacity_quota_history
WHERE subscription_id IS NOT NULL
  AND observed_at_ms >= (extract(epoch FROM now()) * 1000)::bigint - 6 * 3600 * 1000;
ALTER VIEW public.recent_plan_readings OWNER TO minsky_migrate;

-- Ops in Minikube files tasks and must not change one. A task's text is written with ON
-- CONFLICT DO UPDATE (minskyTaskBackend.ts), and for that Postgres asks for UPDATE even when
-- there is no conflict. So minsky_ops gets the right below, and this trigger refuses every
-- row that it would really change.
CREATE OR REPLACE FUNCTION public.refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% may not change a row of %', current_user, TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END $$;
ALTER FUNCTION public.refuse_change() OWNER TO minsky_migrate;
CREATE OR REPLACE TRIGGER refuse_change_by_ops BEFORE UPDATE ON public.task_specs
  FOR EACH ROW WHEN (current_user = 'minsky_ops') EXECUTE FUNCTION public.refuse_change();

-- Start from nothing, so that a right that was removed here is also gone there.
DO $$
DECLARE
  logins constant text := 'minsky_cli, minsky_mcp, minsky_cockpit, minsky_native_ops, minsky_ops, '
    'minsky_native_reviewer, minsky_reviewer, minsky_backup';
  everyone constant text := 'PUBLIC, minsky_clients, ' || logins;
  kind text;
BEGIN
  EXECUTE format('REVOKE ALL ON DATABASE minsky FROM minsky_migrate, %s', everyone);
  EXECUTE format('REVOKE ALL ON SCHEMA public, drizzle FROM %s', everyone);
  FOREACH kind IN ARRAY ARRAY['TABLES', 'SEQUENCES'] LOOP
    EXECUTE format('REVOKE ALL ON ALL %s IN SCHEMA public, drizzle FROM %s', kind, everyone);
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE minsky_migrate IN SCHEMA public '
      'REVOKE ALL ON %s FROM %s', kind, everyone);
  END LOOP;
END $$;

GRANT CONNECT ON DATABASE minsky TO minsky_clients;
GRANT USAGE ON SCHEMA public, drizzle TO minsky_clients;
-- Every program compares the applied migrations with its own when it starts.
GRANT SELECT ON drizzle.__drizzle_migrations, drizzle.__drizzle_migrations_reviewer
  TO minsky_clients;

-- drizzle runs CREATE SCHEMA IF NOT EXISTS, which needs CREATE on the database even
-- when the schema is there.
GRANT CREATE ON DATABASE minsky TO minsky_migrate;
GRANT CREATE ON SCHEMA public, drizzle TO minsky_migrate;

-- The command line, the Minsky server and Cockpit run any Minsky command.
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public
  TO minsky_cli, minsky_mcp, minsky_cockpit;
-- Rows are deleted from these tables only. The others keep their history.
GRANT DELETE ON
  public.agent_tool_call_projection, public.agent_transcript_turns,
  public.guard_event_fire_log_rollup, public.knowledge_embeddings, public.memories,
  public.memories_embeddings, public.pr_watches, public.presence_claims,
  public.rules_embeddings, public.sessions, public.task_relationships, public.task_specs,
  public.tasks, public.tasks_embeddings, public.telegram_channel_topics,
  public.tool_embeddings, public.wake_pending, public.work_package_members
  TO minsky_cli, minsky_mcp, minsky_cockpit;
-- One table more. A database that was created fresh does not have it.
DO $$
BEGIN
  IF to_regclass('public.principal_corpus_embeddings') IS NOT NULL THEN
    GRANT DELETE ON public.principal_corpus_embeddings TO minsky_cli, minsky_mcp, minsky_cockpit;
  END IF;
END $$;

-- Ops on the Mac reads everything and writes what its jobs change.
GRANT SELECT ON ALL TABLES IN SCHEMA public TO minsky_native_ops;
GRANT INSERT, UPDATE ON
  public.asks, public.capacity_account_aliases, public.capacity_accounts,
  public.capacity_claude_consumption, public.capacity_quota_history, public.capacity_sessions,
  public.capacity_subscriptions, public.engprod_miner_runs, public.engprod_proposal_ledger,
  public.pointings, public.system_events, public.task_relationships, public.task_specs,
  public.tasks, public.tasks_embeddings, public.wake_pending, public.work_package_transfers
  TO minsky_native_ops;

-- Sign-in data belongs to the one program that checks it.
REVOKE ALL ON public.oauth_access_tokens, public.oauth_authorization_codes,
  public.oauth_clients, public.oauth_refresh_tokens
  FROM minsky_cli, minsky_cockpit, minsky_native_ops;
GRANT DELETE ON public.oauth_access_tokens, public.oauth_authorization_codes,
  public.oauth_clients, public.oauth_refresh_tokens TO minsky_mcp;
REVOKE ALL ON public.cockpit_auth_sessions, public.cockpit_passkeys
  FROM minsky_cli, minsky_mcp, minsky_native_ops;
GRANT DELETE ON public.cockpit_auth_sessions TO minsky_cockpit;

-- Only the Reviewer writes its records. A view is never written.
REVOKE INSERT, UPDATE ON
  public.review_timing, public.reviewer_convergence_metrics, public.reviewer_findings,
  public.reviewer_inflight_reviews, public.reviewer_submission_failures,
  public.reviewer_webhook_events, public.capacity_resolved_quota_history,
  public.recent_plan_readings
  FROM minsky_cli, minsky_mcp, minsky_cockpit;
GRANT SELECT, INSERT ON public.review_timing, public.reviewer_convergence_metrics
  TO minsky_reviewer, minsky_native_reviewer;
GRANT SELECT, INSERT, UPDATE ON public.reviewer_findings
  TO minsky_reviewer, minsky_native_reviewer;
-- Older restores can predate the Reviewer evidence migration.
DO $$
BEGIN
  IF to_regclass('public.reviewer_pass_evidence') IS NOT NULL THEN
    REVOKE INSERT, UPDATE, DELETE ON public.reviewer_pass_evidence
      FROM minsky_cli, minsky_mcp, minsky_cockpit, minsky_native_ops;
    REVOKE DELETE ON public.reviewer_pass_evidence FROM minsky_reviewer, minsky_native_reviewer;
    GRANT SELECT, INSERT, UPDATE ON public.reviewer_pass_evidence
      TO minsky_reviewer, minsky_native_reviewer;
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.reviewer_inflight_reviews, public.reviewer_submission_failures,
  public.reviewer_webhook_events
  TO minsky_reviewer, minsky_native_reviewer;

-- The Reviewer also reads the task, session, memory or question that a change names,
-- marks merged work as done, and answers waiting questions and pull request watches.
GRANT SELECT ON
  public.asks, public.memories, public.minsky_session_links, public.pr_watches,
  public.presence_claims, public.projects, public.provenance, public.recent_plan_readings,
  public.sessions, public.task_relationships, public.task_specs, public.tasks,
  public.wake_pending
  TO minsky_reviewer, minsky_native_reviewer;
GRANT UPDATE ON public.asks, public.pr_watches, public.sessions, public.tasks
  TO minsky_reviewer, minsky_native_reviewer;
GRANT INSERT ON public.asks, public.system_events, public.wake_pending
  TO minsky_reviewer, minsky_native_reviewer;
-- A message to Eugene's phone goes to the task's topic, and a topic that is gone is dropped.
GRANT SELECT, DELETE ON public.telegram_channel_topics TO minsky_reviewer, minsky_native_reviewer;
-- A watch that fires once is deleted before its message is sent.
GRANT DELETE ON public.pr_watches TO minsky_reviewer, minsky_native_reviewer;
-- Only on the Mac does the Reviewer remove a merged workspace, with its record and claims.
GRANT DELETE ON public.sessions, public.presence_claims TO minsky_native_reviewer;

-- The two jobs of Ops in Minikube. package-lifecycle only plans (PACKAGE_LIFECYCLE_EXECUTE
-- =false), so it reads. table-writes reads the statistics, which every login may, and the
-- open tasks, and files one: a row in tasks and one in task_specs, with an id that no
-- deleted task had. The UPDATE is stopped by the trigger above.
GRANT SELECT ON public.deleted_task_ids, public.presence_claims, public.projects,
  public.task_specs, public.tasks, public.work_package_members
  TO minsky_ops;
GRANT INSERT ON public.task_specs, public.tasks TO minsky_ops;
GRANT UPDATE ON public.task_specs TO minsky_ops;

-- A table that a later migration creates works at once for the programs on the Mac and
-- the Reviewer. The next run of this file narrows its rights to the lists above.
ALTER DEFAULT PRIVILEGES FOR ROLE minsky_migrate IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO minsky_cli, minsky_mcp, minsky_cockpit,
  minsky_native_ops, minsky_reviewer, minsky_native_reviewer;
-- Adding a row to a table with a serial column also takes its sequence. A sequence holds
-- nothing but a counter, so the right goes to every program that adds rows.
ALTER DEFAULT PRIVILEGES FOR ROLE minsky_migrate IN SCHEMA public
  GRANT USAGE ON SEQUENCES TO minsky_cli, minsky_mcp, minsky_cockpit,
  minsky_native_ops, minsky_reviewer, minsky_native_reviewer;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO minsky_cli, minsky_mcp, minsky_cockpit,
  minsky_native_ops, minsky_reviewer, minsky_native_reviewer;
-- On either installation order the calibration state remains private.
-- The general table grants above would otherwise reopen it on every run.
DO $calibration$
BEGIN
  IF to_regclass('public.capacity_calibration') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.capacity_calibration FROM PUBLIC, minsky_clients,
      minsky_cli, minsky_mcp, minsky_cockpit, minsky_native_ops, minsky_ops,
      minsky_native_reviewer, minsky_reviewer, minsky_backup;
  END IF;
  IF to_regprocedure('public.capacity_lock_quota()') IS NOT NULL THEN
    -- Migrations run before this script on a fresh cluster, so writer roles do not
    -- yet hold quota-history rights when migration 0129 grants the lock function.
    GRANT EXECUTE ON FUNCTION public.capacity_lock_quota() TO
      minsky_cli, minsky_mcp, minsky_cockpit, minsky_native_ops;
  END IF;
END
$calibration$;
COMMIT;
