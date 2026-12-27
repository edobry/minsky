/**
 * Where the picture of the week puts things, in pixels: its frame, the scales, the words over
 * the kept share and the labels, placed so that none is cut off or covers another.
 */
import type { Picture, PictureLabel } from "./conductor-plan-picture";

type Drawn = Extract<Picture, { state: "drawn" }>;

export type Frame = {
  width: number;
  height: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
};
const NARROW = 520;
export const frameFor = (width: number): Frame => ({
  width,
  height: width < NARROW ? 240 : 320,
  left: 38,
  right: 12,
  top: 22,
  bottom: 28,
});
export const xOf = (frame: Frame, picture: Drawn, at: number) =>
  frame.left +
  ((at - picture.from) / (picture.to - picture.from)) * (frame.width - frame.left - frame.right);
export const yOf = (frame: Frame, percent: number) =>
  frame.top + ((100 - percent) / 100) * (frame.height - frame.top - frame.bottom);

type Box = { left: number; top: number; width: number; height: number };
type Anchor = "start" | "end";
const apart = (a: Box, b: Box) =>
  a.left + a.width <= b.left ||
  b.left + b.width <= a.left ||
  a.top + a.height <= b.top ||
  b.top + b.height <= a.top;

export const KEPT_WORDS = "kept for your own use";
/** Wider than a letter of the small type is on average, so the box holds the words. */
const SMALL_LETTER = 6;
const KEPT_HEIGHT = 16;
const INSET = 6;

/**
 * Where the words over the kept share stand: under the top line, in the half of the week the
 * "now" line is not in, so that the line misses them. Null when the plan keeps no share.
 */
export function keptTextBox(picture: Drawn, frame: Frame): (Box & { anchor: Anchor }) | null {
  if (picture.keptAbove === null) return null;
  const width = KEPT_WORDS.length * SMALL_LETTER;
  const atEnd = picture.now < (picture.from + picture.to) / 2;
  const left = atEnd
    ? xOf(frame, picture, picture.to) - INSET - width
    : xOf(frame, picture, picture.from) + INSET;
  return {
    left,
    top: yOf(frame, 100) + 1,
    width,
    height: KEPT_HEIGHT,
    anchor: atEnd ? "end" : "start",
  };
}

export type LabelBox = Box & {
  label: PictureLabel;
  /** Which end of the text sits at the point's side. */
  anchor: Anchor;
};
/** Wider than a letter of the label's type is on average, so the box holds the text. */
const LETTER = 7;
const BOX_HEIGHT = 32;
const GAP = 8;
const STEP = 36;

/** Puts each label beside its point: below or above, right or left, wherever it is whole and free. */
export function placeLabels(picture: Drawn, frame: Frame): LabelBox[] {
  const placed: LabelBox[] = [];
  const kept = keptTextBox(picture, frame);
  // The words over the kept share are on the picture too: no label may cover them.
  const taken = (): Box[] => (kept ? [kept, ...placed] : placed);
  const floor = frame.height - frame.bottom;
  for (const label of picture.labels) {
    const x = xOf(frame, picture, label.at);
    const y = yOf(frame, label.percent);
    const width = Math.max(...label.lines.map((text) => text.length)) * LETTER + 4;
    const candidates: LabelBox[] = [];
    for (let ring = 0; ring * STEP < frame.height; ring++) {
      for (const top of [y + GAP + ring * STEP, y - GAP - BOX_HEIGHT - ring * STEP]) {
        candidates.push(
          { label, left: x + GAP, top, width, height: BOX_HEIGHT, anchor: "start" },
          { label, left: x - GAP - width, top, width, height: BOX_HEIGHT, anchor: "end" }
        );
      }
    }
    // A long label may fit beside no point: then it stands over or under it, inside the frame.
    // Leave the percentage ticks and the "now" label outside the placement area.
    const left = Math.max(frame.left, Math.min(x - width / 2, frame.width - width));
    for (let ring = 0; ring * STEP < frame.height; ring++) {
      for (const top of [y + GAP + ring * STEP, y - GAP - BOX_HEIGHT - ring * STEP]) {
        candidates.push({ label, left, top, width, height: BOX_HEIGHT, anchor: "start" });
      }
    }
    const whole = (box: LabelBox) =>
      box.left >= frame.left &&
      box.left + width <= frame.width &&
      box.top >= frame.top &&
      box.top + BOX_HEIGHT <= floor;
    const free = (box: LabelBox) => taken().every((other) => apart(box, other));
    const chosen =
      candidates.find((box) => whole(box) && free(box)) ?? candidates.find(whole) ?? candidates[0];
    if (chosen) placed.push(chosen);
  }
  return placed;
}
