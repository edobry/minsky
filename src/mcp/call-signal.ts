/**
 * When a tool should stop what it started (mt#3881).
 *
 * The library's own request signal fires for two things. One is the client cancelling the call. The
 * other is the connection closing, which happens when the server shuts down or drops a client that
 * has been idle. Only the first is somebody giving up: a push that is cut off by a server restart
 * can still land, and stopping it would waste the tests it has run.
 */
import { SdkError, SdkErrorCode } from "@modelcontextprotocol/server";

function isConnectionClosed(reason: unknown): boolean {
  return reason instanceof SdkError && reason.code === SdkErrorCode.ConnectionClosed;
}

/**
 * Fires when the client cancels the call, and not when the connection closes. A request without a
 * signal, as tests hand to the tool handler directly, cannot be cancelled.
 */
export function clientCancelSignal(requestSignal?: AbortSignal): AbortSignal | undefined {
  if (!requestSignal) return undefined;
  const cancel = new AbortController();
  const forward = (): void => {
    if (!isConnectionClosed(requestSignal.reason)) cancel.abort(requestSignal.reason);
  };
  if (requestSignal.aborted) forward();
  else requestSignal.addEventListener("abort", forward, { once: true });
  return cancel.signal;
}
