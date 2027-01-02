/**
 * In-memory composer drafts, one per conversation, for useSyncExternalStore.
 *
 * Draft text stays in this object: nothing is stored, sent or logged. The caller owns the
 * transport and reports each outcome back with the submission's id.
 */

/** A verified conversation identity. Other fields on the object do not affect the key. */
export interface ConversationRecipient {
  readonly projectId: string;
  readonly harnessKind: string;
  readonly harnessSessionId: string;
}

/** A conversation whose identity is not confirmed yet. Only the object itself identifies it. */
export interface LaunchDraft {
  readonly kind: "launch";
}

export type DraftTarget = ConversationRecipient | LaunchDraft;

export interface DraftSubmission {
  /** A retry of unchanged text keeps this id, so a receiver can drop a duplicate. */
  readonly id: string;
  /** The draft revision that was sent. */
  readonly revision: number;
  readonly text: string;
  readonly status: "sending" | "failed" | "uncertain";
}

export interface DraftSnapshot {
  readonly text: string;
  readonly revision: number;
  /** Sends not yet acknowledged or dismissed, oldest first. */
  readonly submissions: readonly DraftSubmission[];
}

/**
 * "cleared": the sent text was still the draft. "kept": the draft was edited after sending.
 * "ignored": this draft has no such unresolved submission.
 */
export type AcknowledgeResult = "cleared" | "kept" | "ignored";

/**
 * "occupied": both drafts hold something, so neither changes. "conflict": the launch was
 * already confirmed as a different conversation.
 */
export type PromoteResult = "promoted" | "occupied" | "conflict";

export interface ConversationDraftStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(target: DraftTarget): DraftSnapshot;
  setText(target: DraftTarget, text: string): void;
  openLaunch(): LaunchDraft;
  /** Call only when the recipient is confirmed for this launch. */
  promoteLaunch(launch: LaunchDraft, recipient: ConversationRecipient): PromoteResult;
  /** Returns what to send, or undefined for a blank draft or one already being sent. */
  beginSubmission(target: DraftTarget): DraftSubmission | undefined;
  acknowledge(target: DraftTarget, submissionId: string): AcknowledgeResult;
  markFailed(target: DraftTarget, submissionId: string): boolean;
  markUncertain(target: DraftTarget, submissionId: string): boolean;
  /** Forgets a failed or uncertain send. A send in flight cannot be dismissed. */
  dismiss(target: DraftTarget, submissionId: string): boolean;
}

export interface ConversationDraftStoreDeps {
  createSubmissionId?: () => string;
}

const LAUNCH_KEY_PREFIX = "launch:";

const EMPTY_SNAPSHOT: DraftSnapshot = Object.freeze({
  text: "",
  revision: 0,
  submissions: Object.freeze([]),
});

function createSubmissionIdSource(): () => string {
  // getRandomValues, unlike randomUUID, also works on a page served over plain http.
  const nonce = Array.from(crypto.getRandomValues(new Uint32Array(4)), (part) =>
    part.toString(36)
  ).join("");
  let count = 0;
  return () => `${nonce}-${++count}`;
}

function recipientKey(recipient: ConversationRecipient): string {
  const { projectId, harnessKind, harnessSessionId } = recipient;
  for (const [name, value] of Object.entries({ projectId, harnessKind, harnessSessionId })) {
    if (!value) throw new Error(`A conversation draft needs a ${name}`);
  }
  // A JSON array starts with "[", so it cannot collide with a launch key.
  return JSON.stringify([projectId, harnessKind, harnessSessionId]);
}

function hasContent(draft: DraftSnapshot): boolean {
  return draft.text !== "" || draft.submissions.length > 0;
}

export function createConversationDraftStore(
  deps: ConversationDraftStoreDeps = {}
): ConversationDraftStore {
  const createSubmissionId = deps.createSubmissionId ?? createSubmissionIdSource();
  const drafts = new Map<string, DraftSnapshot>();
  const launchKeys = new WeakMap<DraftTarget, string>();
  const listeners = new Set<() => void>();
  let launchCount = 0;

  const keyOf = (target: DraftTarget): string =>
    launchKeys.get(target) ?? recipientKey(target as ConversationRecipient);

  const read = (key: string): DraftSnapshot => drafts.get(key) ?? EMPTY_SNAPSHOT;

  const notify = () => {
    for (const listener of [...listeners]) listener();
  };

  const write = (key: string, draft: DraftSnapshot) => {
    drafts.set(
      key,
      Object.freeze({ ...draft, submissions: Object.freeze([...draft.submissions]) })
    );
    notify();
  };

  const mark = (
    target: DraftTarget,
    submissionId: string,
    status: DraftSubmission["status"]
  ): boolean => {
    const key = keyOf(target);
    const draft = read(key);
    const found = draft.submissions.find((submission) => submission.id === submissionId);
    if (!found) return false;
    if (found.status !== status) {
      const next = Object.freeze({ ...found, status });
      write(key, {
        ...draft,
        submissions: draft.submissions.map((item) => (item === found ? next : item)),
      });
    }
    return true;
  };

  return {
    subscribe(listener) {
      const entry = () => listener();
      listeners.add(entry);
      return () => {
        listeners.delete(entry);
      };
    },

    getSnapshot: (target) => read(keyOf(target)),

    setText(target, text) {
      const key = keyOf(target);
      const draft = read(key);
      if (draft.text === text) return;
      write(key, { ...draft, text, revision: draft.revision + 1 });
    },

    openLaunch() {
      const launch: LaunchDraft = Object.freeze({ kind: "launch" });
      launchKeys.set(launch, `${LAUNCH_KEY_PREFIX}${++launchCount}`);
      return launch;
    },

    promoteLaunch(launch, recipient) {
      const from = launchKeys.get(launch);
      if (from === undefined) throw new Error("This store did not open that launch");
      const to = recipientKey(recipient);
      if (from === to) return "promoted";
      if (!from.startsWith(LAUNCH_KEY_PREFIX)) return "conflict";

      const moving = read(from);
      if (hasContent(moving)) {
        if (hasContent(read(to))) return "occupied";
        drafts.set(to, moving);
      }
      drafts.delete(from);
      // Later calls with the launch, including a pending acknowledgement, reach the recipient.
      launchKeys.set(launch, to);
      notify();
      return "promoted";
    },

    beginSubmission(target) {
      const key = keyOf(target);
      const draft = read(key);
      if (draft.text.trim() === "") return undefined;

      const previous = draft.submissions.find((item) => item.revision === draft.revision);
      if (previous?.status === "sending") return undefined;

      const submission: DraftSubmission = Object.freeze({
        id: previous?.id ?? createSubmissionId(),
        revision: draft.revision,
        text: draft.text,
        status: "sending",
      });
      write(key, {
        ...draft,
        submissions: previous
          ? draft.submissions.map((item) => (item === previous ? submission : item))
          : [...draft.submissions, submission],
      });
      return submission;
    },

    acknowledge(target, submissionId) {
      const key = keyOf(target);
      const draft = read(key);
      const found = draft.submissions.find((item) => item.id === submissionId);
      if (!found) return "ignored";

      const submissions = draft.submissions.filter((item) => item !== found);
      // Compare revisions, not text: identical text typed again is a new draft.
      if (found.revision !== draft.revision) {
        write(key, { ...draft, submissions });
        return "kept";
      }
      write(key, { text: "", revision: draft.revision + 1, submissions });
      return "cleared";
    },

    markFailed: (target, submissionId) => mark(target, submissionId, "failed"),

    markUncertain: (target, submissionId) => mark(target, submissionId, "uncertain"),

    dismiss(target, submissionId) {
      const key = keyOf(target);
      const draft = read(key);
      const found = draft.submissions.find((item) => item.id === submissionId);
      if (!found || found.status === "sending") return false;
      write(key, { ...draft, submissions: draft.submissions.filter((item) => item !== found) });
      return true;
    },
  };
}
