/**
 * DrivenSessionComposer (mt#2751, Rung 2B) — operator input for a driven
 * conversation. The draft channel checks the recipient. The host sends
 * `{"type": "stop"}` on the Stop action; composer state reflects the
 * session's `interactionState` (mt#2751 success criterion 3).
 *
 * @see mt#2751 — this component
 * @see ../hooks/useDrivenSession.ts — supplies `interactionState`/`sendText`/`stop`
 * @see ../pages/DrivenSessionPage.tsx — hosts this alongside ConversationView + status
 */
import { useState, type FormEvent, type KeyboardEvent } from "react";
import { Button } from "./ui/button";
import { cn } from "../lib/utils";
import type { DrivenSessionInteractionState } from "../lib/driven-session-accumulator";

import { useUnassignedDrafts, type ConversationDraftComposer } from "../hooks/useConversationDraft";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog";

export type DrivenSessionComposerProps = {
  interactionState: DrivenSessionInteractionState;

  /**
   * Stop the in-flight turn. OPTIONAL: when omitted the Stop button is not
   * rendered at all. A host that has nothing to stop — the entity discussion
   * thread (mt#3365), which talks to its agent over REST and has no
   * interrupt channel — would otherwise ship a permanently dead control,
   * which is worse than no control.
   */
  onStop?: () => void;
  className?: string;
  /**
   * Pre-fill the composer input (mt#2986) — e.g. a draft the host wants the
   * operator to review before sending. Seed only: this component never sends
   * on its own. (The task-launch path no longer uses this — it sends its
   * primed command through the channel directly, mt#3375.)
   */
  initialText?: string;
  /** A host such as an Ask can name the actual recipient of the reply. */
  ariaLabel?: string;
  /** Prompt shown when the composer is accepting input. */
  idlePlaceholder?: string;
} & (
  | {
      /**
       * Deliver the operator's text.
       *
       * May return a promise. When it does, the input is cleared only AFTER that
       * promise resolves, and the text is PRESERVED if it rejects — a failed send
       * that also wipes what the operator typed leaves them with no retry path
       * and nothing to retry from (PR #2437 R1 BLOCKING). A caller that returns
       * `void` keeps the original clear-immediately behavior.
       */
      onSend: (text: string) => void | Promise<unknown>;
      draft?: never;
    }
  | { draft: ConversationDraftComposer; onSend?: never; initialText?: never }
);

/**
 * Placeholder per interaction state. `streaming` is NOT a disabled state
 * (mt#3375) — the binary queues a message written mid-turn and runs it as the
 * next turn (probed directly, 2026-07-30), so the placeholder says what will
 * happen rather than refusing the input.
 */
const PLACEHOLDER_BY_STATE: Record<DrivenSessionInteractionState, string> = {
  "awaiting-input": "Send a message…",
  streaming: "Assistant is responding — your message will queue",
  exited: "This drive has ended.",
};

/** Tab-local recovery is separate from the conversation and has no send action. */
export function UnassignedDrafts() {
  const drafts = useUnassignedDrafts();
  if (!drafts.length) return null;
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button type="button" size="sm" variant="outline" className="self-start">
          Unassigned drafts
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[85dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Unassigned drafts</DialogTitle>
          <DialogDescription>
            Cockpit couldn’t confirm a recipient for these drafts. Nothing here was sent. Copy any
            text you want to keep before reloading or closing this tab.
          </DialogDescription>
        </DialogHeader>
        <ul className="min-w-0 divide-y divide-border">
          {drafts.map(({ id, text }) => (
            <li key={id} className="whitespace-pre-wrap py-3 text-sm [overflow-wrap:anywhere]">
              {text}
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}

export function DrivenSessionComposer({
  interactionState,
  onSend,
  draft,
  onStop,
  className,
  initialText,
  ariaLabel,
  idlePlaceholder,
}: DrivenSessionComposerProps) {
  const [localText, setLocalText] = useState(initialText ?? "");
  const text = draft?.text ?? localText;
  const setText = draft?.setText ?? setLocalText;
  const [sending, setSending] = useState(false);
  // Only a terminated session refuses input. While the assistant is streaming
  // the composer stays open and the message queues — the transport has no
  // turn-taking constraint, and the previous whole-turn lockout was a UI
  // restriction with nothing behind it (mt#3375).
  //
  // `sending` still blocks: that is the in-flight guard for an async `onSend`
  // host (mt#3365), preventing a double-submit while delivery is pending. It
  // is about THIS send, not about the assistant's turn.
  const inputDisabled = interactionState === "exited" || sending;
  const canSend = !inputDisabled && text.trim().length > 0 && (draft?.canSend ?? Boolean(onSend));
  const canStop = interactionState !== "exited";
  const placeholder =
    interactionState === "awaiting-input" && idlePlaceholder
      ? idlePlaceholder
      : PLACEHOLDER_BY_STATE[interactionState];

  function submit(): void {
    const trimmed = text.trim();
    if (!canSend) return;
    if (draft) {
      draft.submit();
      return;
    }
    if (!onSend) return;
    const result = onSend(trimmed);
    if (result && typeof (result as Promise<unknown>).then === "function") {
      // Await the caller's delivery before destroying the operator's draft.
      setSending(true);
      void (result as Promise<unknown>).then(
        () => {
          setSending(false);
          setText("");
        },
        () => {
          // Keep the text exactly as typed: the host surfaces the error, and
          // pressing Send again IS the retry.
          setSending(false);
        }
      );
      return;
    }
    setText("");
  }

  function handleSubmit(e: FormEvent): void {
    e.preventDefault();
    submit();
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>): void {
    // Enter sends; Shift+Enter inserts a newline — standard chat-composer convention.
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  }

  return (
    <form onSubmit={handleSubmit} className={cn("flex flex-wrap items-end gap-2", className)}>
      {draft?.separate.map((item, index) => (
        <details key={item.id} className="w-full text-xs">
          <summary>
            <span role="status">
              {item.status === "sending"
                ? "Sending… · Separate reply"
                : item.status === "uncertain"
                  ? "Delivery uncertain · Separate reply"
                  : item.status === "failed"
                    ? "Not sent · Separate reply"
                    : "Separate unsent draft from launch"}
            </span>
            {draft.separate.length > 1 ? ` ${index + 1}` : ""}
          </summary>
          <p className="whitespace-pre-wrap break-words">{item.text}</p>
        </details>
      ))}
      {draft?.earlier.map((item) => (
        <details key={item.id} className="w-full text-xs">
          <summary>
            {item.status === "uncertain" ? "Delivery uncertain" : "Not sent"} · Previous reply
          </summary>
          <p className="whitespace-pre-wrap break-words">{item.text}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => draft.dismiss(item.id)}>
            Dismiss
          </Button>
        </details>
      ))}
      <textarea
        // Named so the mt#3737 geometry script can ask about THIS control
        // rather than "the first textarea on the page" — the assertion is
        // whether the operator can still reach the composer, and a broad
        // locator would silently start measuring some other input.
        data-testid="driven-composer-input"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={handleKeyDown}
        disabled={inputDisabled}
        placeholder={placeholder}
        rows={2}
        aria-label={ariaLabel ?? "Message to this conversation"}
        className="min-w-0 flex-1 resize-none rounded-md border border-input bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
      />
      <div className="flex flex-col gap-1.5">
        <Button type="submit" size="sm" disabled={!canSend}>
          Send
        </Button>
        {onStop ? (
          <Button type="button" size="sm" variant="outline" disabled={!canStop} onClick={onStop}>
            Stop
          </Button>
        ) : null}
      </div>
      {draft?.delivery && (
        <span role="status" className="w-full text-xs text-muted-foreground">
          {draft.delivery}
        </span>
      )}
    </form>
  );
}
