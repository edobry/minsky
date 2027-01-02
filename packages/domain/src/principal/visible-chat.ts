/**
 * Visible-chat evidence for `principal.compose` (mt#7031).
 *
 * A visible message is a transcript record of type `assistant` whose content
 * block has type `text`. Reasoning, tool calls, tool results, summaries and
 * quoted user text are not evidence.
 */

export type LastMessageRole = "user" | "assistant";

export interface LastMessageEntry {
  /** 1-based position among parsed entries, oldest first. */
  position: number;
  role: LastMessageRole;
  text: string;
  /** Original header line, including an optional timestamp. */
  header: string;
}

const USER_LABELS = new Set(["person", "user", "eugene"]);
const ASSISTANT_LABELS = new Set(["assistant", "agent", "claude"]);

/**
 * Speaker headers: optional timestamp, optional list/markdown decoration, a
 * known label, optional timestamp in parentheses. Other `Word:` lines stay
 * continuation text so a verified multiline answer is not split.
 */
const HEADER =
  /^(?:\[([^\]]+)\]\s*)?(?:[-*]\s+)?(?:\*\*|__|\*)?(Person|User|Eugene|Assistant|Agent|Claude)(?:\*\*|__|\*)?(?:\s*\([^)]+\))?\s*:\s*(?:\*\*|__|\*)?\s*(.*)$/i;

function roleOf(label: string): LastMessageRole {
  return ASSISTANT_LABELS.has(label.toLowerCase()) ? "assistant" : "user";
}

function unlabelledEntry(text: string): LastMessageEntry {
  return {
    position: 1,
    role: "assistant",
    text: text.trim(),
    header: "",
  };
}

/** Split `lastMessages` into mixed user and assistant records. */
export function parseLastMessages(lastMessages: string): LastMessageEntry[] {
  const lines = lastMessages.replace(/\r\n/g, "\n").split("\n");
  const entries: LastMessageEntry[] = [];
  let current: { role: LastMessageRole; header: string; parts: string[] } | undefined;
  const leading: string[] = [];

  const flush = () => {
    if (!current) return;
    entries.push({
      position: entries.length + 1,
      role: current.role,
      text: current.parts.join("\n").trim(),
      header: current.header,
    });
    current = undefined;
  };

  const flushLeading = () => {
    const text = leading.join("\n").trim();
    leading.length = 0;
    if (text === "") return;
    entries.push({
      position: entries.length + 1,
      role: "assistant",
      text,
      header: "",
    });
  };

  for (const line of lines) {
    const match = HEADER.exec(line);
    const label = match?.[2] ?? "";
    if (
      match &&
      (USER_LABELS.has(label.toLowerCase()) || ASSISTANT_LABELS.has(label.toLowerCase()))
    ) {
      flushLeading();
      flush();
      current = {
        role: roleOf(label),
        header: line.slice(0, line.length - (match[3] ?? "").length),
        parts: [match[3] ?? ""],
      };
      continue;
    }
    if (current) current.parts.push(line);
    else leading.push(line);
  }
  flush();
  flushLeading();
  if (entries.length === 0 && lastMessages.trim() !== "") {
    return [unlabelledEntry(lastMessages)];
  }
  return entries;
}

function contentBlocks(line: unknown): unknown[] {
  if (line === null || typeof line !== "object") return [];
  const record = line as { type?: unknown; message?: unknown; content?: unknown };
  if (record.type !== "assistant") return [];
  const message = record.message;
  if (message !== null && typeof message === "object") {
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string") return [{ type: "text", text: content }];
    if (Array.isArray(content)) return content;
  }
  if (typeof record.content === "string") return [{ type: "text", text: record.content }];
  if (Array.isArray(record.content)) return record.content;
  return [];
}

/** Visible assistant text blocks from raw transcript lines, in file order. */
export function visibleAssistantTexts(lines: readonly unknown[]): string[] {
  const texts: string[] = [];
  for (const line of lines) {
    for (const block of contentBlocks(line)) {
      if (block === null || typeof block !== "object") continue;
      const typed = block as { type?: unknown; text?: unknown };
      if (typed.type === "text" && typeof typed.text === "string" && typed.text.length > 0) {
        texts.push(typed.text);
      }
    }
  }
  return texts;
}

export type VisibleChatEvidence =
  | { status: "checked"; texts: readonly string[] }
  | { status: "unavailable"; reason: string };

export interface LastMessagesCheck {
  evidence: "checked" | "unavailable";
  withheldAssistantPositions: number[];
}

export interface VerifiedLastMessages {
  /** Text given to the writer: unmatched assistant entries removed. */
  forWriter: string;
  check: LastMessagesCheck;
}

function renderEntry(entry: LastMessageEntry): string {
  return `${entry.header}${entry.text}`;
}

/**
 * Keep user entries and assistant entries whose text equals a remaining visible
 * block. Matching is exact after trim, never a substring. Each visible block
 * certifies at most one supplied entry.
 */
export function verifyLastMessages(
  lastMessages: string,
  evidence: VisibleChatEvidence
): VerifiedLastMessages {
  const entries = parseLastMessages(lastMessages);
  if (entries.length === 0) {
    return {
      forWriter: lastMessages.trim() === "" ? lastMessages : "(no verified last messages)",
      check: {
        evidence: evidence.status,
        withheldAssistantPositions: lastMessages.trim() === "" ? [] : [1],
      },
    };
  }

  const remaining = evidence.status === "checked" ? evidence.texts.map((text) => text.trim()) : [];
  const withheld: number[] = [];
  const kept: LastMessageEntry[] = [];

  for (const entry of entries) {
    if (entry.role !== "assistant") {
      kept.push(entry);
      continue;
    }
    if (evidence.status !== "checked") {
      withheld.push(entry.position);
      continue;
    }
    const needle = entry.text.trim();
    const at = remaining.findIndex((text) => text === needle);
    if (at === -1) {
      withheld.push(entry.position);
      continue;
    }
    remaining.splice(at, 1);
    kept.push(entry);
  }

  const forWriter =
    kept.length === 0 ? "(no verified last messages)" : kept.map(renderEntry).join("\n");
  return {
    forWriter,
    check: { evidence: evidence.status, withheldAssistantPositions: withheld },
  };
}
