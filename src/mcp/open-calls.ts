/**
 * Which HTTP connections have a request in progress (mt#5879).
 *
 * The idle reaper judges a connection by the last thing the client SENT. A client waiting on a
 * long tool call sends nothing, so without this record the server closed the connection under a
 * running call and its reply had nowhere to go.
 *
 * A request is counted on its own HTTP response: it stops counting when that response closes,
 * which happens both when the reply has been sent and when the client goes away. An abandoned
 * client therefore cannot keep a connection alive.
 */

/** JSON-RPC request id. */
export type OpenCallId = string | number;

/** The two parts of an HTTP response this module needs. */
export interface CallResponse {
  readonly destroyed?: boolean;
  once(event: "close", listener: () => void): unknown;
}

/** Sent to a caller whose connection the server closes while its request is still running. */
export const CLOSED_DURING_CALL_MESSAGE =
  "The Minsky server closed the connection while this call was still in progress. The call may " +
  "have taken effect: check the current state before repeating it.";

/** Ids of the JSON-RPC requests in a POST body; notifications and responses have none. */
export function requestIdsIn(body: unknown): OpenCallId[] {
  const messages = Array.isArray(body) ? body : [body];
  const ids: OpenCallId[] = [];
  for (const message of messages) {
    if (typeof message !== "object" || message === null) continue;
    const { id, method } = message as { id?: unknown; method?: unknown };
    if (typeof method !== "string") continue;
    if (typeof id === "string" || typeof id === "number") ids.push(id);
  }
  return ids;
}

interface OpenCall {
  ids: OpenCallId[];
  closed: Promise<void>;
}

export class OpenCalls<TConnection extends object> {
  private readonly calls = new WeakMap<TConnection, Set<OpenCall>>();

  /** Count the requests in `body` against `connection` until `response` closes. */
  track(connection: TConnection, body: unknown, response: CallResponse, onEnded: () => void): void {
    const ids = requestIdsIn(body);
    // A response that is already gone will never emit "close" again.
    if (ids.length === 0 || response.destroyed) return;

    const open = this.calls.get(connection) ?? new Set<OpenCall>();
    this.calls.set(connection, open);

    let markClosed: () => void = () => {};
    const closed = new Promise<void>((resolve) => {
      markClosed = resolve;
    });
    const call: OpenCall = { ids, closed };
    open.add(call);
    response.once("close", () => {
      open.delete(call);
      onEnded();
      markClosed();
    });
  }

  isBusy(connection: TConnection): boolean {
    return (this.calls.get(connection)?.size ?? 0) > 0;
  }

  pendingIds(connection: TConnection): OpenCallId[] {
    return [...(this.calls.get(connection) ?? [])].flatMap((call) => call.ids);
  }

  /** Resolves once every response now open on `connection` has closed. */
  async whenAllClosed(connection: TConnection): Promise<void> {
    await Promise.all([...(this.calls.get(connection) ?? [])].map((call) => call.closed));
  }
}
