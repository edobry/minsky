import type { Stats } from "node:fs";
import {
  CLAUDE_CLIENT_FILE,
  clientFingerprint,
  parseClientRecord,
} from "@minsky/domain/capacity/claude-client";
import { REFRESH_TICK_BUDGET_MS } from "@minsky/domain/capacity/claude-refresh";
import { parseClaudeVersion } from "@minsky/domain/capacity/provider-assessment";
import { refreshLedgerSchema } from "@minsky/domain/capacity/refresh-ledger";
import {
  enrollment,
  type MarkerName,
  type MarkerRead,
} from "../../../commands/ops/conductor-marker";

type ClientFile = Pick<
  Stats,
  "dev" | "ino" | "size" | "mtimeMs" | "ctimeMs" | "mode" | "uid" | "isFile"
>;

export interface ClaudeVersionEvidence {
  executable(): string | null;
  stat(path: string): ClientFile;
  uid(): number | undefined;
  marker(name: MarkerName): MarkerRead;
  now(): number;
}

export function pinsMatch(ops: MarkerRead, pin: readonly string[]): boolean {
  if (ops.kind !== "ok") return false;
  try {
    const parsed = enrollment.safeParse(JSON.parse(ops.raw));
    return (
      parsed.success &&
      "pin" in parsed.data &&
      JSON.stringify(parsed.data.pin) === JSON.stringify(pin)
    );
  } catch {
    // intentional-swallow: an unparseable enrollment is unverified, never enrolled.
    return false;
  }
}

function readRecords(io: ClaudeVersionEvidence) {
  const ops = io.marker("ops.json");
  const ledger = io.marker("claude-refresh.json");
  const client = io.marker(CLAUDE_CLIENT_FILE);
  if (ops.kind !== "ok" || ledger.kind !== "ok" || client.kind !== "ok") return null;
  return { ops, ledger: ledger.raw, client: client.raw };
}

function safeFile(file: ClientFile, uid: number | undefined): boolean {
  return (
    uid !== undefined &&
    (file.uid === uid || file.uid === 0) &&
    file.isFile() &&
    (file.mode & 0o111) !== 0 &&
    (file.mode & 0o022) === 0
  );
}

/**
 * Prove only the version, never an account, quota reading or permission to refresh.
 * The pin records mtime in whole seconds. Check the full file times against the dated
 * record and bracket the private reads with two observations of the active executable.
 */
export function verifiedClaudeVersion(io: ClaudeVersionEvidence): string | null {
  try {
    const path = io.executable();
    if (path === null) return null;
    const file = io.stat(path);
    const uid = io.uid();
    if (!safeFile(file, uid)) return null;

    const records = readRecords(io);
    if (!records) return null;
    const ledger = refreshLedgerSchema.parse(JSON.parse(records.ledger));
    if (
      !ledger.enabled ||
      ledger.halted !== null ||
      ledger.unsettled !== undefined ||
      ledger.clientPid !== undefined ||
      !pinsMatch(records.ops, ledger.pin)
    )
      return null;

    const [pinned, fingerprint, version] = ledger.pin;
    const record = parseClientRecord(records.client);
    // Ops timestamps the record after --version. A same-size edit during that probe can
    // keep the whole-second pin, so both precise file times must predate the entire tick.
    const lastChange = Math.max(file.ctimeMs, file.mtimeMs);
    if (
      pinned !== path ||
      fingerprint !== clientFingerprint(file) ||
      !record?.supported ||
      record.path !== path ||
      record.fingerprint !== fingerprint ||
      record.version !== version ||
      parseClaudeVersion(version) !== version ||
      !(lastChange < record.changedAt - REFRESH_TICK_BUDGET_MS && record.changedAt <= io.now())
    )
      return null;

    // Ops updates the three files separately. Discard a snapshot that changed underneath us.
    const current = readRecords(io);
    if (
      current?.ops.raw !== records.ops.raw ||
      current.ledger !== records.ledger ||
      current.client !== records.client ||
      io.executable() !== path
    )
      return null;
    const latest = io.stat(path);
    if (
      !safeFile(latest, uid) ||
      latest.uid !== file.uid ||
      latest.mode !== file.mode ||
      latest.ctimeMs !== file.ctimeMs ||
      latest.mtimeMs !== file.mtimeMs ||
      clientFingerprint(latest) !== fingerprint
    )
      return null;
    return version;
  } catch {
    // intentional-swallow: absent or unreadable evidence leaves the bounded live probe in charge.
    return null;
  }
}
