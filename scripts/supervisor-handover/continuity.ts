#!/usr/bin/env bun
/**
 * Read-only snapshot for the supervisor continuity heartbeat. Example (synthetic register):
 *   d=$(mktemp -d)
 *   printf '%s\n' '{"demo":{"holder":"a","app":"codex","phase":"active","since":"1","log":[]}}' > "$d/owners"
 *   export OWNERS_FILE="$d/owners"
 *   printf '%s\n' '{"observations":[{"area":"demo","holder":"a","app":"codex","since":"1",
 *     "receiver":"idle","ordinary":"t1","automations":[],"eligibility":"eligible","step":"job",
 *     "executor":"none","contacts":[],"progress":false,"fresh":true}]}' > "$d/input"
 *   bun scripts/supervisor-handover/continuity.ts < "$d/input" > "$d/result"
 *   jq --slurpfile p "$d/result" '.previous=$p[0]' "$d/input" | bun scripts/supervisor-handover/continuity.ts
 *
 * To verify turn origins separately, pipe {"coordinator":"<optional UUID>","threads":[
 * {"holder":"<UUID>","completed":["<newest completed UUID>","<older UUID>"]}]}
 * to bun scripts/supervisor-handover/continuity.ts --boundaries. Include the coordinator
 * in threads. Use a contiguous page of completed read_thread IDs through the last ordinary
 * turn. Results list subsequent scheduled IDs oldest first, or explain uncertainty. This
 * supplies no evidence of progress, eligibility, or receiver status.
 *
 * Feed the previous output array unchanged, plus fresh observations each time. If history
 * conflicts, reconcile it from primary evidence before resuming. The output
 * marker orderedProgress identifies this ordering rule. Do not add it by hand.
 * Recheck contacts from older results against the transcript before acting.
 * A missing receipt cannot be recovered from the snapshot alone. See schemas
 * below for exact enums. Copy holder, app and since from the active register. For an unlisted
 * coordinator add top-level coordinator (current thread ID) and an observation with that
 * holder, area "@coordinator" and no since. Use opaque identifiers only.
 *
 * fresh attests to rechecking the receiver and work now, under this ownership. ordinary is
 * the last completed non-automation turn ID. List ALL subsequent completed automations in
 * order with id and effect on the selected step. Set progress only for newly verified
 * work on this step since the boundary and on or after its latest contact, including
 * receipts in previous. A send receipt or tool call alone is insufficient. If timing
 * is unclear leave progress false. Scope waiting and executor to this step.
 * For a running holder only, currentSleep: {"turn":"open-1","call":"sleep-1"}
 * attests that the coordinator saw an outstanding voluntary clock.sleep in the
 * open turn. Check the actual call ID, absence of a matching return and newer
 * events immediately before use. Omit this field for a terminal or worker wait.
 * Mark a quota hold as waiting. Review a separate eligible action with its own
 * step and executor evidence. This field cannot authorize contact.
 *
 * contacts lists all send turn IDs in chronological order since this step stalled,
 * including duplicates and ordinary replies without progress. Append new sends to
 * the receipts in previous. Conflicting order requires reconciliation. Keep a
 * stable step ID across checks. pending retains unresolved contacts on other steps for
 * this tenure. Verified progress releases them on switching away. Older results cannot
 * restore omitted history: reconcile receipts against the transcript before use.
 * A rejected observation with receipts for this holder sets contradictory. Rebuild
 * the affected history from verified receipts before resuming contact. Recheck
 * the transcript before acting on any suggestion. No message is sent or state retained.
 */
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { boundaries, rolloutReader } from "./boundaries";
import { runOwner } from "./owner";

const COORDINATOR = "@coordinator";
const APP = "codex";
const UNCERTAIN = "uncertain";
const QUIET = "quiet";
const REVIEW = "review";
const INVESTIGATE = "investigate";
const PROGRESS = "progress";
const UNKNOWN = "unknown";
const INVALID = "Invalid snapshot. Supply observations and optional previous results.";
const label = z
  .string()
  .min(1)
  .refine((s) => s === s.trim() && !/[\r\n\0]/.test(s));
const id = z.string().regex(/^[a-zA-Z0-9_.:@#/-]+$/);
const identity = {
  area: label,
  holder: label.nullable(),
  app: label.nullable(),
  since: label.optional(),
};
const observation = z.strictObject({
  ...identity,
  receiver: z.enum(["running", "idle", UNKNOWN]),
  currentSleep: z.strictObject({ turn: id, call: id }).optional(),
  ordinary: id,
  automations: z.array(z.strictObject({ id, effect: z.enum(["status", PROGRESS, UNKNOWN]) })),
  eligibility: z.enum(["eligible", UNKNOWN, "waiting", "exhausted", "stop"]),
  step: id.optional(),
  executor: z.enum(["none", "active", UNKNOWN]),
  contacts: z.array(id),
  progress: z.boolean(),
  fresh: z.boolean(),
});
const pendingContact = z.strictObject({
  step: id,
  contacts: z.array(id).min(1),
  followed: z.boolean(),
  failed: z.boolean(),
});
const receipt = z.object({ ...identity, contacts: z.array(id).min(1) });
const prior = z
  .object({
    ...identity,
    pending: z.array(pendingContact).default([]),
    ordinary: id.optional(),
    contacts: z.array(id),
    step: id.optional(),
    contradictory: z.boolean().optional(),
    seenIdle: z.boolean().optional(),
    followed: z.boolean(),
    progressed: z.boolean(),
    orderedProgress: z.literal(true).optional(),
    failed: z.boolean(),
  })
  .transform((row) => ({
    ...row,
    // Old snapshots accepted work before the last contact. Invalidate that
    // evidence before any step switch or rejected observation can propagate it.
    progressed: row.progressed && (!row.contacts.length || row.orderedProgress === true),
  }));
const snapshot = z.strictObject({
  coordinator: id.optional(),
  observations: z.array(z.unknown()),
  previous: z.array(prior).default([]),
});
type Owner = { holder: string | null; app: string | null; phase: string; since?: string };
type Snapshot = z.infer<typeof snapshot>;
type Decision =
  | typeof UNCERTAIN
  | typeof QUIET
  | typeof REVIEW
  | typeof INVESTIGATE
  | "check-in"
  | "follow-up";

function contactsOutOfOrder(contacts: string[], positions: ReadonlyMap<string, number>) {
  let last = -1;
  for (const contact of contacts) {
    const position = positions.get(contact);
    // An unplaced receipt cannot establish order or hide a conflict between
    // known turns. Equal positions are separate sends on the same turn.
    if (position === undefined) continue;
    if (position < last) return true;
    last = position;
  }
  return false;
}

function confirmedProgress(row: z.infer<typeof observation>, contacts: string[]) {
  if (row.progress) return true;
  // A wake can resolve its own contact. A receipt outside these ordered turns
  // stays unresolved unless the caller separately verified subsequent work.
  const unseen = new Set(contacts);
  unseen.delete(row.ordinary);
  for (const turn of row.automations) {
    unseen.delete(turn.id);
    if (turn.effect === PROGRESS && unseen.size === 0) return true;
  }
  return false;
}

function assess(area: string, owner: Owner, input: Snapshot, ambiguous: boolean) {
  const { holder, app, since } = owner;
  const same = (row: Pick<z.infer<typeof prior>, keyof typeof identity>) =>
    row.area === area && row.holder === holder && row.app === app && row.since === since;
  const history = input.previous.filter(same);
  const old = history[0];
  const pending = old?.pending ?? [];
  const steps = new Set(pending.map((entry) => entry.step));
  const conflict =
    steps.size !== pending.length ||
    (old?.step ? steps.has(old.step) : Boolean(old?.contacts.length));
  const state = {
    area,
    holder,
    app,
    since,
    ordinary: old?.ordinary,
    step: old?.step,
    contacts: old?.contacts ?? [],
    followed: old?.followed ?? false,
    orderedProgress: true as const,
    progressed: old?.progressed ?? false,
    failed: old?.failed ?? false,
    pending,
    contradictory: history.length > 1 || !!old?.contradictory || conflict,
    seenIdle: old?.seenIdle ?? false,
    newBoundary: false,
  };
  const candidates = input.observations.filter(
    (row) => typeof row === "object" && row !== null && "area" in row && row.area === area
  );
  const result = (decision: Decision, reason: string) => ({ ...state, decision, reason });
  // A rejected observation cannot prove progress. Its receipts still rule out
  // treating the next empty list as evidence that nobody contacted this holder.
  const reject = (reason: string) => {
    state.contradictory ||= candidates.some((candidate) => {
      const supplied = receipt.safeParse(candidate);
      return supplied.success && same(supplied.data);
    });
    return result(UNCERTAIN, reason);
  };
  if (ambiguous || state.contradictory) return reject("ambiguous ownership or history");
  if (owner.phase !== "active" || app !== APP || !holder) {
    return reject("requires active Codex holder");
  }
  if (candidates.length !== 1) return reject("missing or ambiguous observation");
  const parsed = observation.safeParse(candidates[0]);
  if (!parsed.success || !same(parsed.data) || !parsed.data.fresh) {
    return reject("invalid, mismatched or stale observation");
  }
  const row = parsed.data;
  const { ordinary, automations, contacts, step, receiver, eligibility, executor } = row;
  const turns = [ordinary, ...automations.map((turn) => turn.id)];
  const positions = new Map(turns.map((turn, index) => [turn, index]));
  if (positions.size !== turns.length) return reject("conflicting turn IDs");

  const { currentSleep } = row;
  if (
    currentSleep &&
    (receiver !== "running" ||
      positions.has(currentSleep.turn) ||
      currentSleep.turn === old?.ordinary)
  ) {
    return reject("conflicting sleep turn");
  }
  if (receiver === UNKNOWN || automations.some((turn) => turn.effect === UNKNOWN)) {
    return reject("unverified receiver or automation");
  }
  if (!step && (contacts.length || confirmedProgress(row, []))) {
    return reject("unattributed progress or contact");
  }

  const sameBoundary = ordinary === old?.ordinary;
  // A status-only observation can leave the current step unnamed. Selecting a
  // named action from that state must still look up its outstanding receipts.
  const sameStep = !step || step === old?.step;
  const retain = sameStep && (sameBoundary || !old?.progressed);
  if (!retain) {
    const saved = pending.find((entry) => entry.step === step);
    state.pending = pending.filter((entry) => entry.step !== step);
    if (old?.step && !old.progressed && old.contacts.length) {
      const { contacts, followed, failed } = old;
      state.pending.push({ step: old.step, contacts, followed, failed });
    }
    state.contacts = saved?.contacts ?? [];
    state.followed = saved?.followed ?? false;
    state.failed = saved?.failed ?? false;
  }
  state.newBoundary = (!sameBoundary || !state.seenIdle) && receiver === "idle";
  state.seenIdle = (sameBoundary && state.seenIdle) || receiver === "idle";
  state.ordinary = ordinary;
  state.step = step ?? (retain ? old?.step : undefined);
  if (contacts.length && state.contacts.some((value, index) => value !== contacts[index])) {
    state.contradictory = true;
    return result(UNCERTAIN, "conflicting contact history");
  }
  if (contacts.length) state.contacts = contacts;
  if (contactsOutOfOrder(state.contacts, positions)) {
    state.contradictory = true;
    state.progressed = false;
    return result(UNCERTAIN, "conflicting contact order");
  }

  // Compare the effective receipts after restoring this step's pending history.
  // Replaying a resolution cannot settle an appended contact, even on the same turn.
  const sameContacts =
    old?.contacts.length === state.contacts.length &&
    state.contacts.every((value, index) => value === old.contacts[index]);
  state.progressed =
    confirmedProgress(row, state.contacts) ||
    (sameStep && !!old?.progressed && sameContacts && (sameBoundary || state.contacts.length > 0));
  if (state.progressed) return result(QUIET, "confirmed progress");
  if (eligibility !== UNKNOWN && eligibility !== "eligible") return result(QUIET, eligibility);
  if (executor === "active") return result(QUIET, "work active");
  if (currentSleep) {
    // Sleep evidence only replaces the open-turn answer below. Uncertain scope
    // withholds the recommendation without contradicting a receipt, a hold or
    // work verified after that receipt, all of which were settled above.
    if (!step || executor === UNKNOWN || eligibility === UNKNOWN) {
      return result(UNCERTAIN, "unverified sleep scope");
    }
    return result(REVIEW, "verify uncovered work during sleep");
  }
  if (receiver === "running") return result(QUIET, "turn open");
  if (eligibility === UNKNOWN) return result(REVIEW, "verify available work");
  if (!step || executor !== "none") return result(UNCERTAIN, "unverified step or executor");

  const [contact] = state.contacts;
  if (!contact) return result("check-in", "idle with eligible work");
  if (state.failed || state.contacts.length > 1 || contact === ordinary) {
    state.failed = true;
    return result(INVESTIGATE, "contact without verified progress");
  }
  if (!state.followed && automations.some((turn) => turn.id === contact)) {
    state.followed = true;
    return result("follow-up", "contact joined completed status wake");
  }
  return result(REVIEW, "prior contact, verify pickup");
}

export function checkContinuity(register: Record<string, Owner>, data: unknown) {
  const parsed = snapshot.safeParse(data);
  if (!parsed.success) throw new Error(INVALID);
  const input = parsed.data;
  const entries = Object.entries(register);
  if (input.coordinator) {
    if (Object.hasOwn(register, COORDINATOR)) throw new Error(INVALID);
    entries.push([COORDINATOR, { app: APP, holder: input.coordinator, phase: "active" }]);
  }
  return entries.map(([area, owner]) => {
    const ambiguous = entries.some(
      ([name, other]) => name !== area && other.holder === owner.holder && owner.app === other.app
    );
    return assess(area, owner, input, ambiguous);
  });
}

export async function runContinuity(
  contents: string,
  stdin: string,
  read?: ReturnType<typeof rolloutReader>
) {
  // Reuse the complete ownership validator without parsing its human-readable status.
  function refuse(): never {
    throw new Error("Read-only register.");
  }
  await runOwner(["status"], {
    read: () => contents,
    replace: refuse,
    isFile: refuse,
    tryLock: refuse,
    wait: refuse,
    unlock: refuse,
  });
  let data: unknown;
  try {
    data = JSON.parse(stdin);
  } catch {
    throw new Error(INVALID);
  }
  return read
    ? boundaries(JSON.parse(contents), data, read)
    : checkContinuity(JSON.parse(contents), data);
}

if (import.meta.main) {
  const path =
    process.env.OWNERS_FILE ??
    join(homedir(), ".local", "share", "minsky", "supervisor-handover", "owners.json");
  try {
    const stdin = await Bun.stdin.text();
    if (!lstatSync(path).isFile()) throw new Error("Invalid register path.");
    const args = Bun.argv.slice(2);
    if (args.length > 1 || (args.length && args[0] !== "--boundaries")) throw new Error(INVALID);
    const reader = args.length
      ? rolloutReader(process.env.CODEX_HOME ?? join(homedir(), ".codex"))
      : undefined;
    console.log(JSON.stringify(await runContinuity(readFileSync(path, "utf8"), stdin, reader)));
  } catch (error) {
    console.error(
      error instanceof Error && error.message === INVALID
        ? INVALID
        : "Cannot read a valid ownership register or snapshot."
    );
    process.exitCode = 1;
  }
}
