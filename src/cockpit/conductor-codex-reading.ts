/** Private Codex limits for the signed-in host. No provider call or request-selected identity. */
import { constants, type Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import postgres from "postgres";
import { z } from "zod";
import { UUID_SHAPE } from "@minsky/domain/capacity/collector";
import { configuredUrl, localHistoryOptions } from "@minsky/domain/capacity/local-history-store";
import { ASSESSMENT_HORIZON_MS } from "@minsky/domain/capacity/provider-assessment";
import type { ConductorUnavailableReason } from "./conductor-claude-reading";

const MAX_BYTES = 64 * 1024;
const MAX_TIME = 8_640_000_000_000_000;
const CODEX = "codex";
const DB_TIMEOUT_SECONDS = 5;
const binding = z.object({
  auth_mode: z.literal("chatgpt"),
  tokens: z.object({ account_id: z.string().regex(UUID_SHAPE) }),
});

export function signedInAccount(input: unknown): string | null {
  const parsed = binding.safeParse(input);
  return parsed.success ? parsed.data.tokens.account_id : null;
}

export function safeMetadata(
  file: Pick<Stats, "uid" | "mode" | "nlink" | "size" | "isFile">,
  uid: number
) {
  return (
    file.isFile() &&
    file.uid === uid &&
    file.nlink === 1 &&
    (file.mode & 0o077) === 0 &&
    file.size > 0 &&
    file.size <= MAX_BYTES
  );
}

// A file may remain after switching to a different credential store.
export function supportsFileAccount(config: Record<string, unknown>, account: string) {
  const {
    cli_auth_credentials_store: store,
    forced_login_method: method,
    forced_chatgpt_workspace_id: workspace,
  } = config;
  return (
    (store === undefined || store === "file") &&
    (method === undefined || method === "chatgpt") &&
    (workspace === undefined || workspace === account)
  );
}

async function matchesConfig(root: string, uid: number, account: string) {
  const config = await open(
    join(root, "config.toml"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  ).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (!config) return true;
  try {
    const info = await config.stat();
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o022) !== 0 || info.size > MAX_BYTES)
      return false;
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await config.read(bytes);
    return (
      bytesRead === info.size &&
      supportsFileAccount({ ...Bun.TOML.parse(bytes.toString("utf8", 0, bytesRead)) }, account)
    );
  } finally {
    await config.close();
  }
}

// Only the native account key leaves this function. Never log parser errors or file contents.
async function localAccount() {
  const uid = process.getuid?.();
  const root = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  if (uid === undefined || !isAbsolute(root)) return null;
  try {
    const dir = await lstat(root);
    if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o022) !== 0) return null;
    const file = await open(
      join(root, "auth.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const info = await file.stat();
      if (!safeMetadata(info, uid)) return null;
      const bytes = Buffer.alloc(info.size + 1);
      const { bytesRead } = await file.read(bytes);
      if (bytesRead !== info.size) return null;
      const key = signedInAccount(JSON.parse(bytes.toString("utf8", 0, bytesRead)));
      return key && (await matchesConfig(root, uid, key)) ? key : null;
    } finally {
      await file.close();
    }
  } catch {
    // intentional-swallow: missing, rotating and malformed sign-in data disclose no details.
    return null;
  }
}

async function latestCodexRows(account: string) {
  const sql = postgres({
    ...localHistoryOptions(await configuredUrl()),
    max: 1,
    connect_timeout: DB_TIMEOUT_SECONDS,
    connection: {
      default_transaction_read_only: true,
      statement_timeout: DB_TIMEOUT_SECONDS * 1000,
    },
    onnotice: () => {},
  });
  try {
    // Select the newest instant ONCE across all durations. Never carry a five-hour
    // balance forward into a newer weekly-only sample. Ties across conversations,
    // subscriptions or plan changes are ambiguous even if percentages agree.
    return await sql`
      with latest as (
        select h.subscription_id,h.native_session_id,h.plan_type,h.observed_at_ms,
               h.duration_minutes,h.used_percent,h.reset_at_ms
        from public.capacity_accounts a
        join public.capacity_subscriptions s on s.account_id=a.id and s.provider=a.provider
        join public.capacity_quota_history h on h.subscription_id=s.id and h.provider=s.provider
        where a.provider='openai' and a.native_id=${account}::uuid
          and h.source='codex-session-log' and h.limit_id='codex' and h.scope='none'
        order by h.observed_at_ms desc fetch first 1 row with ties
      )
      select duration_minutes::float8 as "durationMinutes", used_percent as "usedPercent",
             observed_at_ms::float8 as "observedAt",reset_at_ms::float8 as "resetAt",
             (select count(distinct (subscription_id,native_session_id,plan_type))=1
                and bool_and(native_session_id is not null) from latest) as coherent
      from latest order by duration_minutes limit 17`;
  } finally {
    await sql.end({ timeout: DB_TIMEOUT_SECONDS });
  }
}

const instant = z.int().positive().max(MAX_TIME);
const sample = z
  .array(
    z.object({
      durationMinutes: z.int().positive(),
      usedPercent: z.number().min(0).max(100),
      observedAt: instant,
      resetAt: instant.nullable(),
      coherent: z.literal(true),
    })
  )
  .min(1)
  .max(16);

interface Source {
  account: () => Promise<string | null>;
  latest: (key: string) => Promise<readonly unknown[]>;
  now: () => number;
}

function unavailable(reason: ConductorUnavailableReason) {
  return { status: "unavailable" as const, reason };
}

export async function readCodexReading({ account, latest, now }: Source) {
  try {
    const key = await account();
    if (!key) return unavailable("not-signed-in");
    const rows = await latest(key);
    if ((await account()) !== key) return unavailable("not-signed-in");
    if (!rows.length) return unavailable("no-reading");
    const parsed = sample.safeParse(rows);
    const assessedAt = now();
    if (!parsed.success) return unavailable("unavailable");
    const windows = parsed.data;
    if (
      new Set(windows.map((w) => w.durationMinutes)).size !== windows.length ||
      windows.some((w) => w.observedAt > assessedAt || w.observedAt !== windows[0]?.observedAt)
    ) {
      return unavailable("unavailable");
    }
    const observations = windows.map(({ durationMinutes, usedPercent, observedAt, resetAt }) => {
      const expiresAt = Math.min(observedAt + ASSESSMENT_HORIZON_MS, resetAt ?? MAX_TIME);
      return {
        allowance: { limitId: CODEX, scope: "none", durationMinutes },
        usedPercent,
        headroomPercent: 100 - usedPercent,
        observedAt,
        expiresAt,
        resetAt,
        freshness: assessedAt < expiresAt ? "fresh" : "stale",
        availability: "answered",
        applicability: "applies",
        reported: true,
        demandPercentPoints: null,
        gaps: ["missing-demand"],
      };
    });
    return {
      status: "ok" as const,
      reading: {
        kind: "assessment",
        provider: "openai",
        assessedAt,
        collection: { status: "collected" },
        observations,
      },
    };
  } catch {
    // intentional-swallow: database and file diagnostics can include private connection information.
    return unavailable("unavailable");
  }
}

export const liveCodexReading = () =>
  readCodexReading({
    account: localAccount,
    latest: latestCodexRows,
    now: Date.now,
  });
