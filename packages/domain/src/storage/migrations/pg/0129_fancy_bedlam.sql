CREATE TABLE "capacity_calibration" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"quota_revision" bigint DEFAULT 0 NOT NULL,
	"promotion_revision" bigint DEFAULT 0 NOT NULL,
	"cutoff_ms" bigint DEFAULT 0 NOT NULL,
	"reserved_at_boot" timestamp with time zone,
	"confirmed_checksum" text,
	"publication" jsonb,
	"latest" jsonb,
	CONSTRAINT "capacity_calibration_one" CHECK ("capacity_calibration"."singleton"),
	CONSTRAINT "capacity_calibration_quota" CHECK ("capacity_calibration"."quota_revision" between 0 and 9007199254740991),
	CONSTRAINT "capacity_calibration_promotion" CHECK ("capacity_calibration"."promotion_revision" between 0 and 9007199254740991),
	CONSTRAINT "capacity_calibration_cutoff" CHECK ("capacity_calibration"."cutoff_ms" between 0 and 8640000000000000),
	CONSTRAINT "capacity_calibration_receipt" CHECK ("capacity_calibration"."confirmed_checksum" is null or ("capacity_calibration"."reserved_at_boot" is not null and "capacity_calibration"."promotion_revision" > 0 and "capacity_calibration"."confirmed_checksum" ~ '^[0-9a-f]{64}$'))
);
--> statement-breakpoint
-- The migration role can have blanket grants on future tables. Close those
-- grants in this transaction, before the table or its first row is visible.
DO $calibration$
DECLARE
  recipient name;
BEGIN
  REVOKE ALL ON TABLE public.capacity_calibration FROM PUBLIC;
  FOR recipient IN
    SELECT DISTINCT r.rolname
    FROM pg_catalog.pg_class AS c
    CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) AS acl
    JOIN pg_catalog.pg_roles AS r ON r.oid = acl.grantee
    WHERE c.oid = 'public.capacity_calibration'::regclass AND acl.grantee <> c.relowner
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.capacity_calibration FROM %I', recipient);
  END LOOP;
END
$calibration$;
--> statement-breakpoint
INSERT INTO public.capacity_calibration (singleton) VALUES (true);
--> statement-breakpoint
-- Serialize quota changes with both publishers. The normal writers take the
-- same lock before resolving identities, including before explicit table locks.
CREATE FUNCTION public.capacity_lock_quota() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM FROM public.capacity_calibration WHERE singleton FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'missing calibration state'; END IF;
END
$$;
--> statement-breakpoint
CREATE FUNCTION public.capacity_begin_quota_write() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM public.capacity_lock_quota();
  IF TG_OP = 'TRUNCATE' AND EXISTS (SELECT FROM public.capacity_quota_history) THEN
    UPDATE public.capacity_calibration SET quota_revision = quota_revision + 1 WHERE singleton;
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER capacity_begin_quota_write
BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.capacity_quota_history
FOR EACH STATEMENT EXECUTE FUNCTION public.capacity_begin_quota_write();
--> statement-breakpoint
-- PostgreSQL calls the UPDATE trigger even for an upsert that affects zero
-- existing rows. Compare both sets so a duplicate leaves the revision intact.
CREATE FUNCTION public.capacity_finish_quota_write() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NOT EXISTS (
      SELECT FROM old_quota AS o FULL JOIN changed_quota AS n USING (id)
      WHERE o IS DISTINCT FROM n
    ) THEN RETURN NULL; END IF;
  ELSIF NOT EXISTS (SELECT FROM changed_quota) THEN
    RETURN NULL;
  END IF;
  UPDATE public.capacity_calibration SET quota_revision = quota_revision + 1 WHERE singleton;
  IF NOT FOUND THEN RAISE EXCEPTION 'missing calibration state'; END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER capacity_insert_quota AFTER INSERT ON public.capacity_quota_history
REFERENCING NEW TABLE AS changed_quota
FOR EACH STATEMENT EXECUTE FUNCTION public.capacity_finish_quota_write();
--> statement-breakpoint
CREATE TRIGGER capacity_update_quota AFTER UPDATE ON public.capacity_quota_history
REFERENCING OLD TABLE AS old_quota NEW TABLE AS changed_quota
FOR EACH STATEMENT EXECUTE FUNCTION public.capacity_finish_quota_write();
--> statement-breakpoint
CREATE TRIGGER capacity_delete_quota AFTER DELETE ON public.capacity_quota_history
REFERENCING OLD TABLE AS changed_quota
FOR EACH STATEMENT EXECUTE FUNCTION public.capacity_finish_quota_write();
--> statement-breakpoint
-- Both revisions are constrained to safe integers. Use numeric JS values
-- without changing the application's bigint parser or the stored columns.
CREATE FUNCTION public.capacity_calibration_snapshot()
RETURNS TABLE (quota float8, revision float8, cutoff float8,
               checksum text, publication jsonb, latest jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT quota_revision::float8, promotion_revision::float8, cutoff_ms::float8,
         CASE WHEN reserved_at_boot = pg_postmaster_start_time() THEN confirmed_checksum END,
         c.publication, c.latest
  FROM public.capacity_calibration AS c WHERE singleton
$$;
--> statement-breakpoint
CREATE FUNCTION public.capacity_advance_cutoff(next_cutoff bigint) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM public.capacity_lock_quota();
  IF next_cutoff IS NULL OR next_cutoff <= 0 OR
     next_cutoff > extract(epoch FROM clock_timestamp()) * 1000 OR
     EXISTS (SELECT FROM public.capacity_calibration WHERE cutoff_ms > next_cutoff)
  THEN RAISE EXCEPTION 'invalid calibration cutoff'; END IF;
  UPDATE public.capacity_calibration SET cutoff_ms = next_cutoff
    WHERE singleton AND cutoff_ms < next_cutoff;
END
$$;
--> statement-breakpoint
-- Only the private history owner knows the independent high water mark.
-- After a restore, advance beyond both histories before publishing again.
CREATE FUNCTION public.capacity_reserve_promotion(expected bigint, private_floor bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  reserved bigint;
BEGIN
  PERFORM public.capacity_lock_quota();
  UPDATE public.capacity_calibration
    SET promotion_revision = greatest(promotion_revision, private_floor) + 1,
        reserved_at_boot = pg_postmaster_start_time(), confirmed_checksum = NULL
    WHERE singleton AND promotion_revision = expected AND private_floor >= 0
    RETURNING promotion_revision INTO STRICT reserved;
  RETURN reserved;
END
$$;
--> statement-breakpoint
CREATE FUNCTION public.capacity_confirm_promotion(reserved bigint, digest text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM public.capacity_lock_quota();
  UPDATE public.capacity_calibration SET confirmed_checksum = digest
    WHERE singleton AND promotion_revision = reserved AND confirmed_checksum IS NULL
      AND reserved_at_boot = pg_postmaster_start_time() AND digest IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'unconfirmed promotion reservation'; END IF;
END
$$;
--> statement-breakpoint
-- Check these values again inside each conditional update. Comparing jsonb
-- also rejects extra token fields and text in place of a numeric revision.
CREATE FUNCTION public.capacity_inputs_match(
  c public.capacity_calibration, input_token jsonb, digest text
) RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT c.reserved_at_boot = pg_postmaster_start_time()
     AND c.confirmed_checksum = digest
     AND c.cutoff_ms > 0
     AND c.cutoff_ms <= extract(epoch FROM statement_timestamp()) * 1000
     AND input_token = jsonb_build_object(
       'quotaRevision', c.quota_revision,
       'promotionRevision', c.promotion_revision,
       'cutoffMs', c.cutoff_ms)
$$;
--> statement-breakpoint
-- The private owner confirmed a digest of the portable JSON bytes. Bind
-- exactly those bytes to this projection after JSON storage reorders keys.
CREATE FUNCTION public.capacity_store_projection(candidate jsonb, portable text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  body jsonb := candidate->'projection';
  digest text := encode(sha256(convert_to(portable, 'UTF8')), 'hex');
BEGIN
  PERFORM public.capacity_lock_quota();
  UPDATE public.capacity_calibration AS c SET publication = candidate
    WHERE c.singleton AND public.capacity_inputs_match(c, candidate->'token', digest)
      AND candidate = jsonb_build_object('token', candidate->'token', 'projection', body)
      AND body->>'checksum' = digest
      AND body - 'checksum' = portable::jsonb
      AND body - ARRAY['version','windows','marks','checksum'] = '{}'::jsonb
      AND body->'version' = '1'::jsonb
      AND jsonb_typeof(body->'windows') = 'array' AND jsonb_typeof(body->'marks') = 'array'
      AND c.publication->'token' IS DISTINCT FROM candidate->'token'
      AND (c.latest IS NULL OR c.latest#>'{token,promotionRevision}' <> candidate#>'{token,promotionRevision}'
           OR c.latest->>'checksum' = digest);
  RETURN FOUND;
END
$$;
--> statement-breakpoint
-- Only a matching portable projection can support a new aggregate. Keep
-- prior reports for comparison, including after a newer cutoff is selected.
CREATE FUNCTION public.capacity_store_calibration(candidate jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  report jsonb := candidate->'report';
BEGIN
  PERFORM public.capacity_lock_quota();
  UPDATE public.capacity_calibration AS c SET latest = candidate
    WHERE c.singleton AND public.capacity_inputs_match(c, candidate->'token', candidate->>'checksum')
      AND c.publication->'token' = candidate->'token'
      AND c.publication#>>'{projection,checksum}' = c.confirmed_checksum
      AND candidate - ARRAY['token','checksum','report'] = '{}'::jsonb
      AND report @> '{"reportVersion":1,"policyVersion":"quota-v1","silent":true,
                       "criteria":"provisional","promotional":{"status":"applied"},
                       "bursts":{"policyVersion":"burst-v1","activation":false,"silent":true}}'
      AND report->'cutoffMs' = to_jsonb(c.cutoff_ms)
      AND report#>'{bursts,cutoffMs}' = to_jsonb(c.cutoff_ms)
      AND report->'fromMs' = to_jsonb(greatest(0,c.cutoff_ms - 31536000000))
      AND report->>'rows' ~ '^[0-9]{1,7}$' AND (report->>'rows')::int <= 2500000
      AND jsonb_typeof(report->'groups') = 'array' AND jsonb_typeof(report#>'{bursts,groups}') = 'array'
      AND c.latest->'token' IS DISTINCT FROM candidate->'token';
  RETURN FOUND;
END
$$;
--> statement-breakpoint
-- PostgreSQL gives PUBLIC execute by default. Also remove any grants
-- inherited from the migration role's defaults in this same transaction.
DO $calibration$
DECLARE
  entry record;
BEGIN
  FOR entry IN
    SELECT DISTINCT p.oid::regprocedure AS routine, acl.grantee
    FROM pg_catalog.pg_proc AS p
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))
    ) AS acl
    WHERE p.oid = ANY (ARRAY[
      'public.capacity_lock_quota()'::regprocedure,
      'public.capacity_begin_quota_write()'::regprocedure,
      'public.capacity_finish_quota_write()'::regprocedure,
      'public.capacity_calibration_snapshot()'::regprocedure,
      'public.capacity_advance_cutoff(bigint)'::regprocedure,
      'public.capacity_reserve_promotion(bigint,bigint)'::regprocedure,
      'public.capacity_confirm_promotion(bigint,text)'::regprocedure,
      'public.capacity_inputs_match(public.capacity_calibration,jsonb,text)'::regprocedure,
      'public.capacity_store_projection(jsonb,text)'::regprocedure,
      'public.capacity_store_calibration(jsonb)'::regprocedure
    ]) AND acl.grantee <> p.proowner
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM %s', entry.routine,
      CASE WHEN entry.grantee = 0 THEN 'PUBLIC' ELSE entry.grantee::regrole::text END);
  END LOOP;
END
$calibration$;
--> statement-breakpoint
-- Existing writers need the lock as soon as the migration commits.
-- No login gains rights on the calibration table.
DO $writers$
DECLARE
  writer name;
BEGIN
  FOR writer IN SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname IN ('minsky_cli', 'minsky_mcp', 'minsky_cockpit', 'minsky_native_ops')
      AND pg_catalog.has_table_privilege(oid, 'public.capacity_quota_history', 'INSERT,UPDATE')
  LOOP
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.capacity_lock_quota() TO %I', writer);
  END LOOP;
END
$writers$;
