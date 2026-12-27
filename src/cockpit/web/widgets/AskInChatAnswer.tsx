/**
 * An answer the operator typed in a chat, shown beside the question it was
 * recorded against.
 *
 * Minsky found the words in the chat's file, which proves that he wrote them
 * and not what he meant. So the question as it stood and his message are put
 * side by side, for a reader to compare. A long message is kept only around
 * the quoted words, and the panel says so. Of a reply with numbered parts, the
 * part that answered this ask stands first, and his whole message below it.
 */
import type { InChatAnswer } from "@minsky/domain/ask/types";

function whenTyped(at: string): string {
  const time = new Date(at);
  return Number.isNaN(time.getTime()) ? at : time.toLocaleString();
}

export function AskInChatAnswer({ answer }: { answer: InChatAnswer }) {
  const picked = answer.options?.find((option) => option.value === answer.option);
  return (
    <section
      data-testid="ask-in-chat-answer"
      className="space-y-2 rounded-md border border-border p-3 text-xs"
    >
      <div className="font-medium text-foreground">Answered in chat</div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div data-testid="ask-in-chat-question" className="space-y-1">
          <div className="text-muted-foreground">The question as it stood</div>
          <div className="font-medium text-foreground">{answer.title}</div>
          <div className="whitespace-pre-wrap text-foreground">{answer.question}</div>
          {answer.option !== undefined && (
            <div className="text-muted-foreground">
              Recorded as: <span className="text-foreground">{picked?.label ?? answer.option}</span>
            </div>
          )}
        </div>
        <div data-testid="ask-in-chat-words" className="space-y-1">
          <div className="text-muted-foreground">What he typed, {whenTyped(answer.at)}</div>
          {answer.part && (
            <div data-testid="ask-in-chat-part" className="space-y-1">
              <div className="text-foreground">
                Part {answer.part.number} of his numbered reply answered this ask
              </div>
              <blockquote className="whitespace-pre-wrap border-l-2 border-foreground pl-2 font-medium text-foreground">
                {answer.part.text}
              </blockquote>
              <div className="whitespace-pre-wrap text-muted-foreground">
                Question {answer.part.number} as the chat asked it: {answer.part.question}
              </div>
            </div>
          )}
          <div data-testid="ask-in-chat-whole" className="space-y-1">
            {answer.part && <div className="text-muted-foreground">His whole message</div>}
            <blockquote className="whitespace-pre-wrap border-l-2 border-border pl-2 text-foreground">
              {answer.message}
            </blockquote>
          </div>
          {answer.messageCut && (
            <div data-testid="ask-in-chat-cut" className="text-foreground">
              Shortened: this is the part of a longer message around the quoted words.
            </div>
          )}
          {answer.message !== answer.quote && (
            <div className="text-muted-foreground">Quoted by the recorder: “{answer.quote}”</div>
          )}
        </div>
      </div>
      {!answer.questionShownBefore && (
        <div data-testid="ask-in-chat-not-shown" className="text-foreground">
          Question not shown just before: the chat had not named this ask in its last replies.
        </div>
      )}
      {answer.saidBefore && (
        <details>
          <summary className="cursor-pointer text-muted-foreground">
            What the chat had said just before
            {answer.saidBeforeCut ? " (the end of it; the beginning is left out)" : ""}
          </summary>
          <div className="mt-1 whitespace-pre-wrap text-muted-foreground">{answer.saidBefore}</div>
        </details>
      )}
      <div className="text-muted-foreground">
        Chat <span className="font-mono">{answer.chat}</span>, recorded by{" "}
        <span className="font-mono">{answer.recordedBy}</span>
        {answer.note ? `. Recorder's note: ${answer.note}` : ""}
      </div>
    </section>
  );
}
