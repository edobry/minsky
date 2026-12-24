/**
 * What a changed `.codex/hooks.json` switches off in Codex (mt#4431).
 *
 * Codex runs an entry only while a stored hash matches it. The hash covers the event, the matcher
 * and the whole handler; it is stored under the entry's POSITION in the file. So an edited entry
 * is off until the person reviews it again, and so is every later entry of an event in which one
 * was put in, taken out or moved. `codex exec` prints nothing about either.
 */

interface CodexHookList {
  hooks?: Record<string, { matcher?: string; hooks: { command: string }[] }[]>;
}

/** Position (`event:group:handler`) to the text Codex hashes, and the script's name. */
function entriesByPosition(text: string): Map<string, { content: string; script: string }> {
  const out = new Map<string, { content: string; script: string }>();
  const { hooks = {} } = JSON.parse(text) as CodexHookList;
  for (const [event, groups] of Object.entries(hooks)) {
    groups.forEach((group, g) =>
      group.hooks.forEach((handler, h) =>
        out.set(`${event}:${g}:${h}`, {
          content: JSON.stringify([event, group.matcher ?? null, handler]),
          script: /([\w-]+)\.ts\W*$/.exec(handler.command)?.[1] ?? handler.command,
        })
      )
    );
  }
  return out;
}

/** One line for the person who commits, or null when no entry loses its trust. */
export function codexHookTrustNotice(before: string | null, after: string): string | null {
  const old = before === null ? new Map() : entriesByPosition(before);
  const oldContents = new Set([...old.values()].map((e) => e.content));
  const changed = [...entriesByPosition(after)].filter(
    ([position, entry]) => old.get(position)?.content !== entry.content
  );
  if (changed.length === 0) return null;
  const moved = changed.filter(([, entry]) => oldContents.has(entry.content)).length;
  return (
    `ℹ️ .codex/hooks.json changed: ${changed.length} ${changed.length === 1 ? "entry is" : "entries are"} ` +
    `off in Codex until the person reviews them there with /hooks` +
    `${moved > 0 ? ` (${moved} only moved; add new entries at the end of their event)` : ""}: ` +
    `${changed.map(([, entry]) => entry.script).join(", ")}. ` +
    `To see what is trusted: bun scripts/codex-hook-trust-status.ts`
  );
}
