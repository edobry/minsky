import { isDeepStrictEqual } from "node:util";
import {
  grant,
  lookup,
  storedMessage,
  submission,
  type InterchatGrant,
  type InterchatHost,
  type InterchatPort,
  type InterchatResult,
} from "./contract";
import { projectMessage } from "./projection";

// Check the original object before a parser can drop a selector, evaluate a getter or coerce it.
function plainInput(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Reflect.ownKeys(value).every((key) => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return typeof key === "string" && field?.enumerable === true && "value" in field;
  });
}

function active(proof: InterchatGrant, now: number): boolean {
  return Number.isSafeInteger(now) && now > 0 && now < proof.expiresAtMs;
}

export function createInterchatPort(host: InterchatHost): InterchatPort {
  async function execute(action: "submit" | "status", input: unknown): Promise<InterchatResult> {
    const unavailable = { state: "unavailable" } as const;
    try {
      if (!plainInput(input)) return unavailable;
      const permission = grant.safeParse(host.currentGrant());
      if (!permission.success) return unavailable;
      const proof = permission.data;
      const now = host.nowMs();
      if (!proof.actions.includes(action) || !active(proof, now)) return unavailable;

      const request = action === "submit" ? submission.parse(input) : undefined;
      const { requestId } = request ?? lookup.parse(input);
      let result;
      if (request) {
        if (
          request.area !== proof.area ||
          request.scope !== proof.scope ||
          request.expiresAtMs <= now ||
          request.expiresAtMs > proof.expiresAtMs ||
          Buffer.byteLength(request.body, "utf8") > proof.maxBodyBytes
        ) {
          return unavailable;
        }
        result = await host.repository.insertOrRead(request, structuredClone(proof));
      } else {
        result = await host.repository.read({ requestId }, structuredClone(proof));
      }

      const currentGrant = host.currentGrant();
      const observed = host.nowMs();
      if (!active(proof, observed) || observed < now || !isDeepStrictEqual(proof, currentGrant)) {
        return unavailable;
      }
      if (result === "conflict" && action === "submit") return { state: "conflict" };
      const message = storedMessage.parse(result);
      if (
        message.projectId !== proof.projectId ||
        message.requestId !== requestId ||
        message.area !== proof.area ||
        message.scope !== proof.scope ||
        !isDeepStrictEqual(message.principal, proof.principal) ||
        (request && message.expiresAtMs !== request.expiresAtMs)
      ) {
        return unavailable;
      }
      const view = projectMessage(message, observed, (project, area) =>
        host.currentOwner(project, area)
      );
      if (!isDeepStrictEqual(proof, host.currentGrant())) return unavailable;
      const returnedAt = host.nowMs();
      return returnedAt >= observed && active(proof, returnedAt) ? view : unavailable;
    } catch {
      // intentional-swallow: errors can contain the original text or a lost commit result.
      return unavailable;
    }
  }

  return {
    submit: (input) => execute("submit", input),
    status: (input) => execute("status", input),
  };
}
