#!/usr/bin/env bun
/**
 * Before ending an ordinary batch or a status reply, supply the boundary ID
 * independently of the snapshot. Use a new ID for each such boundary.
 *
 * OWNERS_FILE="$register" bun --no-env-file scripts/supervisor-handover/queue.ts --boundary b1 < "$input"
 * Add --compare after b1 and supply {snapshot,review} to check a second list.
 * Review repeats area, holder, app, since and boundary and includes eligible
 * (a nonempty list of {id,fresh:true,evidence}). Only snapshot IDs are printed.
 * A valid comparison adds compared:true and missing (number absent from expected).
 *
 * Synthetic register:
 * {"demo":{"holder":"h1","app":"codex","phase":"active","since":"t1","log":[]}}
 * Synthetic input:
 * {"area":"demo","holder":"h1","app":"codex","since":"t1","boundary":"b1",
 *  "expected":["a1","a2"],"dispositions":[
 *    {"id":"a1","boundary":"b1","fresh":true,"state":"blocked","evidence":"e1","release":"r1"},
 *    {"id":"a2","boundary":"b1","fresh":true,"state":"eligible","evidence":"e2"}]}
 *
 * Derive expected from the entire work manifest before assigning dispositions.
 * Use opaque action IDs only. Every row attests that its evidence was rechecked
 * for this boundary under this tenure. Use distinct evidence references per
 * action. Done needs completion evidence, eligible means no executor, running
 * requires an executor ID, blocked a release condition reference and waiting
 * both an owner ID and a wake reference. A status check alone covers nothing.
 *
 * This checks supplied accounting, not the truth of an assertion or the
 * completeness of the manifest. The holder and coordinator must independently
 * verify both. Exit 0 permits a covered stop, 1 requires action or follow-up,
 * and 2 requires review. Only declared action IDs appear in the result.
 */
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { runOwner } from "./owner";

const ELIGIBLE = "eligible";
const RUNNING = "running";
const REVIEW = "review";
const token = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:@#-]{0,127}$/);
const reference = token.refine(
  (value) =>
    !/^(unknown|none|null|undefined|pending|uncertain|true|false|n\/a|tbd|status|scheduled|done|blocked|running|waiting|eligible)$/i.test(
      value
    )
);
const label = z.string().min(1);
const identity = {
  area: label,
  holder: label,
  app: z.literal("codex"),
  since: label,
  boundary: token,
};
const snapshot = z.strictObject({
  ...identity,
  expected: z.array(token).min(1),
  dispositions: z.array(z.unknown()),
});
const independent = z.strictObject({
  ...identity,
  eligible: z
    .array(z.strictObject({ id: token, fresh: z.literal(true), evidence: reference }))
    .min(1),
});
const comparison = z.strictObject({ snapshot, review: independent });
const common = { id: token, boundary: token, fresh: z.literal(true), evidence: reference };
const disposition = z.discriminatedUnion("state", [
  z.strictObject({ ...common, state: z.literal("done") }),
  z.strictObject({ ...common, state: z.literal(ELIGIBLE) }),
  z.strictObject({ ...common, state: z.literal(RUNNING), executor: reference }),
  z.strictObject({ ...common, state: z.literal("blocked"), release: reference }),
  z.strictObject({ ...common, state: z.literal("waiting"), owner: reference, wake: reference }),
]);
type Snapshot = z.infer<typeof snapshot>;
type Row = z.infer<typeof disposition>;
type Owner = { holder: string | null; app: string | null; phase: string; since: string };

function uncertain() {
  return { code: 2, report: { decision: REVIEW, eligible: [], running: [], review: [] } };
}

// JSON.parse silently accepts duplicate keys, even those written with different
// escape sequences. Each such collision removes a member separator on round trip.
// Skip quoted strings so evidence and register logs cannot affect the count.
function parseUnique(source: string): unknown {
  const value: unknown = JSON.parse(source);
  const members = (json: string) => json.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length;
  if (members(source) !== members(JSON.stringify(value))) throw new Error("Ambiguous JSON");
  return value;
}

async function owns(register: string, input: Snapshot) {
  function refuse(): never {
    throw new Error("Read only");
  }
  // Reuse the complete register validator. No command or file operation
  // comes from the snapshot, and this adapter cannot acquire the writer lock.
  await runOwner(["status"], {
    read: () => register,
    replace: refuse,
    isFile: refuse,
    tryLock: refuse,
    wait: refuse,
    unlock: refuse,
  });
  const owners = parseUnique(register) as Record<string, Owner>;
  const owner = owners[input.area];
  return (
    Object.hasOwn(owners, input.area) &&
    owner?.phase === "active" &&
    owner.app === input.app &&
    owner.holder === input.holder &&
    owner.since === input.since &&
    !Object.entries(owners).some(
      ([area, other]) =>
        area !== input.area && other.app === input.app && other.holder === input.holder
    )
  );
}

function independentIds(input: Snapshot, review: z.infer<typeof independent>) {
  if (
    review.area !== input.area ||
    review.app !== input.app ||
    review.holder !== input.holder ||
    review.since !== input.since ||
    review.boundary !== input.boundary
  )
    return;
  const ids = new Set(review.eligible.map((entry) => entry.id));
  const evidence = new Map(review.eligible.map((entry) => [entry.evidence, entry.id]));
  if (ids.size !== review.eligible.length || evidence.size !== ids.size) return;
  const reserved = new Set([...input.expected, ...ids, input.boundary]);
  for (const value of evidence.keys()) if (reserved.has(value)) return;
  for (const raw of input.dispositions) {
    const parsed = disposition.safeParse(raw);
    if (!parsed.success) continue; // assess reports malformed holder rows in snapshot order.
    const row = parsed.data;
    const citedFor = evidence.get(row.evidence);
    if (ids.has(row.evidence) || (citedFor !== undefined && citedFor !== row.id)) return;
  }
  return ids;
}

function assess(input: Snapshot, checks?: ReadonlySet<string>) {
  const declared = new Set<string>();
  const disputed = new Set<string>();
  const seen = new Set<string>();
  const rows = new Map<string, Row>();
  const evidence = new Map<string, string>();
  let undeclared = false;
  for (const id of input.expected) {
    if (declared.has(id)) disputed.add(id);
    declared.add(id);
  }
  for (const value of input.dispositions) {
    const id = typeof value === "object" && value !== null && "id" in value ? value.id : undefined;
    if (typeof id !== "string" || !declared.has(id)) {
      undeclared = true;
      continue;
    }
    if (seen.has(id)) disputed.add(id);
    seen.add(id);
    const result = disposition.safeParse(value);
    if (!result.success || result.data.boundary !== input.boundary) {
      disputed.add(id);
      continue;
    }
    const row = result.data;
    const previous = evidence.get(row.evidence);
    if (previous) {
      disputed.add(previous);
      disputed.add(id);
    }
    if (declared.has(row.evidence) || row.evidence === input.boundary) disputed.add(id);
    evidence.set(row.evidence, id);
    rows.set(id, row);
  }
  let missing = 0;
  for (const id of checks ?? []) {
    const state = rows.get(id)?.state;
    if (!declared.has(id)) missing++;
    else if (state !== ELIGIBLE && state !== RUNNING) disputed.add(id);
  }
  const eligible: string[] = [];
  const running: string[] = [];
  const review: string[] = [];
  for (const id of declared) {
    const row = rows.get(id);
    if (!row || disputed.has(id)) review.push(id);
    else if (row.state === ELIGIBLE) eligible.push(id);
    else if (row.state === RUNNING) running.push(id);
  }
  const decision =
    undeclared || review.length || missing
      ? REVIEW
      : eligible.length
        ? "continue"
        : running.length
          ? "follow"
          : "stop";
  return {
    code: decision === REVIEW ? 2 : decision === "stop" ? 0 : 1,
    report: { decision, eligible, running, review, ...(checks ? { compared: true, missing } : {}) },
  };
}

export async function runQueue(args: string[], register: string, stdin: string) {
  try {
    const [flag, boundary] = args;
    const compare = args.length === 3 && args[2] === "--compare";
    if ((!compare && args.length !== 2) || flag !== "--boundary") return uncertain();
    const raw = parseUnique(stdin);
    const pair = compare ? comparison.parse(raw) : undefined;
    const input = pair?.snapshot ?? snapshot.parse(raw);
    if (input.boundary !== boundary || !(await owns(register, input))) return uncertain();
    if (!pair) return assess(input);
    const ids = independentIds(input, pair.review);
    return ids ? assess(input, ids) : uncertain();
  } catch {
    // Validation errors may contain input or private register details.
    return uncertain();
  }
}

if (import.meta.main) {
  const path =
    process.env.OWNERS_FILE ??
    join(homedir(), ".local", "share", "minsky", "supervisor-handover", "owners.json");
  let result: Awaited<ReturnType<typeof runQueue>>;
  try {
    const stdin = await Bun.stdin.text();
    if (!lstatSync(path).isFile()) throw new Error("Invalid register");
    result = await runQueue(Bun.argv.slice(2), readFileSync(path, "utf8"), stdin);
  } catch {
    result = uncertain();
  }
  console.log(JSON.stringify(result.report));
  process.exitCode = result.code;
}
