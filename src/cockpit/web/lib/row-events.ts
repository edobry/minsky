/**
 * Which events on a clickable list row are the row's own (mt#6050).
 *
 * A row that acts on click, Enter and Space also receives the events of the
 * controls inside it. Those belong to the control, not to the row.
 */
import type { KeyboardEvent, MouseEvent } from "react";

/** A click on the row itself, not on a link in it or in that link's hover card. */
export function isRowActivationClick(event: MouseEvent<Element>): boolean {
  const target = event.target as Element;
  // A link's hover card is drawn outside the row, but React still sends its
  // clicks here (mt#5985).
  if (!event.currentTarget.contains(target)) return false;
  // A link keeps its click, however it was made: mouse, tap or Enter.
  return !target.closest("a");
}

/** Enter or Space pressed with the row itself focused. */
export function isRowActivationKey(event: KeyboardEvent<Element>): boolean {
  // A key pressed on a control inside the row belongs to that control.
  if (event.target !== event.currentTarget) return false;
  return event.key === "Enter" || event.key === " ";
}
