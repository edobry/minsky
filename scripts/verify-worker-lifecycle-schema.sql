-- Run with psql -X -f scripts/verify-worker-lifecycle-schema.sql against a migrated test DB.
-- The copy inherits indexes and defaults but has no user rows. All writes are local to this
-- transaction, including when psql exits early on a failed assertion.
\set ON_ERROR_STOP on
\set QUIET on
\pset format unaligned
\pset tuples_only on

BEGIN;
SET LOCAL lock_timeout = '1s';
CREATE TEMP TABLE worker_attempt_probe (
    LIKE public.subagent_invocations INCLUDING DEFAULTS INCLUDING INDEXES
) ON COMMIT DROP;

INSERT INTO pg_temp.worker_attempt_probe (task_id, agent_type, started_at, outcome)
VALUES ('test#1', 'worker', now(), 'pending'), ('test#2', 'worker', now(), 'no-workspace');

INSERT INTO pg_temp.worker_attempt_probe
    (task_id, agent_type, started_at, outcome, runtime_provider, runtime_attempt_id,
     runtime_state, runtime_observed_at, ended_at)
VALUES
    ('test#3', 'worker', now(), 'stopped-unclassified', 'codex', 'run', 'stopped', now(), now()),
    ('test#4', 'worker', now(), 'pending', 'antigravity', 'run', 'running', now(), NULL);

DO $probe$
BEGIN
    IF (SELECT count(*) FROM pg_temp.worker_attempt_probe
        WHERE runtime_provider IS NULL AND runtime_attempt_id IS NULL AND runtime_state IS NULL
          AND runtime_observed_at IS NULL AND prepared_at IS NULL) <> 2 THEN
        RAISE EXCEPTION 'A legacy insert manufactured runtime state';
    END IF;

    INSERT INTO pg_temp.worker_attempt_probe
        (task_id, agent_type, started_at, outcome, runtime_provider, runtime_attempt_id)
    VALUES ('test#5', 'worker', now(), 'pending', 'codex', 'run')
    ON CONFLICT (runtime_provider, runtime_attempt_id) DO NOTHING;
    IF FOUND THEN
        RAISE EXCEPTION 'Duplicate provider attempt was accepted';
    END IF;
END
$probe$;

SELECT json_build_object('legacy', count(*) FILTER (WHERE runtime_provider IS NULL),
                         'distinctProviders', count(DISTINCT runtime_provider),
                         'duplicateIgnored', count(*) = 4)
FROM pg_temp.worker_attempt_probe;
ROLLBACK;
