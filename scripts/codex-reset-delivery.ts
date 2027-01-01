#!/usr/bin/env bun
/** Foreground, single-consumer handoff to the existing local supervisor. No provider calls. */
import { watch } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { readPrivateReset, writePrivateReset } from "../src/commands/ops/reset-store";
import { readResetCache } from "./codex-reset-io";
import type { ResetNews, ResetNoticeState } from "@minsky/domain/capacity/codex-reset-notice";

const stamp = z.int().nonnegative();
const receiptSchema = z
  .strictObject({
    seq: z.int().positive(),
    post: z.string().regex(/^[1-9]\d{0,19}$/),
    detectedAt: stamp,
    receivedAt: stamp,
  })
  .refine((r) => r.receivedAt >= r.detectedAt);
type Receipt = z.infer<typeof receiptSchema>;
const reference = (x: Pick<ResetNews, "post" | "seq" | "detectedAt">) =>
  [x.seq, x.post, x.detectedAt].join("-");
const RECEIPT = "newsReceipt";
const MINUTE = 60_000;
const invalid = "Cannot reconcile the local announcement and its receipt.";

export function pendingResetNews(
  state: ResetNoticeState | null,
  last: Receipt | null,
  now: number
) {
  const rows = state?.bulletin?.events ?? [];
  const first = rows[0],
    end = rows.at(-1);
  if (
    (last &&
      (!end ||
        last.seq > end.seq ||
        last.receivedAt > now ||
        (first && first.seq <= last.seq && !rows.some((x) => reference(x) === reference(last))))) ||
    rows.some((x) => x.detectedAt > now)
  )
    throw new Error(invalid);
  const cursor = last?.seq ?? 0;
  const items = rows
    .filter((x) => x.seq > cursor)
    .map((x) => ({
      ...x,
      sourceUrl: `https://x.com/thsottiaux/status/${x.post}`,
      coverage: "unknown" as const,
      ...(x.minutes === undefined
        ? {}
        : { remainingMs: Math.max(0, x.publishedAt + x.minutes * MINUTE - now) }),
    }));
  return {
    items,
    gap: !!first && first.seq > cursor + 1,
    receipt: items.length && end ? reference(end) : null,
    lastReceivedAt: last?.receivedAt ?? null,
  };
}
/** The caller submits the observed batch ID only after handling the message. A later event
 * must remain pending, even if Ops replaced the file before the acknowledgment arrived. */
export function acknowledgeNews(
  state: ResetNoticeState | null,
  last: Receipt | null,
  token: string,
  now: number
) {
  const news = pendingResetNews(state, last, now);
  if (last && reference(last) === token) return last;
  const item = news.items.find((x) => reference(x) === token);
  if (!item) throw new Error(invalid);
  const { seq, post, detectedAt } = item;
  return receiptSchema.parse({ seq, post, detectedAt, receivedAt: now });
}

type Pending = ReturnType<typeof pendingResetNews>;
interface Reader {
  read(): Promise<Pending>;
  listen(signal: () => void, fail: () => void): () => void;
  deadline(end: () => void): () => void;
}
/** Listen before the first read to close the read/subscribe race. Reconcile once more
 * on timeout. A burst while a read is pending requires one more read, not another sender. */
export async function waitForNews(io: Reader): Promise<Pending> {
  let wake = Promise.withResolvers<void>();
  let closed = false;
  let failed = false;
  const signal = () => wake.resolve();
  const stop = io.listen(signal, () => {
    failed = true;
    signal();
  });
  try {
    const clear = io.deadline(() => {
      closed = true;
      signal();
    });
    try {
      for (;;) {
        const final = closed;
        const next = await io.read();
        if (failed) throw new Error("Reset listener unavailable");
        if (next.receipt || final) return next;
        await wake.promise;
        wake = Promise.withResolvers<void>();
      }
    } finally {
      clear();
    }
  } finally {
    stop();
  }
}

const readReceipt = () => readPrivateReset(RECEIPT, (x) => receiptSchema.parse(x));
const readPending = async () => {
  const last = await readReceipt();
  return pendingResetNews(await readResetCache(), last, Date.now());
};

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--pending") return readPending();
  const [mode, arg, execute] = args;
  if (mode === "--received" && args.length === 3 && execute === "--execute" && arg) {
    const last = await readReceipt();
    const receipt = acknowledgeNews(await readResetCache(), last, arg, Date.now());
    if (receipt !== last) await writePrivateReset(RECEIPT, receipt, (x) => receiptSchema.parse(x));
    return receipt;
  }
  if (
    mode !== "--wait" ||
    args.length !== 2 ||
    !arg ||
    !/^\d+$/.test(arg) ||
    Number(arg) < 1 ||
    Number(arg) > 3600
  )
    throw new Error("Use --pending, --wait SECONDS or --received RECEIPT --execute");
  return waitForNews({
    read: readPending,
    listen: (signal, fail) => {
      const stream = watch(join(homedir(), ".local/state/minsky/conductor"), (_event, filename) => {
        if (!filename || filename === "codex-reset-notice.json") signal();
      });
      stream.on("error", fail);
      return () => stream.close();
    },
    deadline: (end) => {
      const timeout = setTimeout(end, Number(arg) * 1000);
      return () => clearTimeout(timeout);
    },
  });
}
if (import.meta.main) {
  try {
    console.log(JSON.stringify(await main(Bun.argv.slice(2))));
  } catch {
    // A read or watcher error might include a private path. Unavailability is not no news.
    console.error("Reset delivery unavailable. Check the private cache, command and receipt.");
    process.exitCode = 1;
  }
}
