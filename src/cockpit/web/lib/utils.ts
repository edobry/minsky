import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * The type scale's named sizes: the `fontSize` keys in tailwind.config.ts.
 * tailwind-merge only knows Tailwind's stock sizes and reads any other
 * `text-*` class as a color, so an unlisted size is dropped when a text color
 * follows it. utils.test.ts reads the config and fails on a missing name.
 */
const NAMED_TEXT_SIZES = ["display", "h1", "h2", "h3", "body", "small", "eyebrow", "code"];

// Built once: tailwind-merge computes a large lookup structure per instance.
const twMerge = extendTailwindMerge({
  extend: { classGroups: { "font-size": [{ text: NAMED_TEXT_SIZES }] } },
});

/**
 * shadcn/ui standard cn() helper — composes clsx + tailwind-merge.
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
