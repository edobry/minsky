/**
 * What the hourly watch says (mt#5978): the report that wakes the coordinating chat, and the
 * one at the end of the night. Pure text from decisions; nothing here decides.
 */

import {
  CHECK_NAMES,
  clock,
  type CheckName,
  type LookResult,
  type WatchGap,
  type WatchState,
} from "./hourly-watch";
import type { Reading } from "./stalled-chats";

function span(gap: WatchGap): string {
  return `${clock(gap.fromMs)} to ${clock(gap.toMs)}`;
}

/** What the coordinating chat reads when the program ends with something to report. */
export function renderReport(
  result: LookResult,
  previous: WatchState,
  restartCommand: string
): string {
  const parts: string[] = [];
  for (const message of result.messages) {
    const own = message.conversationId === previous.coordinatorId;
    const to = own
      ? `For you, ${message.name}. Do this yourself after the other steps:`
      : `Send with SendMessage to ${message.address ?? `the chat titled "${message.name}"`} (${message.name}), word for word:`;
    parts.push(`${to}\n${message.text}`);
  }
  if (result.ask) {
    parts.push(
      `File one ask with asks_create, kind "direction.decide", severity "incident" (it reaches his phone):\nTitle: ${result.ask.title}\nQuestion: ${result.ask.question}`
    );
  }
  for (const { check, reason } of result.newFailures) {
    parts.push(
      `Could not look at ${CHECK_LABELS[check]}, twice, five minutes apart: ${reason}. This is not "all fine". Look yourself once if you can; the watch keeps trying and stays quiet about it until it works again.`
    );
  }
  const gaps = result.state.gaps.slice(previous.gapsReported);
  if (gaps.length > 0) {
    parts.push(
      `Nobody looked from ${gaps.map(span).join(", ")} (Mac asleep or app closed). For the morning report.`
    );
  }
  const steps = parts.map((part, index) => `${index + 1}. ${part}`);
  steps.push(
    `${steps.length + 1}. Start the watch again with Bash and run_in_background: true, then end your turn:\n${restartCommand}`
  );
  return ["Hourly watch: something to pass on. Do these steps and nothing else.", ...steps].join(
    "\n\n"
  );
}

const CHECK_LABELS: Record<CheckName, string> = {
  chats: "the chats",
  main: "the main branch",
  reviewer: "the reviewer",
};

/** Tokens of one turn, by kind; `reads` is what was read from the cache. */
export interface TurnUsage {
  calls: number;
  tokens: number;
}

export interface NightUsage {
  /** Turns of the coordinating chat that a report started. */
  relay: TurnUsage[];
  /** The first turn of a chat after a message of the watch, by message number. */
  woken: WokenTurn[];
}

export type WokenTurn =
  | { n: number; state: "arrived"; usage: TurnUsage }
  /** `own`: for the coordinating chat itself, which does it within the turn that reports. */
  /** `unknown`: no running chat had the name, so there was no transcript to look into. */
  | { n: number; state: "own" | "unknown" | "missing" };

function total(usages: TurnUsage[]): string {
  return usages.reduce((sum, usage) => sum + usage.tokens, 0).toLocaleString("en-US");
}

/** The report at the end of the night, with the usage as a number. */
export function renderMorningReport(state: WatchState, usage: Reading<NightUsage>): string {
  const lines = [
    `Hourly watch: Eugene is back, so it has ended. Don't start it again until he signs off. Tell him this, briefly:`,
    `- Looks: ${state.looks}, from ${clock(state.nightStartMs)}.`,
    `- Messages: ${state.sent.length}${state.sent.length > 0 ? ` (${state.sent.map((m) => `${m.n} ${clock(m.atMs)} ${m.name}`).join("; ")})` : ""}.`,
  ];
  if (state.held.length > 0)
    lines.push(
      `- Held back by the limit: ${state.held.map((h) => `${clock(h.atMs)} ${h.name}`).join("; ")}.`
    );
  if (state.noProviderAskMs !== null)
    lines.push(`- One ask went to his phone at ${clock(state.noProviderAskMs)}: no reviewer left.`);
  if (state.gaps.length > 0) lines.push(`- Nobody looked: ${state.gaps.map(span).join(", ")}.`);
  if (state.failures.length > 0) {
    const byCheck = CHECK_NAMES.flatMap((check) => {
      const failures = state.failures.filter((failure) => failure.check === check);
      const last = failures.at(-1);
      return last ? [`${CHECK_LABELS[check]} ${failures.length} times (${last.reason})`] : [];
    });
    lines.push(`- Could not look: ${byCheck.join("; ")}.`);
  }
  if (!usage.ok) {
    lines.push(`- Usage: could not be added up (${usage.reason}).`);
  } else {
    const { relay, woken } = usage.value;
    const arrived = woken.flatMap((entry) => (entry.state === "arrived" ? [entry.usage] : []));
    const numbers = (state: WokenTurn["state"]): string =>
      woken.flatMap((entry) => (entry.state === state ? [entry.n] : [])).join(", ");
    lines.push(
      `- Usage: ${total(relay)} tokens for ${relay.length} turns in this chat, ${total(arrived)} for the first turn of each woken chat. Both include what was re-read from the cache.`
    );
    if (numbers("missing")) lines.push(`- Never arrived: message ${numbers("missing")}.`);
    if (numbers("unknown"))
      lines.push(`- Not known whether it arrived: message ${numbers("unknown")}.`);
  }
  return lines.join("\n");
}
