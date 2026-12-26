import { basename, dirname, join } from "node:path";

import {
  AntigravityInputError,
  auditAntigravity,
  type AntigravityAudit,
} from "@minsky/domain/request-audit/antigravity";
import type { AuditRow } from "@minsky/domain/request-audit/check";
import { readField } from "@minsky/domain/transcripts/transcript-line-fields";

import type { AuditIo } from "./request-audit";

const FULL = "transcript_full.jsonl";
const SHORT = "transcript.jsonl";
const CHAT = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const LOGS = ".system_generated/logs";
const DATABASE = "Antigravity database only. A full step export is required.";
const PARTIAL = "Incomplete Antigravity source. The short transcript is insufficient.";
const AMBIGUOUS = "Ambiguous Antigravity source. Supply just the verified full path.";
const fail = (why: string): never => {
  throw new AntigravityInputError(why);
};

export interface StepSource {
  id: string;
  path: string;
}

/** Only look at the exact conversation named. Never open a binary store. */
export function antigravitySource(
  source: string,
  io: AuditIo,
  otherMatch: boolean
): StepSource | undefined {
  if (source.endsWith(".db")) return fail(DATABASE);
  if (basename(source) === FULL) {
    const id = basename(dirname(dirname(dirname(source))));
    if (!CHAT.test(id) || !source.endsWith(`/brain/${id}/${LOGS}/${FULL}`)) {
      return fail("Antigravity export has no verified conversation path.");
    }
    return { id, path: source };
  }
  if (source.endsWith(`/${LOGS}/${SHORT}`)) return fail(PARTIAL);
  if (!CHAT.test(source)) return;
  const candidates: StepSource[] = [];
  let database = false,
    partial = false;
  for (const place of ["antigravity", "antigravity-cli"]) {
    const home = join(io.home, ".gemini", place);
    const dir = join(home, "brain", source, LOGS);
    const files = io.list(dir);
    const db = io.list(join(home, "conversations")).includes(`${source}.db`);
    const full = files.includes(FULL);
    if (full) candidates.push({ id: source, path: join(dir, FULL) });
    if (files.includes(SHORT) && !full) partial = true;
    if (db && !full) database = true;
  }
  if (candidates.length + (otherMatch ? 1 : 0) > 1) return fail(AMBIGUOUS);
  if ((partial || database) && (candidates.length || otherMatch)) return fail(AMBIGUOUS);
  if (partial) return fail(PARTIAL);
  if (database) return fail(DATABASE);
  return candidates[0];
}

export function readFull(source: StepSource, io: AuditIo, decision: unknown) {
  const text = io.read(source.path);
  if (text === null) return fail("Antigravity full export is unavailable.");
  const lines = text.split("\n").filter((line) => line.trim());
  return auditAntigravity(source.id, source.path, lines, decision);
}

/** Never turn a previous full source into an empty chat on a subsequent check.
 * Keep the old snapshot intact on drift so repeated checks cannot forget it. */
export function checkSnapshots(
  previous: unknown,
  current: readonly { id: string; antigravity?: AntigravityAudit }[],
  reviews: Record<string, unknown>
) {
  const pinned = new Map<string, string>();
  if (Array.isArray(previous))
    for (const chat of previous) {
      const audit = readField(chat, "antigravity");
      const id = readField(chat, "id");
      const digest = readField(audit, "digest");
      if (audit === undefined) continue;
      if (typeof id !== "string" || typeof digest !== "string" || pinned.has(id))
        return fail("Malformed Antigravity snapshot.");
      pinned.set(id, digest);
    }
  const pending = new Set(Object.keys(reviews));
  const objections: AuditRow[] = [];
  for (const { id, antigravity } of current) {
    if (!antigravity) continue;
    if (pinned.get(id) !== antigravity.digest)
      return fail("Antigravity source changed. Extract a fresh audit.");
    pinned.delete(id);
    pending.delete(id);
    if (antigravity.unexplained.length)
      objections.push({
        why: `Antigravity ${id} has ${antigravity.unexplained.length} unexplained gaps. Check the missing ranges in messages.json.`,
      });
    else if (!antigravity.covered)
      objections.push({ why: `Verify the full source and coverage for Antigravity ${id}.` });
    const uncertain = antigravity.candidates.filter((c) => c.origin === "unknown").length;
    if (uncertain)
      objections.push({
        why: `Antigravity ${id} has ${uncertain} unresolved input authors. Review the private candidates.`,
      });
  }
  if (pending.size || pinned.size)
    return fail("Antigravity source or review no longer matches the audit.");
  return objections;
}
