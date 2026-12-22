/**
 * Temporary observation, filed as mt#6089 for the fix in mt#5989.
 *
 * Calls through the claude.ai connector all report one client name, so a Code chat
 * cannot be told from a web or phone chat by name. Each call carries
 * `_meta["com.anthropic/session"]`. This logs what that value looks like and whether
 * it names a conversation on this machine. The value, and any id it matched, are
 * never logged.
 *
 * Remove with the mt#5989 fix. If it is still here on 2026-12-27, revisit it.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { log } from "@minsky/shared/logger";

export const CONNECTOR_CLIENT_NAME = "Anthropic/ClaudeAI";
export const SESSION_META_KEY = "com.anthropic/session";

/** A prefix is only reported when a longer token follows it, so no part of the token shows. */
const TYPED_PREFIX = /^([a-z]{2,12}_)[A-Za-z0-9-]{8,}$/;
/** Field names with digits are withheld: an id used as a key would carry digits. */
const PLAIN_FIELD_NAME = /^[A-Za-z_./-]{1,40}$/;
const MAX_FIELDS = 12;
const MAX_DEPTH = 2;
/**
 * Enough values to answer the question. A value that differed on every call would
 * otherwise cost a scan of the local records on every call.
 */
export const MAX_VALUES = 100;
/** A read that keeps failing stops being retried. */
export const MAX_FAILURES = 5;

export type LocalIdKind = "conversation" | "desktop-local" | "bridge";
export type LocalIds = Readonly<Record<LocalIdKind, ReadonlySet<string>>>;

export interface ValueShape {
  readonly type: string;
  readonly length?: number;
  readonly prefix?: string;
  readonly format?: "uuid" | "digits" | "hex" | "token" | "other";
  readonly fields?: Record<string, ValueShape>;
  readonly items?: readonly ValueShape[];
}

export interface LocalIdMatch {
  readonly field: string;
  readonly kind: LocalIdKind;
  /** False when a `local_` or `session_` prefix had to be added or removed. */
  readonly exact: boolean;
}

export interface ConnectorSessionDetail {
  readonly tool: string;
  readonly at: string;
  /** One-way digest, to tell callers apart and to check a match against a known id. */
  readonly digest: string;
  readonly shape: ValueShape;
  readonly matched: readonly LocalIdMatch[];
  /** How many ids were available to match, so that "no match" can be judged. */
  readonly scanned: Record<LocalIdKind, number>;
}

function formatOf(text: string): ValueShape["format"] {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)) return "uuid";
  if (/^\d+$/.test(text)) return "digits";
  if (/^[0-9a-f]+$/i.test(text)) return "hex";
  if (/^[A-Za-z0-9_-]+$/.test(text)) return "token";
  return "other";
}

export function describeShape(value: unknown, depth = 0): ValueShape {
  if (typeof value === "string") {
    const prefix = TYPED_PREFIX.exec(value)?.[1];
    return {
      type: "string",
      length: value.length,
      ...(prefix ? { prefix } : {}),
      format: formatOf(prefix ? value.slice(prefix.length) : value),
    };
  }
  if (Array.isArray(value)) {
    if (depth >= MAX_DEPTH) return { type: "array", length: value.length };
    const items = value.slice(0, MAX_FIELDS).map((item) => describeShape(item, depth + 1));
    return { type: "array", length: value.length, items };
  }
  if (value === null) return { type: "null" };
  if (typeof value !== "object") return { type: typeof value };
  if (depth >= MAX_DEPTH) return { type: "object" };

  const fields: Record<string, ValueShape> = {};
  Object.entries(value)
    .slice(0, MAX_FIELDS)
    .forEach(([name, field], index) => {
      const shown = PLAIN_FIELD_NAME.test(name) ? name : `withheld-${index}`;
      fields[shown] = describeShape(field, depth + 1);
    });
  return { type: "object", fields };
}

function stringsIn(value: unknown, field: string, depth: number): Array<[string, string]> {
  if (typeof value === "string") return [[field, value]];
  if (value === null || typeof value !== "object" || depth >= MAX_DEPTH) return [];
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_FIELDS)
      .flatMap((item, index) => stringsIn(item, `${field}[${index}]`, depth + 1));
  }
  return Object.entries(value)
    .slice(0, MAX_FIELDS)
    .flatMap(([name, inner], index) => {
      const shown = PLAIN_FIELD_NAME.test(name) ? name : `withheld-${index}`;
      return stringsIn(inner, field ? `${field}.${shown}` : shown, depth + 1);
    });
}

export function matchLocalIds(value: unknown, ids: LocalIds): LocalIdMatch[] {
  const matches: LocalIdMatch[] = [];
  for (const [field, text] of stringsIn(value, "", 0)) {
    const bare = text.replace(/^(local_|session_)/, "");
    const forms: Array<[LocalIdKind, string]> = [
      ["conversation", bare],
      ["desktop-local", `local_${bare}`],
      ["bridge", `session_${bare}`],
    ];
    for (const [kind, form] of forms) {
      if (ids[kind].has(form)) matches.push({ field, kind, exact: form === text });
    }
  }
  return matches;
}

export interface ProbeFs {
  readdir(path: string): Promise<string[]>;
  readFile(path: string): Promise<string>;
}

const realFs: ProbeFs = {
  readdir: (path) => readdir(path),
  readFile: (path) => readFile(path, "utf8").then(String),
};

/** A directory that is absent, or is a file, holds no ids. Anything else is a failure. */
async function listDir(fs: ProbeFs, path: string): Promise<string[]> {
  try {
    return await fs.readdir(path);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
}

export async function readLocalIds(home = homedir(), fs: ProbeFs = realFs): Promise<LocalIds> {
  const conversation = new Set<string>();
  const desktopLocal = new Set<string>();
  const bridge = new Set<string>();

  const projects = join(home, ".claude", "projects");
  for (const project of await listDir(fs, projects)) {
    for (const name of await listDir(fs, join(projects, project))) {
      if (name.endsWith(".jsonl")) conversation.add(name.slice(0, -".jsonl".length));
    }
  }

  const records = join(home, "Library", "Application Support", "Claude", "claude-code-sessions");
  let unreadable = 0;
  for (const account of await listDir(fs, records)) {
    for (const org of await listDir(fs, join(records, account))) {
      for (const name of await listDir(fs, join(records, account, org))) {
        if (!name.startsWith("local_") || !name.endsWith(".json")) continue;
        desktopLocal.add(name.slice(0, -".json".length));
        try {
          // Only these two fields are read. The record holds other, private settings.
          const record = JSON.parse(await fs.readFile(join(records, account, org, name))) as {
            cliSessionId?: unknown;
            bridgeSessionIds?: unknown;
          };
          if (typeof record.cliSessionId === "string") conversation.add(record.cliSessionId);
          if (Array.isArray(record.bridgeSessionIds)) {
            for (const id of record.bridgeSessionIds) if (typeof id === "string") bridge.add(id);
          }
        } catch {
          // intentional-swallow: counted and reported below; the error could quote the record
          unreadable += 1;
        }
      }
    }
  }
  if (unreadable > 0)
    log.warn("Connector session probe: records it could not read", { unreadable });
  return { conversation, "desktop-local": desktopLocal, bridge };
}

export interface ProbeInput {
  readonly clientName: string | undefined;
  readonly meta: unknown;
  readonly tool: string;
}

/**
 * The call the `tools/call` handler makes. Not awaited there: the probe never
 * rejects, and it must not delay the tool call.
 */
export function observeConnectorCall(
  server: { getClientVersion(): { name?: string } | undefined },
  ctx: { mcpReq?: { _meta?: unknown } },
  tool: string,
  observe: (input: ProbeInput) => Promise<void> = defaultProbe
): void {
  void observe({ clientName: server.getClientVersion()?.name, meta: ctx.mcpReq?._meta, tool });
}

export interface ProbeOptions {
  readonly readIds?: () => Promise<LocalIds>;
  readonly emit?: (detail: ConnectorSessionDetail) => void;
}

/**
 * Build the probe. It logs once for each distinct value and never rejects, so the
 * caller can leave it running beside the tool call.
 */
export function createConnectorSessionProbe(options: ProbeOptions = {}) {
  const readIds = options.readIds ?? (() => readLocalIds());
  const emit =
    options.emit ??
    ((detail: ConnectorSessionDetail) => log.warn("Connector session metadata", { ...detail }));
  const reported = new Set<string>();
  const reading = new Set<string>();
  let failures = 0;

  return async function observe(input: ProbeInput): Promise<void> {
    try {
      if (input.clientName !== CONNECTOR_CLIENT_NAME) return;
      const meta = input.meta;
      if (meta === null || typeof meta !== "object" || !(SESSION_META_KEY in meta)) return;
      const value = (meta as Record<string, unknown>)[SESSION_META_KEY];
      const digest = createHash("sha256")
        .update(typeof value === "string" ? value : String(JSON.stringify(value)))
        .digest("hex")
        .slice(0, 12);
      if (reported.has(digest) || reading.has(digest)) return;
      if (reported.size >= MAX_VALUES || failures >= MAX_FAILURES) return;

      const shape = describeShape(value);
      reading.add(digest);
      try {
        const ids = await readIds();
        emit({
          tool: input.tool,
          at: new Date().toISOString(),
          digest,
          shape,
          matched: matchLocalIds(value, ids),
          scanned: {
            conversation: ids.conversation.size,
            "desktop-local": ids["desktop-local"].size,
            bridge: ids.bridge.size,
          },
        });
        reported.add(digest);
      } catch (error) {
        // Not marked as reported, so the next call with this value tries again.
        failures += 1;
        log.warn("Connector session probe: could not match the value", {
          tool: input.tool,
          digest,
          shape,
          error: getLoggableErrorSummary(error),
        });
      } finally {
        reading.delete(digest);
      }
    } catch (error) {
      log.warn("Connector session probe failed", { error: getLoggableErrorSummary(error) });
    }
  };
}

const defaultProbe = createConnectorSessionProbe();
