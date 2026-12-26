/**
 * An Antigravity transcript carries its own origin hints. A separate review binds
 * a coverage check to the ordered export and each author judgment to a full step.
 * These are audit records only and confer no authority on a caller.
 */
import { createHash } from "node:crypto";
import { z } from "zod";

import { readAntigravitySteps, type AntigravityStep } from "../transcripts/antigravity-steps";
import { parseJsonlLine } from "../transcripts/transcript-line-fields";
import type { AuditChat, AuditMessage } from "./messages";

const evidence = z.string().trim().min(1);
const attribution = z.strictObject({
  origin: z.enum(["human", "peer", "worker", "hook"]),
  evidence,
});
const reviewSchema = z.strictObject({
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  coverage: evidence,
  omissions: z.record(z.string(), evidence).optional(),
  origins: z.record(z.string(), attribution),
});

type Attribution = z.infer<typeof attribution>;
type Origin = Attribution["origin"] | "unknown";

interface Candidate {
  index: number;
  key: string;
  at: string;
  text: string;
  origin: Origin;
}

export interface AntigravityAudit {
  path: string;
  digest: string;
  steps: number;
  covered: boolean;
  missing: string[];
  unexplained: string[];
  candidates: Candidate[];
}

export class AntigravityInputError extends Error {}

function userText(content: unknown): string {
  if (typeof content !== "string" || !content.trim())
    throw new AntigravityInputError("Incomplete Antigravity input.");
  const text = content.trim();
  if (!text.startsWith("<USER_REQUEST>")) return text;
  const match =
    /^<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>(?:\s*<ADDITIONAL_METADATA>[\s\S]*<\/ADDITIONAL_METADATA>)?(?:\s*<USER_SETTINGS_CHANGE>[\s\S]*<\/USER_SETTINGS_CHANGE>)?$/.exec(
      text
    );
  if (!match?.[1]?.trim() || match[1].includes("</USER_REQUEST>"))
    throw new AntigravityInputError("Malformed Antigravity input envelope.");
  return match[1].trim();
}

// Only explicit non-operator sources may stand alone. An embedded mark on
// USER_EXPLICIT cannot prove authorship or silently hide a candidate.
function author(step: AntigravityStep, review?: Attribution): Origin {
  const source = step.source;
  if (source === "PEER" || source === "WORKER" || source === "HOOK") {
    const origin = source === "PEER" ? "peer" : source === "WORKER" ? "worker" : "hook";
    if (review && review.origin !== origin)
      throw new AntigravityInputError("Conflicting Antigravity origin evidence.");
    if (step.origin === origin) return origin;
  }
  return review?.origin ?? "unknown";
}

function fullSteps(id: string, lines: string[]) {
  if (!lines.length) throw new AntigravityInputError("Empty Antigravity source.");
  const { steps, diagnostics } = readAntigravitySteps(id, lines);
  if (diagnostics.malformed) throw new AntigravityInputError("Malformed Antigravity step.");
  for (const line of lines) {
    const row = parseJsonlLine(line);
    if (!row) throw new AntigravityInputError("Malformed Antigravity record.");
    for (const field of ["conversation_id", "conversationId"]) {
      if (Object.hasOwn(row, field) && row[field] !== id)
        throw new AntigravityInputError("Antigravity conversation ID mismatch.");
    }
  }
  if (steps[0]?.stepIndex !== 0)
    throw new AntigravityInputError("Incomplete Antigravity export. First step missing.");
  for (const step of steps) {
    if (
      step.stepIndex === undefined ||
      !step.createdAt ||
      !Number.isFinite(Date.parse(step.createdAt)) ||
      (step.role === "user" && step.status !== "DONE")
    ) {
      throw new AntigravityInputError("Incomplete Antigravity step.");
    }
    if (step.role === "unknown" && step.type !== "CHECKPOINT")
      throw new AntigravityInputError("Unsupported Antigravity step type.");
  }
  return steps;
}

// Do not count a replay as an omission or expand a sparse index into an array
// the size of the largest index. Index order does not change transcript order.
function missingRanges(steps: readonly AntigravityStep[]): string[] {
  const indexes = new Set(steps.flatMap((s) => (s.stepIndex === undefined ? [] : [s.stepIndex])));
  const missing: string[] = [];
  let first = 0;
  for (const index of [...indexes].sort((a, b) => a - b)) {
    if (index > first) missing.push(index === first + 1 ? String(first) : `${first}-${index - 1}`);
    first = index + 1;
  }
  return missing;
}

export function auditAntigravity(id: string, path: string, lines: string[], decision?: unknown) {
  const steps = fullSteps(id, lines);
  const digest = createHash("sha256")
    .update(JSON.stringify([id, path, steps.map((s) => s.key)]))
    .digest("hex");
  const parsed = reviewSchema.optional().safeParse(decision);
  if (!parsed.success) throw new AntigravityInputError("Malformed Antigravity review.");
  const review = parsed.data;
  if (review && review.digest !== digest)
    throw new AntigravityInputError("Antigravity review no longer matches the source.");
  const missing = missingRanges(steps);
  const explained = new Set(Object.keys(review?.omissions ?? {}));
  const unexplained = missing.filter((range) => !explained.delete(range));
  if (explained.size) throw new AntigravityInputError("Antigravity review names an unknown gap.");
  const remaining = new Set(Object.keys(review?.origins ?? {}));
  const candidates: Candidate[] = [];
  const leftOut: Record<string, number> = {};
  const messages: AuditMessage[] = [];
  let replies: AuditMessage[] = [];
  for (const step of steps) {
    const at = step.createdAt && new Date(step.createdAt).toISOString();
    const index = step.stepIndex;
    if (!at || index === undefined)
      throw new AntigravityInputError("Incomplete Antigravity record.");
    const fields = { id: step.key.slice(0, 10), chat: id, at };
    if (
      step.role === "assistant" &&
      step.status === "DONE" &&
      !step.calls.length &&
      typeof step.content === "string" &&
      step.content.trim()
    ) {
      replies.push({ ...fields, from: "chat", text: step.content.trim() });
    }
    if (step.role !== "user") continue;
    const text = userText(step.content);
    const origin = author(step, review?.origins[step.key]);
    remaining.delete(step.key);
    if (author(step) === "unknown") candidates.push({ index, key: step.key, at, text, origin });
    if (origin !== "human") {
      leftOut[origin] = (leftOut[origin] ?? 0) + 1;
      continue;
    }
    messages.push({
      ...fields,
      from: "him",
      text,
      ...(replies.length ? { replyTo: replies.map((r) => r.text).join("\n\n") } : {}),
    });
    replies = [];
  }
  if (remaining.size) throw new AntigravityInputError("Antigravity review names an unknown input.");
  const chat: AuditChat & { antigravity: AntigravityAudit } = {
    id,
    title: "",
    files: 1,
    his: messages.length,
    forkedFrom: [],
    leftOut,
    antigravity: {
      path,
      digest,
      steps: steps.length,
      candidates,
      missing,
      unexplained,
      covered: !!review && !unexplained.length,
    },
  };
  return { chat, messages: [...messages, ...replies] };
}
