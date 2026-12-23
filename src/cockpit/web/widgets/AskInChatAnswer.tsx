/**
 * An answer the operator typed in a chat, shown beside the question it was
 * recorded against.
 *
 * Minsky found the words in the chat's file, which proves that he wrote them
 * and not what he meant. So the question as it stood and his whole message are
 * put side by side, for a reader to compare. The type repeats the server's
 * `InChatAnswer`: this bundle cannot import the domain package.
 */
export interface InChatAnswerView {
  chat: string;
  at: string;
  quote: string;
  message: string;
  recordedBy: string;
  note?: string;
  title: string;
  question: string;
  options?: { label: string; value: string }[];
  option?: string;
  questionShownBefore: boolean;
  saidBefore: string;
}

function whenTyped(at: string): string {
  const time = new Date(at);
  return Number.isNaN(time.getTime()) ? at : time.toLocaleString();
}

export function AskInChatAnswer({ answer }: { answer: InChatAnswerView }) {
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
          <blockquote className="whitespace-pre-wrap border-l-2 border-border pl-2 text-foreground">
            {answer.message}
          </blockquote>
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
