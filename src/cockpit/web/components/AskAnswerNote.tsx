import { useId, useRef, useState } from "react";
import { readAppGrantRequest } from "@minsky/shared/app-grant-request";
import { readCredentialRequest } from "@minsky/shared/credential-request";
import type { AskItem } from "../widgets/AskDetail";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";

const keyFor = (id: string) => `minsky:ask-answer-note:${id}`;

export function clearAskAnswerNote(id: string): void {
  try {
    window.sessionStorage.removeItem(keyFor(id));
  } catch {
    // intentional-swallow: storage may be unavailable in a private tab.
  }
}

function readDrafts(id: string, question: string): Record<string, string> {
  try {
    const raw = window.sessionStorage.getItem(keyFor(id));
    if (!raw) return {};
    const saved = JSON.parse(raw) as { question?: unknown; notes?: unknown };
    if (saved.question === question && saved.notes && typeof saved.notes === "object") {
      return Object.fromEntries(
        Object.entries(saved.notes).filter(([, value]) => typeof value === "string")
      );
    }
  } catch {
    // intentional-swallow: an unreadable draft must never prevent answering.
  }
  return {};
}

function questionKey(ask: AskItem): string {
  return JSON.stringify([
    ask.id,
    ask.kind,
    ask.title,
    ask.question,
    ask.options,
    ask.contextRefs,
    ask.parentTaskId,
    ask.parentSessionId,
    ask.requestor,
    // Panel subjects can change without editing the wording or B) decline.
    // Use the same readers as AskDetail. Do not store arbitrary metadata.
    readAppGrantRequest(ask),
    readCredentialRequest(ask)?.provider,
  ]);
}

function saveChoice(id: string, question: string, choice: string, text: string): void {
  const notes = readDrafts(id, question);
  if (text) notes[choice] = text;
  else delete notes[choice];
  if (!Object.keys(notes).length) {
    clearAskAnswerNote(id);
    return;
  }
  try {
    window.sessionStorage.setItem(keyFor(id), JSON.stringify({ question, notes }));
  } catch {
    // intentional-swallow: editing and sending still work without browser storage.
  }
}

export function discardAnswerNote(ask: AskItem, choice: string): void {
  saveChoice(ask.id, questionKey(ask), choice, "");
}

/** A row remounts when expanded. Restore context only for the same question and answer. */
export function useAnswerNote(ask: AskItem | undefined, choice: string | null) {
  const question = ask ? questionKey(ask) : "";
  const signature = choice ? JSON.stringify([question, choice]) : "";
  const initial = () => ({
    signature,
    text: ask && choice ? (readDrafts(ask.id, question)[choice] ?? "") : "",
  });
  const [draft, setDraft] = useState(initial);
  if (draft.signature !== signature) setDraft(initial());

  const change = (text: string) => {
    if (!ask || !choice) return;
    setDraft({ signature, text });
    saveChoice(ask.id, question, choice, text);
  };
  return { text: draft.signature === signature ? draft.text : "", change, signature };
}

type NoteProps = {
  draft: ReturnType<typeof useAnswerNote>;
  disabled: boolean;
  forDecline?: boolean;
};

export function AskAnswerNote({ draft, disabled, forDecline }: NoteProps) {
  const [editing, setEditing] = useState(draft.text.length > 0);
  const help = useId();
  const focusField = useRef(false);
  const focusAdd = useRef(false);
  if (!editing) {
    return (
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="min-h-9 text-xs text-muted-foreground"
        disabled={disabled}
        ref={(button) => {
          if (button && focusAdd.current) {
            focusAdd.current = false;
            button.focus();
          }
        }}
        onClick={() => {
          focusField.current = true;
          setEditing(true);
        }}
      >
        {forDecline ? "Add a note to your decline" : "Add note"}
      </Button>
    );
  }

  function remove() {
    draft.change("");
    focusAdd.current = true;
    setEditing(false);
  }

  return (
    <div className="min-w-0 basis-full space-y-1">
      <label className="block text-sm font-medium">
        Note for the requester
        <Textarea
          ref={(field) => {
            if (field && focusField.current) {
              focusField.current = false;
              field.focus();
            }
          }}
          aria-describedby={help}
          disabled={disabled}
          value={draft.text}
          onChange={(event) => draft.change(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing) {
              event.stopPropagation();
              if (!draft.text) remove();
            }
          }}
          className="mt-1 min-h-16 resize-y bg-background text-base font-normal sm:text-sm"
          rows={2}
        />
      </label>
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <p id={help} className="text-xs text-muted-foreground">
          {forDecline
            ? "Sent only if you decline. Leave out passwords and keys."
            : "The requester sees this with your answer. Approval checks use your selection."}
        </p>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="text-xs"
          disabled={disabled}
          onClick={remove}
        >
          Remove note
        </Button>
      </div>
    </div>
  );
}

export function RecordedNote({ note }: { note?: string }) {
  if (!note) return null;
  return (
    <div className="mt-2 space-y-1 border-l-2 border-border pl-3">
      <p className="text-xs font-medium text-muted-foreground">Note for the requester</p>
      <p className="whitespace-pre-wrap text-sm text-foreground [overflow-wrap:anywhere]">{note}</p>
    </div>
  );
}
