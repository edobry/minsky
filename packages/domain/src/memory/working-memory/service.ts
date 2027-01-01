import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { TEXT_LIMIT } from "../../compact-note/after-compaction";
import {
  checkpoint,
  evidence,
  permission,
  request,
  type Checkpoint,
  type Decision,
  type Evidence,
  type Host,
  type Permission,
  type Result,
} from "./contract";

const WARNING =
  "This is a checkpoint. Recheck permissions and running work before acting. " +
  "An authority reference grants nothing.";
// A caller must never attach its own details to the response another parent receives.
const verify = Object.freeze({ state: "verify" } as const);
const withheld = { result: verify } as const;

function plain(value: unknown) {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return (
    (proto === Object.prototype || proto === null) &&
    Reflect.ownKeys(value).every((key) => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return typeof key === "string" && field?.enumerable === true && "value" in field;
    })
  );
}

function sameTenure(owner: Permission["owner"], previous: Permission["owner"]) {
  return (
    owner.holderApp === previous.holderApp &&
    owner.holderId === previous.holderId &&
    owner.tenure === previous.tenure &&
    owner.appointmentRevision >= previous.appointmentRevision
  );
}

function validHead(permit: Permission, head: Checkpoint | null) {
  const { operation, owner } = permit;
  if (!head) return operation.action === "save" && operation.expectedRevision === 0;
  if (head.state === "retired" || !isDeepStrictEqual(head.scope, permit.scope)) return false;
  if (operation.action !== "resume" && operation.expectedRevision !== head.revision) return false;
  if (operation.action === "transfer") {
    // A cancelled handoff can advance the register without changing the tenure.
    // The lock must independently attest the actual predecessor and saved revision.
    return (
      sameTenure(operation.from, head.owner) &&
      owner.tenure > operation.from.tenure &&
      owner.appointmentRevision > operation.from.appointmentRevision
    );
  }
  if (operation.action === "resume") return isDeepStrictEqual(head.owner, owner);
  // Refresh or withdraw stale work without exposing it to a changed appointment.
  return sameTenure(owner, head.owner);
}

function complete({ facts }: Evidence) {
  const kinds = facts.map((fact) => fact.kind);
  type Kind = (typeof kinds)[number];
  const count = (kind: Kind) => kinds.filter((value) => value === kind).length;
  // Each category has either one or more live sources or one verified absence.
  const covered = (kind: Kind, absence: Kind) => count(absence) === (kinds.includes(kind) ? 0 : 1);
  return (
    new Set(facts.map((fact) => fact.id)).size === facts.length &&
    count("goal") === 1 &&
    count("next") === 1 &&
    kinds.includes("open") &&
    covered("constraint", "no-constraints") &&
    covered("decision", "no-decisions") &&
    covered("observed", "no-running-work")
  );
}

function index({ facts, position }: Evidence) {
  // Include the exact projection so a changed summary under a reused version also stops
  // recovery. The digest checks consistency. Only the host can attest visibility.
  const digest = createHash("sha256").update(JSON.stringify({ position, facts })).digest("hex");
  return {
    position,
    digest,
    references: facts.map(({ id, kind, version }) => ({ id, kind, version })),
  };
}

function decide(
  permit: Permission,
  head: Checkpoint | null,
  view: Evidence,
  writtenAtMs: number,
  deliver: Host["deliver"]
): Decision {
  const { scope, owner, operation } = permit;
  if (
    !isDeepStrictEqual(scope, view.scope) ||
    !isDeepStrictEqual(owner, view.owner) ||
    !complete(view)
  ) {
    return withheld;
  }
  const revision = operation.action === "resume" ? head?.revision : (head?.revision ?? 0) + 1;
  if (!revision || !Number.isSafeInteger(revision)) return withheld;
  const output = {
    state: "resumed",
    revision,
    warning: WARNING,
    position: view.position,
    facts: view.facts,
  } as const;
  if (Buffer.byteLength(JSON.stringify(output), "utf8") > TEXT_LIMIT) return withheld;

  const content = index(view);
  if (operation.action !== "save") {
    if (
      !head ||
      head.state !== "active" ||
      head.digest !== content.digest ||
      !isDeepStrictEqual(head.position, content.position) ||
      !isDeepStrictEqual(head.references, content.references)
    )
      return withheld;
    if (operation.action === "resume") {
      // Resume never appends. Complete the private handoff under the read locks.
      // A later commit failure may lose the receipt, never send the packet again.
      if (deliver(output) !== true) return withheld;
      return { result: { state: "resumed", revision } };
    }
  }
  return {
    result: { state: operation.action === "transfer" ? "transferred" : "saved", revision },
    append: { scope, owner, revision, writtenAtMs, state: "active", ...content },
  };
}

/** Bind once to a trusted host. The checkpoint does not authenticate the conversation. */
export function createWorkingMemory(host: Host) {
  return async (input: unknown): Promise<Result> => {
    try {
      if (!plain(input)) return verify;
      const requested = request.parse(input);
      const permit = permission.parse(host.current());
      const { operation, scope, owner } = permit;
      const allowed =
        operation.action === "transfer"
          ? { action: operation.action, expectedRevision: operation.expectedRevision }
          : operation;
      if (!isDeepStrictEqual(requested, allowed)) return verify;

      let now = 0;
      let valid = true;
      function fresh() {
        const previous = now;
        now = host.nowMs();
        valid =
          valid &&
          Number.isSafeInteger(now) &&
          now > 0 &&
          now >= previous &&
          now < permit.expiresAtMs &&
          isDeepStrictEqual(host.current(), permit);
        return valid;
      }
      if (!fresh()) return verify;
      let offered = false;
      const result = await host.repository.run(
        structuredClone(permit),
        fresh,
        async (raw, resolve) => {
          if (!fresh()) return withheld;
          const head = raw === null ? null : checkpoint.parse(raw);
          if (!validHead(permit, head) || (head && head.writtenAtMs > now)) return withheld;
          // Withdrawal must not require reading the sources it is intended to protect.
          if (operation.action === "retire") {
            const revision = operation.expectedRevision + 1;
            if (!Number.isSafeInteger(revision)) return withheld;
            return {
              result: { state: "retired", revision },
              append: { scope, owner, revision, writtenAtMs: now, state: "retired" },
            };
          }
          const view = evidence.parse(await resolve());
          if (!fresh()) return withheld;
          return decide(permit, head, view, now, (brief) => {
            if (offered || !fresh()) return false;
            offered = true;
            return host.deliver(brief);
          });
        }
      );
      return fresh() ? result : verify;
    } catch {
      // intentional-swallow: validation and database failures may include source contents.
      // An interrupted commit requires reconciliation from a fresh read, never a retry here.
      return verify;
    }
  };
}
