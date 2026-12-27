/**
 * Was every chat read back to the first one of its chain?
 *
 * A chat that took over from another holds only what its brief carried over.
 * What he said in the earlier chat stands there and nowhere else. Codex writes
 * down the chat a fork came from. For every other handover the judging agent
 * has to say where each chat came from, and this checks that the chats it names
 * were read.
 */
import { z } from "zod";

import type { AuditRow } from "./check";
import type { AuditChat } from "./messages";
import { filled } from "./records";

const originSchema = z.union([
  /** The chats this one took over from. */
  z.strictObject({ after: z.array(filled).min(1), lost: filled.optional() }),
  /** How the agent knows that this chat took over from none. */
  z.strictObject({ first: filled, lost: filled.optional() }),
]);

type Chat = Pick<AuditChat, "id" | "title" | "forkedFrom">;

/** One refusal per chat whose origin is not stated, or whose earlier chat was not read. */
export function checkChain(
  chats: readonly Chat[],
  stated: unknown,
  // Keep the historical lost-chat exception only when the source cannot be found.
  stillPresent?: (id: string) => boolean
): AuditRow[] {
  const origins = new Map(
    stated !== null && typeof stated === "object" ? Object.entries(stated) : []
  );
  const read = new Set(chats.map(({ id }) => id));
  const rows: AuditRow[] = [...origins.keys()]
    .filter((id) => !read.has(id))
    .map((id) => ({ why: `chats.json names ${id}, which is not one of the chats read` }));

  for (const { id, title, forkedFrom } of chats) {
    const name = title ? `"${title}"` : id;
    const origin = originSchema.safeParse(origins.get(id)).data;
    if (!origin) {
      rows.push({
        why: `chats.json does not say where ${name} (${id}) came from: the chats it took over from, or why it is the first`,
      });
      continue;
    }
    const earlier = [...forkedFrom, ...("after" in origin ? origin.after : [])];
    const unread = [...new Set(earlier)].filter((chat) => !read.has(chat));
    const required = origin.lost ? unread.filter((chat) => stillPresent?.(chat)) : unread;
    if (required.length > 0) {
      rows.push({
        why: `${name} took over from ${required.join(", ")}, which was not read: run extract again with it. Use "lost" only for a chat that no longer exists`,
      });
    }
  }
  return rows;
}
