/**
 * The words for a part of the answer whose shape this page does not know. A part with a row or
 * a line of its own says so there; a part without one gets a sentence in the row it belongs to,
 * so that nothing the page could not read is passed over in silence.
 */
import { UNREAD, isUnread, type PaceRead, type ReadPart } from "./conductor-plan";
import { unknownWith, why } from "./conductor-plan-format";

/** A row, or a line of its own, for a part this page does not know. */
export const UNKNOWN_PART = `Unknown: ${why(UNREAD)}.`;
export const NEED_UNKNOWN = `Can't tell whether anything needs you: ${why(UNREAD)}.`;

type Subject = { name: string; many: boolean };
const SUBJECTS: Partial<Record<ReadPart, Subject>> = {
  today: { name: "today's share", many: false },
  course: { name: "the plan's course", many: false },
  forecast: { name: "the forecast", many: false },
  behindPlan: { name: "what would go unused", many: false },
  endsFirst: { name: "which level runs out first", many: false },
  // Lists are read item by item: the items that checked are shown, so "some".
  series: { name: "some readings of the week", many: true },
  events: { name: "some events of the week", many: true },
};
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * A row's second line, followed by one sentence that names each of these parts that did not
 * check. Several parts share the sentence, so the reason is said once.
 */
export function withUnread(detail: string | null, read: PaceRead, parts: ReadPart[]) {
  const subjects = parts.flatMap((part) => {
    const subject = SUBJECTS[part];
    return subject && isUnread(read, part) ? [subject] : [];
  });
  const [only, ...more] = subjects;
  if (!only) return detail;
  let note: string;
  if (more.length === 0) {
    note = `${capital(only.name)} ${only.many ? "are" : "is"} ${unknownWith(UNREAD)}.`;
  } else {
    const names = subjects.map((subject) => subject.name);
    const list = `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
    note = `${capital(list)} are unknown: this page does not know these parts of the read.`;
  }
  return [detail, note].filter(Boolean).join(" ");
}
