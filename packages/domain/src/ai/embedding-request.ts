/**
 * What an embedding service may say when a request fails (mt#6390).
 *
 * A request, a response body, a reason phrase and a transport error can each
 * carry the key or the address it was sent to, and these errors reach logs, tool
 * results and the embeddings health record. So an error holds the HTTP status,
 * and at most the machine codes a response names for itself.
 */
import { STATUS_CODES } from "node:http";
import { InternalUsageMeter } from "@minsky/domain/ai/internal-usage";

export interface EmbeddingRequestDeps {
  send: typeof sendEmbeddingRequest;
  meter: InternalUsageMeter;
}

export function createEmbeddingRequestDeps(): EmbeddingRequestDeps {
  return { send: sendEmbeddingRequest, meter: new InternalUsageMeter() };
}

/** A provider's or runtime's code: no digits, spaces or punctuation of an address or a key. */
const CODE_SHAPE = /^[A-Za-z][A-Za-z_.]{0,63}$/;

/** `value` when it is a machine code that does not hold the key, else undefined. */
export function machineCode(value: unknown, key: string): string | undefined {
  if (typeof value !== "string" || !CODE_SHAPE.test(value)) return undefined;
  return value.includes(key) ? undefined : value;
}

/** The status and its standard name, never the reason phrase the server sent. */
export function statusLine(status: number): string {
  return `${status} ${STATUS_CODES[status] ?? ""}`.trim();
}

/** A request or a body that did not arrive. A timeout keeps its name, which callers read. */
function lost(what: string, error: unknown, key: string): Error {
  const timedOut = error instanceof Error && error.name === "TimeoutError";
  const code = machineCode((error as { code?: unknown } | null)?.code, key);
  const reason = timedOut ? "timed out" : `failed${code ? ` (${code})` : ""}`;
  const failure = new Error(`${what} ${reason}`);
  if (timedOut) failure.name = "TimeoutError";
  return failure;
}

/** `fetch`, whose rejection can quote the request. */
export async function sendEmbeddingRequest(
  label: string,
  key: string,
  url: string,
  init: RequestInit
): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error) {
    throw lost(`${label}: the request`, error, key);
  }
}

/** The body of a successful answer. A parse error can quote it. */
export async function readEmbeddingBody<T>(label: string, key: string, res: Response): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch (error) {
    throw lost(`${label}: reading the response`, error, key);
  }
}

export interface RefusalCodes {
  code?: string;
  type?: string;
  status?: string;
}

/** The machine codes of a refusal's body, from `error` or from the body itself. */
export async function refusalCodes(res: Response, key: string): Promise<RefusalCodes> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    // intentional-swallow: the status already says the request was refused, and
    // the parse error can quote the body
    return {};
  }
  const outer = body as { error?: unknown } | null;
  const named = (outer?.error || outer) as Record<string, unknown> | null;
  return {
    code: machineCode(named?.code, key),
    type: machineCode(named?.type, key),
    status: machineCode(named?.status, key),
  };
}

/** ` - code=a, type=b` for the codes a refusal named, or nothing. */
export function describeCodes(codes: RefusalCodes): string {
  const parts = Object.entries(codes)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => `${name}=${value}`);
  return parts.length > 0 ? ` - ${parts.join(", ")}` : "";
}
