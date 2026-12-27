/**
 * The result of a request audit as text. `renderReport` goes to the terminal
 * and holds none of his words. `renderDirections` quotes him, so it goes only
 * into the private audit folder, to be shown to him.
 */
import { safeTruncate } from "@minsky/shared/safe-truncate";

import type { AuditReport, AuditRow, DirectionRow } from "./check";

const when = (at: string): string => `${at.slice(0, 16).replace("T", " ")}Z`;

function chatNames(chats: AuditReport["chats"]): (id: string) => string {
  const names = new Map(
    chats.map(({ id, title }) => [id, safeTruncate(title || id, title ? 40 : 13, "head")])
  );
  return (id) => names.get(id) ?? id;
}

/** An approval reads as what was decided, not as the "yes" he typed. */
const lineOf = ({ request, proposal }: Pick<DirectionRow, "request" | "proposal">): string =>
  proposal ? `decided: ${request}` : request;

const WHERE: Record<DirectionRow["state"], (row: DirectionRow) => string> = {
  recorded: ({ record }) => `in ${record}`,
  ended: () => "ended by him",
  unrecorded: () => "NO RECORD",
};

/** The report as text: the counts always, then every row that keeps it from being finished. */
export function renderReport(report: AuditReport): string {
  const { counts, chats, gaps, unconfirmed, unrecorded, refused, unchecked, open } = report;
  const { directions } = report;
  const nameOf = chatNames(chats);
  const row = ({ message, request, why }: AuditRow): string => {
    const where = message ? `[${message.id}, ${when(message.at)}, ${nameOf(message.chat)}] ` : "";
    return `- ${where}${request ? `${request}: ` : ""}${why}`;
  };
  const section = (title: string, rows: string[]): string[] =>
    rows.length > 0 ? ["", `${title} (${rows.length})`, ...rows] : [];
  const standing = (state: DirectionRow["state"]): number =>
    directions.filter((direction) => direction.state === state).length;

  const missing = gaps.length + unconfirmed.length;
  const total = counts.merged + counts.answered + counts.dropped + counts.open + missing;
  const quiet = unconfirmed.length;
  return [
    `${chats.length} chats, ${report.his} messages of his, ${report.unanswered} to him that he has not answered. ${report.none} of these hold no request.`,
    ...(report.unverified ? [`Inputs with unverified authorship: ${report.unverified}.`] : []),
    `${total} requests: ${counts.merged} merged, ${counts.answered} answered, ${counts.dropped} dropped by him, ${counts.open} open, ${missing} gaps${quiet ? ` (${quiet} of them done, but without a word from him since)` : ""}.`,
    `${directions.length} directions: ${standing("recorded")} on record in his words, ${standing("ended")} ended by him, ${unrecorded.length} without a record.`,
    report.finished
      ? "Finished: every request has an outcome, or a record and an owner, and every direction is on record in his words."
      : `NOT finished: ${missing} gaps, ${unrecorded.length} directions without a record, ${refused.length} refused, ${unchecked.length} not looked up.`,
    ...section("Gaps, owned by nobody", gaps.map(row)),
    ...section("Done, but he has not written there since", unconfirmed.map(row)),
    ...section(
      "Directions without a record. An answer, a merge or a task about it is none",
      unrecorded.map(row)
    ),
    ...section("Refused", refused.map(row)),
    ...section("Could not be looked up, so run the check again", unchecked.map(row)),
    ...section(
      "Open, with record and owner",
      open.map((r) => `- ${r.record}, ${r.owner}: ${r.request}`)
    ),
    ...section(
      "Directions, in your words. Show him the list with his own, and ask what is missing",
      directions.map((direction) => `- ${lineOf(direction)} (${WHERE[direction.state](direction)})`)
    ),
  ].join("\n");
}

/**
 * The directions with his words, one line each, for him to read. Private: it
 * quotes him.
 */
export function renderDirections(report: AuditReport): string {
  const nameOf = chatNames(report.chats);
  const lines = report.directions.map((direction) => {
    const { message, quote, proposal } = direction;
    const said = proposal ? `"${quote}", to: "${proposal}"` : `"${quote}"`;
    return `- ${said} (${when(message.at)}, ${nameOf(message.chat)}). ${lineOf(direction)}. ${WHERE[direction.state](direction)}.`;
  });
  return [
    "Your directions in these chats, as I read them. What is missing or wrong?",
    "",
    ...(lines.length > 0 ? lines : ["None found."]),
    "",
  ].join("\n");
}
