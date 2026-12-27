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
  step: ref,
};
const member = z.strictObject({ ...binding, suspended: z.boolean() });
const release = z.strictObject({ hold: ref, id: ref, by: thread, since: ref, at: time });
const serviceRecipients = z.array(ref).min(1).optional();
const serviceSend = z.strictObject({
  since: binding.since,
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
const evidence = {
  ...binding,
  release: ref,
  fresh: z.literal(true),
  checkedAt: time,
  contacts: z.array(ref),
  proof,
  notice: z.strictObject({ attempt: proof, turn: proof, item: proof, at: time }).optional(),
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

function workAfter(entry: Member, row: Observation, issued: Release, contacts: Attempt[]) {
  if (
    row.holder !== entry.holder ||
    row.since !== entry.since ||
    row.step !== entry.step ||
    row.release !== issued.id ||
    row.contacts.length !== contacts.length
  )
    return undefined;

  let boundary = entry.since ? Math.max(issued.at, Date.parse(entry.since)) : issued.at;
  let workBoundary = boundary;
  for (const [index, sent] of contacts.entries()) {
    if (
      sent.holder !== entry.holder ||
      sent.release !== issued.id ||
      sent.at <= boundary ||
      sent.id !== row.contacts[index]
    )
      return undefined;
    boundary = sent.at;
    // A service-only notice may arrive after the work has already been verified.
    if (sent.service?.mode === "notice") continue;
    // A follow-up can be sent before an earlier combined release arrives.
    workBoundary = Math.max(workBoundary, boundary);
    if (sent.service?.mode === "combined" && row.notice?.attempt === sent.id) {
      workBoundary = Math.max(workBoundary, row.notice.at);
    }
  }
  if (row.checkedAt <= boundary) return undefined;
  return workBoundary;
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
  if (row.notice) refs.push(row.notice.item);
  if ("first" in row) refs.push(row.first.proof);
  if (row.state === "continued") {
    refs.push(row.next.proof);
    if (row.restored) refs.push(row.restored);
  }
  return refs;
}

// Conductor records the intended send first, then the transport result. The
// recipient observation must independently match the attempt in the message.
// Turn IDs alone are ambiguous when a notice joins work already in progress.
function receivedNotice(row: Observation, contacts: Attempt[]) {
  const notice = row.notice;
  const sends = contacts.filter((contact) => contact.service);
  const sent = sends[0];
  const service = sent?.service;
  if (!notice || sends.length !== 1 || !sent || !service?.returned) return false;
  return (
    service.since === row.since &&
    service.returned.target === row.holder &&
    service.returned.turn === notice.turn &&
    sent.id === notice.attempt &&
    notice.at >= sent.at &&
    notice.at <= row.checkedAt
  );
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
    rows.some((row) => row.notice && !service.has(row.area)) ||
    repeated([record.hold, facts.release, ...attempts.map((a) => a.id)]).size > 0;
  // A bad row cannot make another one disappear. Retain identifiable bad
  // observations as conflicts for that area, and flag unplaced ones globally.
  const labels = facts.observations.map((raw) => z.object({ area: ref }).safeParse(raw));
  const ambiguous = labels.some((item) => !item.success || !areas.has(item.data.area));
  // Many areas can share one quota hold. A delivery turn can also contain
  // multiple messages. Neither is a message ID, an attempt or a work result.
  const turns = new Set(rows.flatMap((row) => (row.notice ? [row.notice.turn] : [])));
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

  const conversations = new Set([issued?.by, ...members.map((member) => member.holder)]);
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
      !current(owners, area, entry.holder, entry.since)
    )
      return review;
    const row = rows.find((o) => o.area === area);
    const count = labels.filter((item) => item.success && item.data.area === area).length;
    if (
      count !== 1 ||
      !row ||
      proofs(row).some((p) => duplicates.has(p)) ||
      (row.notice && duplicates.has(row.notice.turn)) ||
      (row.state === "held" && service.has(area) && duplicates.has(row.otherHold))
    )
      return review;
    const contacts = attempts.filter((a) => a.area === area);
    const boundary = workAfter(entry, row, issued, contacts);
    if (boundary === undefined) return review;
    const decision = decide(entry, row, issued, contacts, boundary);
    if (!service.has(area)) return { area, decision };
    const verified =
      row.notice &&
      !conversations.has(row.notice.item) &&
      !conversations.has(row.notice.turn) &&
      !conversations.has(row.notice.attempt) &&
      receivedNotice(row, contacts);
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
