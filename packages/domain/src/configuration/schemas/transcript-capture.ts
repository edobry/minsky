import { z } from "zod";

/**
 * Which apps' chats the Cockpit saves by itself, beside Claude Code's, which it always saves.
 *
 * Each is off until somebody turns it on, because the first pass also stores the chats that are
 * already there. A section of its own: checkouts from before it ignore an unknown section with a
 * warning, while an unknown key in an existing strict section would stop their programs.
 *
 * @see docs/architecture/antigravity.md
 */
export const transcriptCaptureConfigSchema = z
  .strictObject({
    /** Google's Antigravity: the desktop app and the `agy` command. */
    antigravity: z.boolean().default(false),
  })
  .default({ antigravity: false });

export type TranscriptCaptureConfig = z.infer<typeof transcriptCaptureConfigSchema>;
