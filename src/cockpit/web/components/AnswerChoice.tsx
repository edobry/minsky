/**
 * AnswerChoice — choosing an Ask's answer and sending it are two actions (mt#5804).
 *
 * Shared by the Asks inbox rows and the Ask detail panel. The options are one
 * radio group, so tapping one only chooses it and changing your mind moves the
 * choice. A separate send control appears once something is chosen, names what
 * it will send, and sits beside a control that backs out without sending.
 *
 * Every option is drawn alike until chosen, so position implies no preference.
 * The chosen one carries a filled dot, which does not rely on color.
 *
 * Making one-tap answers available again for a low-risk kind of question is a
 * caller-side change: call `onSend` from `onChoose` for that kind.
 */
import { useCallback, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Button } from "./ui/button";
import { PendingButton } from "./PendingButton";
import { AskAnswerNote, useAnswerNote } from "./AskAnswerNote";
import { cn } from "../lib/utils";
import type { AskItem } from "../widgets/AskDetail";

// ---------------------------------------------------------------------------
// The unsent choice
// ---------------------------------------------------------------------------

type ChoosableAsk = Pick<AskItem, "id" | "kind" | "options">;

type Choice = { letter: string; signature: string };

/** What a choice was made against: if this changes, the letter may mean something else. */
function optionsSignature(ask: ChoosableAsk): string {
  return JSON.stringify([
    ask.kind,
    ask.options?.map((o) => [o.label, String(o.value), o.description ?? ""]),
  ]);
}

/**
 * Unsent choices, keyed by ask.
 *
 * Held by the surface, not by the option controls: an inbox row remounts its
 * controls when it expands or is regrouped, and a choice must survive that and
 * the list's periodic refresh. `prune` drops choices whose ask is no longer in
 * the list or whose options changed.
 */
export function useAnswerChoices() {
  const [choices, setChoices] = useState<Record<string, Choice>>({});

  const chosen = (ask: ChoosableAsk): string | null => {
    const choice = choices[ask.id];
    return choice && choice.signature === optionsSignature(ask) ? choice.letter : null;
  };

  const choose = (ask: ChoosableAsk, letter: string): void => {
    setChoices((prev) => ({
      ...prev,
      [ask.id]: { letter, signature: optionsSignature(ask) },
    }));
  };

  const clear = useCallback((askId: string): void => {
    setChoices((prev) => {
      if (!(askId in prev)) return prev;
      const next = { ...prev };
      delete next[askId];
      return next;
    });
  }, []);

  const prune = useCallback((asks: ChoosableAsk[]): void => {
    setChoices((prev) => {
      const current = new Map(asks.map((a) => [a.id, optionsSignature(a)]));
      const kept = Object.entries(prev).filter(([id, c]) => current.get(id) === c.signature);
      return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
    });
  }, []);

  return { chosen, choose, clear, prune };
}

// ---------------------------------------------------------------------------
// The controls
// ---------------------------------------------------------------------------

export interface AnswerOptionSpec {
  letter: string;
  /** What the option shows. */
  content: ReactNode;
  /** Plain name of the option, as the send control states it. */
  name: string;
  title?: string;
}

export interface AnswerChoiceProps {
  options: AnswerOptionSpec[];
  /** The question, repeated beside the send control so both are on screen together. */
  question: string;
  chosen: string | null;
  onChoose: (letter: string) => void;
  onCancel: () => void;
  onSend: (letter: string, note?: string) => void;
  noteTarget?: AskItem;
  /** True while any action on this ask is in flight. */
  busy: boolean;
  /** True while the chosen answer itself is being sent. */
  sending: boolean;
  /** Places the option group among the surface's other controls. */
  layout: (group: ReactNode) => ReactNode;
  optionClassName?: string;
  sendClassName?: string;
  /** Lines that belong under the send control: progress and failure. */
  children?: ReactNode;
}

export function AnswerChoice({
  options,
  question,
  chosen,
  onChoose,
  onCancel,
  onSend,
  noteTarget,
  busy,
  sending,
  layout,
  optionClassName,
  sendClassName,
  children,
}: AnswerChoiceProps) {
  const name = useId();
  const groupRef = useRef<HTMLDivElement>(null);
  const selected = options.find((o) => o.letter === chosen) ?? null;
  const draft = useAnswerNote(noteTarget, selected?.letter ?? null);

  const cancel = (): void => {
    // Focus goes back to the option that was chosen: the control being used to
    // back out is about to disappear.
    groupRef.current?.querySelector<HTMLInputElement>("input:checked")?.focus();
    if (draft.text) draft.change("");
    onCancel();
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape" || selected === null || busy) return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  };

  const group = (
    <div
      ref={groupRef}
      role="radiogroup"
      aria-label={`Answer to: ${question}`}
      className="flex min-w-0 max-w-full flex-wrap items-center gap-1"
      onKeyDown={onKeyDown}
    >
      {options.map((option) => {
        const checked = option.letter === chosen;
        return (
          <label
            key={option.letter}
            title={option.title}
            className={cn(
              "relative inline-flex min-h-9 min-w-0 max-w-full items-center gap-1.5 rounded-md border border-input bg-background px-2 py-1 text-xs font-medium transition-colors hover:bg-accent hover:text-accent-foreground [&:has(:focus-visible)]:ring-2 [&:has(:focus-visible)]:ring-ring",
              checked && "border-foreground bg-accent text-accent-foreground",
              busy && "pointer-events-none opacity-50",
              optionClassName
            )}
          >
            <input
              type="radio"
              name={name}
              value={option.letter}
              checked={checked}
              disabled={busy}
              onChange={() => onChoose(option.letter)}
              className="absolute inset-0 h-full w-full cursor-pointer appearance-none opacity-0"
            />
            <span
              aria-hidden
              data-testid={checked ? "answer-dot-chosen" : "answer-dot"}
              className={cn(
                "flex h-3 w-3 shrink-0 items-center justify-center rounded-full border",
                checked ? "border-foreground" : "border-muted-foreground"
              )}
            >
              {checked && <span className="h-1.5 w-1.5 rounded-full bg-foreground" />}
            </span>
            {option.content}
          </label>
        );
      })}
    </div>
  );

  return (
    <>
      {layout(group)}
      {(selected !== null || children) && (
        <div
          className={cn("flex min-w-0 basis-full flex-col gap-1", sendClassName)}
          onKeyDown={onKeyDown}
        >
          {selected !== null && (
            <>
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                Answering: {question}
              </p>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {noteTarget && (
                  <AskAnswerNote key={draft.signature} draft={draft} disabled={busy} />
                )}
                <PendingButton
                  size="sm"
                  className="h-auto min-h-9 min-w-0 max-w-full whitespace-normal py-1 text-left text-xs"
                  pending={sending}
                  disabled={busy}
                  onClick={() => onSend(selected.letter, draft.text.trim() || undefined)}
                >
                  <span className="min-w-0 [overflow-wrap:anywhere]">Send: {selected.name}</span>
                </PendingButton>
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-xs"
                  disabled={busy}
                  onClick={cancel}
                >
                  Cancel
                </Button>
              </div>
            </>
          )}
          {children}
        </div>
      )}
    </>
  );
}
