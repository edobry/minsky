import { log } from "@minsky/shared/logger";
import { z } from "zod";
import { isLoopbackUrl } from "@minsky/domain/deployment/loopback";

export const USAGE_MESSAGE = "internal-ai-usage.v1";

// Labels cross a logging boundary. Never log arbitrary model names, URLs, task kinds or IDs.
const operations = [
  "authorship-judge",
  "basis-calibration",
  "capability-replay",
  "cognition",
  "config-doctor",
  "detector-confirm",
  "detector-nomination",
  "embedding-latency",
  "field-compliance",
  "knowledge-index",
  "knowledge-search",
  "memory-index",
  "memory-search",
  "memory-similar",
  "principal-index",
  "principal-relevance",
  "principal-search",
  "review",
  "rule-suggestion",
  "similarity-search",
  "task-index",
  "task-search",
  "tool-index",
  "transcript-search",
  "transcript-summary",
  "transcript-turns",
  "unasked-direction",
  "unattributed",
] as const;
export type UsageOperation = (typeof operations)[number];

const models = [
  "claude-3-haiku-20240307",
  "claude-3-5-sonnet-20241022",
  "claude-haiku-4-5",
  "claude-haiku-4-5-20251001",
  "claude-haiku-5-5",
  "claude-opus-4-8",
  "claude-opus-5",
  "claude-opus-5-6",
  "claude-sonnet-4-6",
  "claude-sonnet-5",
  "claude-sonnet-5-6",
  "gpt-4",
  "gpt-4-turbo",
  "gpt-4o",
  "gpt-4o-mini",
  "gpt-4.1",
  "gpt-4.1-mini",
  "gpt-4.1-nano",
  "gemini-1.5-flash",
  "gemini-1.5-pro-latest",
  "gemini-embedding-001",
  "morph-v3-large",
  "morph-v3-small",
  "text-embedding-3-small",
  "text-embedding-3-large",
  "text-embedding-ada-002",
  "local-hash",
  "other",
] as const;

const count = z.number().int().nonnegative();
const tokens = count.nullable().catch(null);
export const usageEvent = z.object({
  atMs: count,
  kind: z.enum(["object", "embedding"]),
  route: z
    .enum(["local", "default-api", "loopback-api", "configured-api", "unknown"])
    .catch("unknown"),
  operation: z.enum(operations).catch("unattributed"),
  provider: z.enum(["openai", "anthropic", "google", "morph", "local", "other"]).catch("other"),
  model: z.enum(models).catch("other"),
  inputs: count,
  retry: z.boolean(),
  successful: z.boolean(),
  inputTokens: tokens,
  outputTokens: tokens,
  cacheReadTokens: tokens,
  cacheWriteTokens: tokens,
  totalTokens: tokens,
});

export type InternalUsageEvent = z.infer<typeof usageEvent>;
/** A loopback address may front a proxy. Classify the transport, never its billing. */
export function apiRoute(baseURL?: string): InternalUsageEvent["route"] {
  if (!baseURL) return "default-api";
  return isLoopbackUrl(baseURL) ? "loopback-api" : "configured-api";
}

export interface UsageContext {
  route?: InternalUsageEvent["route"];
  kind: InternalUsageEvent["kind"];
  operation?: UsageOperation;
  provider: string;
  model: string;
  inputs: number;
}
export type ReportedUsage = Partial<
  Pick<
    InternalUsageEvent,
    "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "totalTokens"
  >
>;

/** One recorder per logical request. Call once per completed attempt, including rejected attempts. */
export class InternalUsageMeter {
  constructor(
    private readonly write: (event: InternalUsageEvent) => void = (event) =>
      log.info(USAGE_MESSAGE, event),
    private readonly now: () => number = Date.now
  ) {}

  recorder(context: UsageContext) {
    let retry = false;
    return (successful: boolean, usage?: ReportedUsage) => {
      try {
        // Project explicitly before handing anything to the logger. A provider result can carry
        // untrusted or private fields even when its static type mentions only token counts.
        this.write(
          usageEvent.parse({
            atMs: this.now(),
            kind: context.kind,
            operation: context.operation,
            route: context.route ?? (context.provider === "local" ? "local" : "default-api"),
            provider: context.provider,
            model: context.model,
            inputs: context.inputs,
            retry,
            successful,
            inputTokens: usage?.inputTokens ?? null,
            outputTokens: usage?.outputTokens ?? null,
            cacheReadTokens: usage?.cacheReadTokens ?? null,
            cacheWriteTokens: usage?.cacheWriteTokens ?? null,
            totalTokens: usage?.totalTokens ?? null,
          })
        );
      } catch {
        // intentional-swallow: a failed logger must never retry or reject a model request.
      }
      retry = true;
    };
  }
}
