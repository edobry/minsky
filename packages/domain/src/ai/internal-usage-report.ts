import {
  USAGE_MESSAGE,
  usageEvent,
  type InternalUsageEvent,
} from "@minsky/domain/ai/internal-usage";

const tokenFields = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "totalTokens",
] as const;

function emptyCount(): { sum: number | null; reported: number } {
  return { sum: null, reported: 0 };
}

// The v4 Anthropic adapter passes input_tokens through as promptTokens. Its cache reads and
// writes are additional. OpenAI and Google count reads inside input. Google v4 does not expose
// its read count here. Morph's OpenAI-compatible transport alone establishes no cache semantics.
// Embedding APIs in use report no cache counters. Keep them unavailable, including local hashing.
function cacheReads({ provider, kind }: InternalUsageEvent) {
  if (kind === "embedding") return "unavailable";
  if (provider === "anthropic") return "additional";
  if (provider === "openai" || provider === "google") return "included";
  return "unknown";
}

function newRow(event: InternalUsageEvent) {
  return {
    kind: event.kind,
    operation: event.operation,
    provider: event.provider,
    route: event.route,
    model: event.model,
    cacheReads: cacheReads(event),
    attempts: 0,
    successful: 0,
    failed: 0,
    retries: 0,
    inputs: 0,
    unknownUsage: 0,
    inputTokens: emptyCount(),
    outputTokens: emptyCount(),
    cacheReadTokens: emptyCount(),
    cacheWriteTokens: emptyCount(),
    totalTokens: emptyCount(),
  };
}

const DIAGNOSTIC_PREFIX = `info: ${USAGE_MESSAGE} `;

/** Streaming aggregate over existing log records. No raw lines or per-request history retained. */
export class InternalUsageReport {
  private readonly rows = new Map<string, ReturnType<typeof newRow>>();
  private malformed = 0;

  constructor(
    private readonly fromMs: number,
    private readonly toMs: number
  ) {
    if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs >= toMs) {
      throw new RangeError("Expected a nonempty [from, to) interval in epoch milliseconds");
    }
  }

  addLine(line: string): void {
    const diagnostic = line.startsWith(DIAGNOSTIC_PREFIX);
    if (!diagnostic && !line.includes(USAGE_MESSAGE)) return;
    let record: unknown;
    try {
      record = JSON.parse(diagnostic ? line.slice(DIAGNOSTIC_PREFIX.length) : line);
    } catch {
      // A malformed record may contain unrelated private data. Count it without echoing it.
      this.malformed++;
      return;
    }
    if (
      diagnostic ||
      (record &&
        typeof record === "object" &&
        "message" in record &&
        record.message === USAGE_MESSAGE)
    ) {
      this.add(record);
    }
  }

  add(record: unknown): void {
    const parsed = usageEvent.safeParse(record);
    if (!parsed.success) {
      this.malformed++;
      return;
    }
    const event = parsed.data;
    if (event.atMs < this.fromMs || event.atMs >= this.toMs) return;

    const key = [event.kind, event.operation, event.provider, event.model, event.route].join("/");
    const row = this.rows.get(key) ?? newRow(event);
    row.attempts++;
    row.inputs += event.inputs;
    if (event.successful) row.successful++;
    else row.failed++;
    if (event.retry) row.retries++;
    if (event.inputTokens === null || (event.kind === "object" && event.outputTokens === null)) {
      row.unknownUsage++;
    }
    for (const field of tokenFields) {
      const value = event[field];
      if (value === null) continue;
      row[field].sum = (row[field].sum ?? 0) + value;
      row[field].reported++;
    }
    this.rows.set(key, row);
  }

  result() {
    return {
      fromMs: this.fromMs,
      toMs: this.toMs,
      malformed: this.malformed,
      coverage: {
        interval: "attempt completion in [fromMs, toMs)",
        includes: [
          "structured generation",
          "OpenAI and Gemini embeddings",
          "local hash embeddings",
        ],
        excludes: [
          "direct SDK calls",
          "text and streaming completions",
          "reviewer service and agent subscriptions",
          "preflight failures and retries outside provider adapters",
          "default one-shot CLI and interactive terminal logs",
          "filtered, unavailable or uncollected logs",
        ],
        counting:
          "Inputs include retries. OpenAI batches count once. Gemini sends each item separately.",
        crossProviderInputTotalsComparable: false,
        inputAccounting:
          "Do not sum raw input across providers. Anthropic reports cache reads and creation separately. OpenAI and Google include reads in input. Morph cache accounting is unknown.",
        usage:
          "Unknown means missing input or required output. Each sum covers only reported attempts.",
        routing:
          "Local hash, default, loopback and configured APIs count separately. Proxies can hide the backend.",
        pricing: "No prices, billing mode or allowance inferred.",
      },
      rows: [...this.rows.values()],
    };
  }
}
