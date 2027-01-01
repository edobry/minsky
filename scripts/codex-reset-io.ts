/** Anonymous public status transport and private on-disk cursor for the enrolled Ops child. */
import {
  readPrivateReset,
  writePrivateReset,
  type ResetCacheIo,
} from "../src/commands/ops/reset-store";
export type { ResetCacheIo } from "../src/commands/ops/reset-store";
import {
  RESET_NOTICE_MAX_BACKOFF_MS,
  resetNoticeStateSchema,
  type ResetNoticeState,
  type updateResetNotice,
} from "@minsky/domain/capacity/codex-reset-notice";

export type ResetTransportResult = Parameters<typeof updateResetNotice>[1];

const STATUS_URL = "https://codex-resets.com/api/v1/status";
const BEACON_URL = "https://resetbeacon.com/api/forecast";
const EVIDENCE_URL = "https://resetbeacon.com/api/v1/evidence?limit=20";
const MAX_BYTES = 64 * 1024;
// Leave room in the 10s network budget to close the stream and return the outcome.
const DEADLINE_MS = 8_000;
const NETWORK_ERROR = { kind: "error", reason: "network" } as const;
const INVALID = { kind: "error", reason: "invalid" } as const;
const TOO_LARGE = { kind: "error", reason: "too-large" } as const;

function retryAfter(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  const seconds = /^\d+$/.test(header);
  const at = seconds ? now + Number(header) * 1000 : Date.parse(header);
  // Reject partial and locale-dependent dates accepted by Date.parse (including "-1").
  if (!seconds && new Date(at).toUTCString() !== header) return undefined;
  return at > now ? Math.min(at, now + RESET_NOTICE_MAX_BACKOFF_MS) : undefined;
}

function parseBytes(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

type RequestStatus = (url: string, init: BunFetchRequestInit) => Promise<Response>;
type FetchArguments = [
  now: number,
  request?: RequestStatus,
  timeoutSignal?: (ms: number) => AbortSignal,
  env?: Readonly<Record<string, string | undefined>>,
];

export function fetchResetStatus(...args: FetchArguments): Promise<ResetTransportResult> {
  return fetchPublicStatus(STATUS_URL, ...args);
}

export function fetchResetBeacon(...args: FetchArguments): Promise<ResetTransportResult> {
  return fetchPublicStatus(BEACON_URL, ...args);
}

export function fetchResetEvidence(...args: FetchArguments): Promise<ResetTransportResult> {
  return fetchPublicStatus(EVIDENCE_URL, ...args);
}

/** One request. Retries, payload validation and scheduling belong to the reducer. */
async function fetchPublicStatus(
  url: typeof STATUS_URL | typeof BEACON_URL | typeof EVIDENCE_URL,
  now: number,
  request: RequestStatus = fetch,
  timeoutSignal: (ms: number) => AbortSignal = (ms) => AbortSignal.timeout(ms),
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<ResetTransportResult> {
  // Bun can inherit proxy credentials from the environment even with credentials omitted.
  if (Object.keys(env).some((key) => /^(https?|all)_proxy$/i.test(key) && env[key])) {
    return NETWORK_ERROR;
  }
  const signal = timeoutSignal(DEADLINE_MS);
  if (signal.aborted) return NETWORK_ERROR;
  const deadline = Promise.withResolvers<never>();
  const abort = () => deadline.reject(new Error("Reset status deadline"));
  signal.addEventListener("abort", abort, { once: true });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const pending = request(url, {
      method: "GET",
      headers: { Accept: "application/json", "Accept-Encoding": "identity" },
      credentials: "omit",
      redirect: "error",
      signal,
      tls: { rejectUnauthorized: true },
      verbose: false,
    });
    const response = await Promise.race([pending, deadline.promise]);
    reader = response.body?.getReader();
    if (response.redirected || (response.url && response.url !== url)) {
      return { kind: "error", reason: "http" };
    }
    const { status, headers } = response;
    if (status !== 200) {
      const retryAt = retryAfter(headers.get("retry-after"), now);
      return {
        kind: "error",
        reason: status === 429 ? "rate-limit" : "http",
        ...(retryAt === undefined ? {} : { retryAt }),
      };
    }
    if (!reader || !/^application\/json(?:\s*;|$)/i.test(headers.get("content-type") ?? "")) {
      return INVALID;
    }
    if (Number(headers.get("content-length")) > MAX_BYTES) return TOO_LARGE;
    const bytes = new Uint8Array(MAX_BYTES);
    let length = 0;
    for (;;) {
      const chunk = await Promise.race([reader.read(), deadline.promise]);
      if (chunk.done) break;
      if (length + chunk.value.byteLength > MAX_BYTES) return TOO_LARGE;
      bytes.set(chunk.value, length);
      length += chunk.value.byteLength;
    }
    try {
      return { kind: "ok", payload: parseBytes(bytes.subarray(0, length)) };
    } catch {
      // intentional-swallow: a parser diagnostic can contain untrusted response text.
      return INVALID;
    }
  } catch {
    // intentional-swallow: network exceptions can contain credentials or response data.
    return NETWORK_ERROR;
  } finally {
    signal.removeEventListener("abort", abort);
    // Cancellation must not extend the deadline, including for an uncooperative source.
    void reader?.cancel().catch(() => undefined);
  }
}

export async function readResetCache(io?: ResetCacheIo): Promise<ResetNoticeState | null> {
  return readPrivateReset("notice", (v) => resetNoticeStateSchema.parse(v), io);
}

export async function writeResetCache(state: ResetNoticeState, io?: ResetCacheIo) {
  return writePrivateReset("notice", state, (v) => resetNoticeStateSchema.parse(v), io);
}
