#!/usr/bin/env bun
/**
 * Conductor's read-only check at the point of release. The operator supplies
 * evidence from the app and work records. See docs/supervisor-resumption.md.
 */
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { z } from "zod";
import { readRegister, registerPath } from "@minsky/domain/watch/supervisor-register";
import { UUID_RE } from "@minsky/shared/constants";

const INVALID = "Cannot verify release. Check the register, hold ledger and observations.";
const ref = z.string().regex(/^[A-Za-z0-9@][A-Za-z0-9_.:@#/-]{0,159}$/);
const proof = ref.refine(
  (s) =>
    !/^(none|null|unknown|pending|status|done|true|false|n\/a|tbd|scheduled|received)$/i.test(s)
);
const thread = z.string().regex(UUID_RE);
const time = z.number().int().positive().safe();
const binding = {
  area: ref,
  holder: thread,
  // Null requires a direct appointment outside the ownership register.
  since: ref.nullable(),
  directSince: time.optional(),
  step: ref,
};
const member = z.strictObject({ ...binding, suspended: z.boolean() });
const release = z.strictObject({ hold: ref, id: ref, by: thread, since: ref, at: time });
const serviceRecipients = z.array(ref).min(1).optional();
const serviceSend = z.strictObject({
  since: binding.since,
  directSince: time.optional(),
  mode: z.enum(["notice", "combined"]),
  returned: z.strictObject({ target: thread, turn: proof }).optional(),
});
const attempt = z.strictObject({
  area: ref,
  holder: thread,
  release: ref,
  id: ref,
  at: time,
  service: serviceSend.optional(),
});
const ledger = z.strictObject({
  hold: ref,
  coordinator: ref,
  parked: z.array(member).min(1),
  added: z.array(member),
  release: release.nullable(),
  attempts: z.array(attempt),
  serviceRecipients,
});

const snapshot = z.strictObject({
  hold: ref,
  release: ref,
  expected: z.array(ref).min(1),
  observations: z.array(z.unknown()),
  serviceRecipients,
});
const notice = z.strictObject({
  directSince: time.optional(),
  hold: ref,
  release: ref,
  attempt: proof,
  turn: proof,
  item: proof,
  at: time,
});
const previousContact = z.strictObject({
  attempt: proof,
  holder: thread,
  since: binding.since,
  directSince: time.optional(),
  endedAt: time,
  outcome: z.enum(["delivered", "not-delivered"]),
  proof,
  notice: notice.optional(),
});
const evidence = {
  ...binding,
  release: ref,
  fresh: z.literal(true),
  checkedAt: time,
  contacts: z.array(ref),
  proof,
  previous: z.array(previousContact).min(1).optional(),
  notice: notice.optional(),
};
const available = {
  ...evidence,
  idle: z.literal(true),
  noExecutor: z.literal(true),
  noPending: z.literal(true),
};
const action = z.strictObject({ at: time, proof });
const observation = z.discriminatedUnion("state", [
  z.strictObject({ ...available, state: z.literal("eligible") }),
  z.strictObject({ ...available, state: z.literal("missed") }),
  z.strictObject({ ...evidence, state: z.literal("pending") }),
  z.strictObject({ ...evidence, state: z.literal("active") }),
  z.strictObject({ ...evidence, state: z.literal("held"), otherHold: proof }),
  z.strictObject({ ...evidence, state: z.literal("exhausted") }),
  z.strictObject({ ...evidence, state: z.literal("worked"), first: action }),
  z.strictObject({
    ...evidence,
    state: z.literal("continued"),
    first: action,
    next: action,
    restored: proof.optional(),
  }),
]);

type Member = z.infer<typeof member>;
type Observation = z.infer<typeof observation>;
type Attempt = z.infer<typeof attempt>;
type Register = ReturnType<typeof readRegister>;
type Release = z.infer<typeof release>;
type Decision =
  | "review"
  | "notify"
  | "recover"
  | "verify"
  | "investigate"
  | "follow-through"
  | "held"
  | "exhausted"
  | "continued";

type Assessment = { area: string; decision: Decision; notice?: "verified" | "unverified" };

function parse(source: string): unknown {
  const value: unknown = JSON.parse(source);
  // JSON.parse drops duplicate keys, including escaped aliases. Compare
  // member counts outside strings before and after parsing as in queue.ts.
  const count = (s: string) => s.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length;
  if (count(source) !== count(JSON.stringify(value))) throw new Error(INVALID);
  return value;
}

function current(owners: Register, area: string, holder: string, since: string | null) {
  if (
    Object.entries(owners).some(
      ([key, row]) => row.next?.id === holder || (key !== area && row.holder === holder)
    )
  )
    return false;
  if (!Object.hasOwn(owners, area)) return since === null;
  if (!since || !z.string().datetime().safeParse(since).success) return false;
  const owner = owners[area];
  return (
    owner?.phase === "active" &&
    owner.app === "codex" &&
    owner.holder === holder &&
    owner.since === since
  );
}

type Previous = z.infer<typeof previousContact>;
type Appointment = Pick<Member, "holder" | "since" | "directSince">;
type Recipient = Appointment & { notice?: z.infer<typeof notice> };

function sameAppointment(a: Appointment, b: Appointment) {
  return a.holder === b.holder && a.since === b.since && a.directSince === b.directSince;
}

// Direct and registered appointments have different sources. For a service recipient
// we must be able to order either one against sends and the end of the previous tenure.
function startedAt(recipient: Appointment): number | undefined {
  if (recipient.since === null) return recipient.directSince;
  if (
    recipient.directSince !== undefined ||
    !z.string().datetime().safeParse(recipient.since).success
  )
    return undefined;
  return Date.parse(recipient.since);
}

function matchesNotice(sent: Attempt, recipient: Recipient, issued: Release, checkedAt: number) {
  const message = recipient.notice;
  const service = sent.service;
  if (!message || !service?.returned) return false;
  return (
    message.hold === issued.hold &&
    message.release === issued.id &&
    service.since === recipient.since &&
    service.directSince === recipient.directSince &&
    message.directSince === recipient.directSince &&
    service.returned.target === recipient.holder &&
    service.returned.turn === message.turn &&
    sent.id === message.attempt &&
    message.at >= sent.at &&
    message.at <= checkedAt
  );
}

// Historical sends must form a closed prefix. A change of tenure for the
// same conversation still requires fresh evidence for the new appointment.
function closedContact(
  old: Previous,
  prior: Previous | undefined,
  sent: Attempt,
  issued: Release,
  row: Observation
) {
  const oldStart = startedAt(old);
  const currentStart = startedAt(row);
  if (
    oldStart === undefined ||
    currentStart === undefined ||
    old.attempt !== sent.id ||
    old.holder !== sent.holder ||
    sameAppointment(old, row) ||
    sent.at <= oldStart ||
    sent.at >= old.endedAt ||
    old.endedAt > currentStart ||
    (sent.service &&
      (sent.service.since !== old.since || sent.service.directSince !== old.directSince))
  )
    return false;
  if (prior) {
    const same = sameAppointment(prior, old);
    if (same ? prior.endedAt !== old.endedAt : sent.at <= prior.endedAt || oldStart < prior.endedAt)
      return false;
  }
  if (!sent.service) return !old.notice;
  if (old.outcome === "not-delivered") return !sent.service.returned && !old.notice;
  return matchesNotice(sent, old, issued, old.endedAt);
}

function currentContacts(entry: Member, row: Observation, issued: Release, all: Attempt[]) {
  const previous = row.previous ?? [];
  if (
    !sameAppointment(row, entry) ||
    row.step !== entry.step ||
    row.release !== issued.id ||
    row.contacts.length !== all.length ||
    previous.length > all.length
  )
    return undefined;

  let last = issued.at;
  let after = Math.max(last, startedAt(entry) ?? last);
  for (const [index, sent] of all.entries()) {
    if (sent.release !== issued.id || sent.at <= last || sent.id !== row.contacts[index])
      return undefined;
    last = sent.at;
    const old = previous[index];
    if (old) {
      if (!closedContact(old, previous[index - 1], sent, issued, row)) return undefined;
      after = Math.max(after, old.endedAt);
      continue;
    }
    if (sent.holder !== entry.holder || sent.at <= after) return undefined;
    if (sent.service?.mode !== "notice") after = sent.at;
  }
  if (row.checkedAt <= Math.max(last, after)) return undefined;
  return { contacts: all.slice(previous.length), after };
}

function decide(
  entry: Member,
  row: Observation,
  issued: Release,
  contacts: Attempt[],
  workBoundary: number
): Decision {
  switch (row.state) {
    case "pending":
    case "active":
      return "verify";
    case "eligible":
      return contacts.length ? "verify" : "notify";
    case "missed":
      if (!contacts.length) return "review";
      return contacts.length === 1 ? "recover" : "investigate";
    case "held":
      return row.otherHold === issued.hold || row.otherHold === issued.id ? "review" : "held";
    case "exhausted":
      return "exhausted";
    case "worked":
    case "continued":
      if (row.first.at <= workBoundary || row.first.at > row.checkedAt) return "review";
      if (row.state === "worked") return "follow-through";
      if (row.next.at <= row.first.at || row.next.at > row.checkedAt) return "review";
      if (entry.suspended && !row.restored) return "follow-through";
      return "continued";
  }
}

function proofs(row: Observation): string[] {
  const refs = [row.proof];
  for (const old of row.previous ?? []) {
    refs.push(old.proof);
    if (old.notice) refs.push(old.notice.item);
  }
  if (row.notice) refs.push(row.notice.item);
  if ("first" in row) refs.push(row.first.proof);
  if (row.state === "continued") {
    refs.push(row.next.proof);
    if (row.restored) refs.push(row.restored);
  }
  return refs;
}

function repeated(values: string[]) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value);
    seen.add(value);
  }
  return duplicates;
}

function reconcile(
  owners: Register,
  record: z.infer<typeof ledger>,
  facts: z.infer<typeof snapshot>
) {
  const issued = record.release;
  const members = [...record.parked, ...record.added];
  const expected = new Set(facts.expected);
  const original = record.serviceRecipients ?? [];
  const observed = facts.serviceRecipients ?? [];
  const service = new Set([...original, ...observed]);
  const areas = new Set([
    ...members.map((m) => m.area),
    record.coordinator,
    ...expected,
    ...service,
  ]);
  const observations = facts.observations.map((raw) => observation.safeParse(raw));
  const rows = observations.flatMap((result) => (result.success ? [result.data] : []));
  const attempts = record.attempts;
  const invalid =
    !issued ||
    issued.hold !== record.hold ||
    issued.hold === issued.id ||
    facts.hold !== record.hold ||
    facts.release !== issued.id ||
    !current(owners, "conductor", issued.by, issued.since) ||
    issued.at < Date.parse(issued.since) ||
    expected.size !== facts.expected.length ||
    original.length !== service.size ||
    observed.length !== service.size ||
    new Set(original).size !== service.size ||
    new Set(observed).size !== service.size ||
    [...service].some((area) => !expected.has(area)) ||
    attempts.some((a) => !areas.has(a.area) || (a.service && !service.has(a.area))) ||
    rows.some((row) => (row.notice || row.previous) && !service.has(row.area)) ||
    repeated([record.hold, facts.release, ...attempts.map((a) => a.id)]).size > 0;
  // A bad row cannot make another one disappear. Retain identifiable bad
  // observations as conflicts for that area, and flag unplaced ones globally.
  const labels = facts.observations.map((raw) => z.object({ area: ref }).safeParse(raw));
  const ambiguous = labels.some((item) => !item.success || !areas.has(item.data.area));
  // Many areas can share one quota hold. A delivery turn can also contain
  // multiple messages. Neither is a message ID, an attempt or a work result.
  const turns = new Set(
    rows.flatMap((row) =>
      [row, ...(row.previous ?? [])].flatMap((r) => (r.notice ? [r.notice.turn] : []))
    )
  );
  const restrictions = new Set(
    rows.flatMap((row) => (row.state === "held" && service.has(row.area) ? [row.otherHold] : []))
  );
  const duplicates = repeated([
    record.hold,
    facts.release,
    ...attempts.map((a) => a.id),
    ...rows.flatMap(proofs),
    ...turns,
    ...restrictions,
  ]);

  const conversations = new Set([
    issued?.by,
    ...members.map((m) => m.holder),
    ...attempts.map((a) => a.holder),
  ]);
  function assess(area: string): Assessment {
    const review: Assessment = { area, decision: "review" };
    if (service.has(area)) review.notice = "unverified";
    if (invalid || !issued || ambiguous || !expected.has(area)) return review;
    const entries = members.filter((m) => m.area === area);
    const entry = entries[0];
    if (
      !entry ||
      entry.holder === issued.by ||
      entries.length !== 1 ||
      members.some((other) => other.area !== area && other.holder === entry.holder) ||
      (service.has(area) ? startedAt(entry) === undefined : entry.directSince !== undefined) ||
      !current(owners, area, entry.holder, entry.since)
    )
      return review;
    const row = rows.find((o) => o.area === area);
    const count = labels.filter((item) => item.success && item.data.area === area).length;
    if (
      count !== 1 ||
      !row ||
      proofs(row).some((p) => duplicates.has(p)) ||
      [row, ...(row.previous ?? [])].some(
        ({ notice: item }) =>
          item &&
          (duplicates.has(item.turn) ||
            conversations.has(item.item) ||
            conversations.has(item.turn) ||
            conversations.has(item.attempt))
      ) ||
      (row.state === "held" && service.has(area) && duplicates.has(row.otherHold))
    )
      return review;
    const resolved = currentContacts(
      entry,
      row,
      issued,
      attempts.filter((a) => a.area === area)
    );
    if (!resolved) return review;
    const { contacts, after } = resolved;
    if (!service.has(area)) return { area, decision: decide(entry, row, issued, contacts, after) };

    const sends = contacts.filter((contact) => contact.service);
    const sent = sends[0];
    const verified = sends.length === 1 && sent && matchesNotice(sent, row, issued, row.checkedAt);
    let boundary = after;
    if ("first" in row && sends.some((send) => send.service?.mode === "combined")) {
      if (!verified || !row.notice) return review;
      // Independent work may precede a service-only notice. Combined work
      // must follow both verified delivery and any later work attempt.
      boundary = Math.max(boundary, row.notice.at);
    }
    const decision = decide(entry, row, issued, contacts, boundary);
    // Review outstanding service evidence separately. Neither its absence
    // nor a service-only contact authorizes a wake or another send.
    return {
      area,
      decision: decision === "notify" || decision === "recover" ? "verify" : decision,
      notice: verified ? "verified" : "unverified",
    };
  }

  const decisions = Array.from(areas, assess);
  const complete = decisions.every(
    ({ decision, notice }) =>
      notice !== "unverified" &&
      (decision === "held" || decision === "exhausted" || decision === "continued")
  );
  return { hold: record.hold, release: issued?.id ?? null, complete, rows: decisions };
}

export function checkResumption(register: string, log: string, input: string) {
  try {
    parse(register);
    return reconcile(
      readRegister(register),
      ledger.parse(parse(log)),
      snapshot.parse(parse(input))
    );
  } catch {
    throw new Error(INVALID);
  }
}

function readFile(path: string) {
  if (!lstatSync(path).isFile()) throw new Error(INVALID);
  return readFileSync(path, "utf8");
}

if (import.meta.main) {
  try {
    const args = Bun.argv.slice(2);
    if (args.length !== 2 || args[0] !== "--ledger" || !args[1]) throw new Error(INVALID);
    const file = registerPath(homedir(), process.env.OWNERS_FILE);
    const result = checkResumption(readFile(file), readFile(args[1]), await Bun.stdin.text());
    console.log(JSON.stringify(result));
    process.exitCode = result.complete ? 0 : 2;
  } catch {
    console.error(INVALID);
    process.exitCode = 1;
  }
}
