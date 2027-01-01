/**
 * Compact projection for `asks.list summary:true` (mt#2748, mt#3762).
 *
 * Split from `asks.ts` so adding `shortId` does not push the command module
 * past the 1500-line `max-lines` ceiling.
 */

import type { Ask, AskKind, AskState } from "@minsky/domain/ask/types";

/** Compact projection of an `Ask` for `asks.list summary:true` (mt#2748). */
export interface AskSummaryRow {
  id: string;
  shortId?: string;
  kind: AskKind;
  state: AskState;
  title: string;
  routingTarget?: Ask["routingTarget"];
  parentTaskId?: string;
  createdAt: string;
  routedAt?: string;
  /** http(s) URL that opens this ask, when `mcp.entityLinks` is configured (mt#5462). */
  link?: string;
}

/**
 * Project a full `Ask` record down to the summary column set (mt#2748).
 * Deliberately omits `question`, `options`, `contextRefs`, `response`, and
 * `metadata` (including `metadata.editHistory`) — the multi-KB "body"
 * fields that made `asks.list` unsafe to page through at the store's
 * current size (see the mt#2748 spec's originating incident).
 */
export function toAskSummary(ask: Ask): AskSummaryRow {
  return {
    id: ask.id,
    shortId: ask.shortId,
    kind: ask.kind,
    state: ask.state,
    title: ask.title,
    routingTarget: ask.routingTarget,
    parentTaskId: ask.parentTaskId,
    createdAt: ask.createdAt,
    routedAt: ask.routedAt,
  };
}
