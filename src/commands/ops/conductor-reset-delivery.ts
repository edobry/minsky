/** The Ops loop retains a material public change even without a live recipient.
 * Only a protected host may supply a project, an enrollment and a decision reader. */
import { isDeepStrictEqual } from "node:util";
import {
  readResetDayReference,
  type NoticeOutbox,
} from "../../../packages/domain/src/capacity/notice-outbox";
import {
  resetDayEvents,
  resetNoticeStateSchema,
  type ResetNoticeState,
} from "../../../packages/domain/src/capacity/codex-reset-notice";
import type { CoordinatorEvidence } from "../../../packages/domain/src/capacity/conductor-receipt";
import {
  grant,
  type InterchatGrant,
  type InterchatHost,
} from "../../../packages/domain/src/mesh/interchat/contract";
import { createInterchatPort } from "../../../packages/domain/src/mesh/interchat/service";
import { readPrivateReset } from "./reset-store";

export interface ResetService {
  readonly host: InterchatHost;
  readonly projectId: string;
  readonly serviceId: string;
  decision(replyRef: string): Promise<unknown>;
}

export interface ResetDaySource {
  read(): Promise<ResetNoticeState | null>;
  requestId(): string;
  readonly service?: ResetService;
}

export function localDaySource(service?: ResetService): ResetDaySource {
  return {
    read: () => readPrivateReset("notice", (value) => resetNoticeStateSchema.parse(value)),
    requestId: () => crypto.randomUUID(),
    service,
  };
}

const area = "conductor";
const scope = "reset-notice";

function permission(service: ResetService) {
  const { host, projectId, serviceId } = service;
  const parsed = grant.safeParse(host.currentGrant());
  if (!parsed.success) return;
  const g = parsed.data;
  const now = host.nowMs();
  if (
    g.projectId !== projectId ||
    g.area !== area ||
    g.scope !== scope ||
    g.principal.kind !== "service" ||
    g.principal.serviceId !== serviceId ||
    !g.actions.includes("status") ||
    !Number.isSafeInteger(now) ||
    now <= 0 ||
    now >= g.expiresAtMs
  )
    return;
  return g;
}

// A change of grant between checking, reserving and submitting cannot change the sender.
function portFor(service: ResetService, expected: InterchatGrant) {
  const { host } = service;
  return createInterchatPort({
    repository: host.repository,
    nowMs: () => host.nowMs(),
    currentOwner: (project, target) => host.currentOwner(project, target),
    currentGrant: () => (isDeepStrictEqual(expected, host.currentGrant()) ? expected : undefined),
  });
}

function sameSender(r: { projectId: string; serviceId: string }, service: ResetService) {
  return r.projectId === service.projectId && r.serviceId === service.serviceId;
}

/** Recommendation reads may only look up a request. A lost submit response, missing
 * enrollment or transfer cannot promote a reference to a receipt or a decision. */
export function localDayEvidence(dir: string, service?: ResetService): CoordinatorEvidence {
  return {
    async reference(eventId) {
      const entry = readResetDayReference(dir, eventId);
      if (!entry?.reservation) return null;
      const r = entry.reservation;
      if (!service || !sameSender(r, service)) throw new Error("Unbound notice reference");
      return {
        eventId,
        requestId: entry.requestId,
        submittedAt: r.submittedAt,
        expiresAtMs: r.expiresAtMs,
      };
    },
    port: {
      async status(input) {
        const g = service && permission(service);
        if (!service || !g) return { state: "unavailable" };
        return portFor(service, g).status(input);
      },
    },
    decision: async (replyRef) => service?.decision(replyRef),
  };
}

export async function captureResetDay(
  box: NoticeOutbox["resetDays"],
  source: ResetDaySource,
  now: () => number
) {
  const state = await source.read();
  const event = resetDayEvents(state, now()).at(-1);
  const change = state?.resetDayChanges?.at(-1);
  if (!change || !event?.eligible || event.evidenceUntil === null) return;
  const entry = box.stage(change, () => source.requestId());
  const { service } = source;
  if (!entry || !service) return;
  const g = permission(service);
  if (!g) return;
  const port = portFor(service, g);
  const { requestId, reservation } = entry;
  if (reservation) {
    if (sameSender(reservation, service) && now() < reservation.expiresAtMs) {
      await port.status({ requestId });
    }
    return;
  }

  const hour = event.at ? `Stated for ${new Date(event.at).toISOString()}` : "No stated hour";
  const body = `Codex reset day ${event.date} Pacific ${event.status}. ${hour}. No confirmed eligibility or refill. Review pace and preserve holds. No launch authorized.`;
  if (!g.actions.includes("submit") || Buffer.byteLength(body, "utf8") > g.maxBodyBytes) return;
  // Re-read the private marker after any delay in admission. A superseded request
  // is retained for audit but can never be launched by replaying an old snapshot.
  const checked = await source.read();
  if (!isDeepStrictEqual(checked?.resetDayChanges?.at(-1), entry.day)) return;
  const expiresAtMs = Math.min(g.expiresAtMs, event.evidenceUntil);
  const claimed = box.reserve(entry, () => {
    const submittedAt = now();
    const active = resetDayEvents(checked, submittedAt).at(-1);
    if (
      !active?.eligible ||
      active.eventId !== event.eventId ||
      active.evidenceUntil === null ||
      active.evidenceUntil < expiresAtMs ||
      !isDeepStrictEqual(permission(service), g)
    )
      return null;
    return { projectId: service.projectId, serviceId: service.serviceId, submittedAt, expiresAtMs };
  });
  if (!claimed) return;
  // No response, including a refusal, permits repeating this request.
  await port.submit({
    area,
    scope,
    requestId,
    sourceRef: `conductor:${requestId}`,
    body,
    expiresAtMs,
  });
}
