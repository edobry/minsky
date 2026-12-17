# Supabase alerts runbook

Operator-side procedures for the Supabase project that backs Minsky
(`yvkkrpyjhoiilmizlnac` — `minsky (dev 2)` in West US Oregon).

## When to use this runbook

- After project creation: provision the standard alert rules.
- After incidents: re-confirm rules survived (Supabase rule storage has had migration glitches in the past).
- When tuning thresholds: track changes here so the runbook reflects current intent, not history.

These rules exist because of a disk-I/O exhaustion failure mode: three concurrent `transcripts ingest --all` runs plus 25 zombie `minsky mcp start` processes cumulatively burned the I/O budget on the Free tier. Goal: 70% threshold fires the operator email _before_ the cliff so we have time to act.

## Standard rule set

| #   | Metric                  | Threshold                                     | Severity | Notes                                                                             |
| --- | ----------------------- | --------------------------------------------- | -------- | --------------------------------------------------------------------------------- |
| 1   | Disk IO budget consumed | 70%                                           | warning  | First chance to act before throttle                                               |
| 2   | Disk IO budget consumed | 90%                                           | critical | Cliff-imminent — page-class signal                                                |
| 3   | Database connections    | **48** (80% of `max_connections=60` on Micro) | warning  | Catch zombie-connection accumulation; raise proportionally if compute is upgraded |
| 4   | Disk space used         | 80%                                           | warning  | Slow-burn, separate from IO                                                       |
| 5   | Egress bandwidth        | tier-dependent                                | warning  | Set to 70% of monthly tier quota                                                  |

> Rules 4 and 5 are extensions of the original two-rule set. Add as project grows.

## Setting up the rules

### Option A: Dashboard (canonical, manual)

1. Open https://supabase.com/dashboard/project/yvkkrpyjhoiilmizlnac/settings/notifications
2. **Add notification rule** → Email channel → metric / threshold / severity per the table above.
3. Save each rule individually.

### Option B: Management API (NOT AVAILABLE — confirmed 2026-04-28)

The public Supabase Management API does not expose notification-rule CRUD. Empirical verification (2026-04-28): all 107 endpoints in `/api/v1/openapi.json` reviewed; zero match `notif` or `alert`. Tested paths `/v1/projects/{ref}/notifications`, `/api/v1/projects/{ref}/notifications`, `/platform/projects/{ref}/notifications` — all 404 or 401. The dashboard's notification rules page uses a separate dashboard-internal API not exposed publicly.

**The only programmatic alternative** is to scrape Supabase's Prometheus-compatible Metrics API (~200 Postgres health metrics) into your own time-series store and configure alerts in Prometheus / Grafana / a custom cockpit panel. This is significantly more work than the dashboard but more flexible. Not built yet.

Practically: **set the rules in the dashboard (Option A above).** Automated provisioning is scoped to Metrics API scraping for self-hosted alerting, since the public API does not expose notification CRUD.

### Operator JSON-source-of-truth for dashboard rules

To keep the dashboard config in this repo as a checkable artifact, the runbook documents the canonical rule set in the table above. After any future dashboard change, paste the rules' JSON (you can copy from the dashboard's network tab) into `docs/supabase-alerts.json` so the source-of-truth lives next to the rest of the operator config.

That file isn't shipped yet — it's a follow-up; for now the table in this doc is the canonical reference.

## Resolving the Management API token (`just supabase-usage`)

The `just supabase-usage` recipe (and any other Management API caller) resolves the Supabase
Personal Access Token in the following precedence (highest wins):

1. **`$SUPABASE_ACCESS_TOKEN` env var** — set in the calling shell, e.g. via
   `export SUPABASE_ACCESS_TOKEN="$(cat "$HOME/Library/Application Support/supabase/access-token")"`.
2. **Minsky config** — `supabase.accessToken` in `~/.config/minsky/config.yaml`, or set via
   `MINSKY_SUPABASE_ACCESS_TOKEN` env var (which routes to the same path).
3. **Error** — neither set.

The minsky-config path is the durable option: set it once, every shell session can run
`just supabase-usage` without re-exporting. The `$SUPABASE_ACCESS_TOKEN` env var still wins
when present, so per-shell overrides remain trivial.

Tokens come from https://supabase.com/dashboard/account/tokens (generate a scoped PAT) or
from the Supabase CLI's auto-managed file (after `supabase login`).

## Verifying after a project restart

The 2026-04-28 incident bounced the instance via Pro upgrade + compute restart. After any restart:

```bash
# 1. Confirm DB accepts connections
just supabase-health

# 2. Confirm rules survived (dashboard check — no public API for this)
#    Open https://supabase.com/dashboard/project/yvkkrpyjhoiilmizlnac/settings/integrations
#    and verify the standard rule set above is present and active.

# 3. Confirm the role-level safety nets are still in place (statement_timeout, idle_in_transaction)
# Run this through the Minsky MCP supabase tool, not via CLI:
#   mcp__supabase__execute_sql query="SELECT rolname, rolconfig FROM pg_roles WHERE rolname = 'postgres';"
#   Expected: statement_timeout=30s
#   mcp__supabase__execute_sql query="SELECT datname, setconfig FROM pg_db_role_setting JOIN pg_database ON pg_database.oid = setdatabase WHERE datname = 'postgres';"
#   Expected: idle_in_transaction_session_timeout=60s
```

If either timeout setting is missing, re-apply via `mcp__supabase__execute_sql`:

```sql
ALTER ROLE postgres SET statement_timeout = '30s';
ALTER DATABASE postgres SET idle_in_transaction_session_timeout = '60s';
```

## Related tasks

- Infrastructure cost awareness (Supabase + Railway) is the parent concern, itself part of cost/limit-aware capacity (AI providers + infra).
- Not handled yet: automated alert-rule provisioning (Metrics API scraping for self-hosted alerting).
- MCP subprocess leak: one of the two contributors that pushed I/O over budget.
- Atomic upsert in `AgentTranscriptIngestService`: the other contributor.

## Related operator docs

- `docs/deploy-minsky-railway.md` — Railway deploy of the MCP server (also pulls from this Supabase project)
- `memory/feedback_railway_config.md` — Railway operational gotchas
- `memory/project_minsky_mcp_deployment.md` — Service IDs and dashboard URLs
