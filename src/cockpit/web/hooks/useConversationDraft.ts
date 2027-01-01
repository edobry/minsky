import { useMemo, useSyncExternalStore } from "react";
import {
  createConversationDraftStore,
  type ConversationRecipient,
  type DraftTarget,
  type DraftSubmission,
  type LaunchDraft,
} from "../lib/conversation-drafts";

export const DRAFT_PROTOCOL = "minsky.drafts.v1";

// One in-memory store for the quick reply and full page. Only a confirmed
// conversation can share text across channels, even within one workspace.
const drafts = createConversationDraftStore();
interface PrivateLaunch {
  id: number;
  launch: LaunchDraft;
  // Unknown or conflicting drafts can be inspected, never promoted on a later target.
  binding: Binding | null;
  conflict: boolean;
}
const privateLaunches = new Map<string, Map<LaunchDraft, PrivateLaunch>>();
let nextPrivateId = 0;

interface Binding {
  projectId: string | null;
  harnessKind: string;
  harnessSessionId: string | null;
  driverGeneration: number;
  driverInstanceId: string | null;
}

function validPart(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function readBinding(data: Record<string, unknown>): Binding | null {
  const { projectId, harnessKind, harnessSessionId, driverGeneration } = data;
  // An older server can still address a known conversation. Only an observed
  // driver instance can receive or reclaim an unbound first prompt.
  const driverInstanceId = validPart(data.driverInstanceId) ? data.driverInstanceId : null;
  if (
    !(projectId === null || validPart(projectId)) ||
    !validPart(harnessKind) ||
    !(harnessSessionId === null || validPart(harnessSessionId)) ||
    (harnessSessionId === null && !driverInstanceId) ||
    typeof driverGeneration !== "number" ||
    !Number.isSafeInteger(driverGeneration) ||
    driverGeneration < 0
  )
    return null;
  return { projectId, harnessKind, harnessSessionId, driverGeneration, driverInstanceId };
}

interface SeparateReply {
  id: string;
  text: string;
  status?: DraftSubmission["status"];
}

function separateReplies({ id, launch }: PrivateLaunch): SeparateReply[] {
  const { text, revision, submissions } = drafts.getSnapshot(launch);
  const replies: SeparateReply[] = submissions.map((attempt) => ({
    id: `${id}-${attempt.revision}`,
    text: attempt.text,
    status: attempt.status,
  }));
  if (text && !submissions.some((attempt) => attempt.revision === revision)) {
    replies.push({ id: `${id}-${revision}`, text });
  }
  return replies;
}

interface DraftView {
  target: DraftTarget;
  ready: boolean;
  separate: SeparateReply[];
}

function launchKey(binding: Binding) {
  return JSON.stringify([
    binding.projectId,
    binding.harnessKind,
    binding.driverGeneration,
    binding.driverInstanceId,
  ]);
}

function channelFor(localId: string | null | undefined) {
  // A drive address can outlive its original driver. Until this socket
  // confirms a matching launch, keep previous private text out of the editor.
  let launch = drafts.openLaunch();
  let target: DraftTarget = launch;
  let socket: WebSocket | null = null;
  let binding: Binding | null = null;
  let interrupted = false;
  let ready = false;
  const pending = new Map<string, DraftTarget>();
  const observers = new Set<() => void>();
  let view: DraftView = { target, ready, separate: [] };

  function savedLaunches() {
    const saved = localId ? privateLaunches.get(localId) : undefined;
    return saved ? [...saved.values()] : [];
  }

  function refresh() {
    const separate = savedLaunches()
      .filter((saved) => {
        if (!binding || saved.launch === target) return false;
        if (!saved.binding) return true;
        if (!saved.conflict) return launchKey(saved.binding) === launchKey(binding);
        return (
          saved.binding.projectId === binding.projectId &&
          saved.binding.harnessKind === binding.harnessKind &&
          saved.binding.harnessSessionId === binding.harnessSessionId
        );
      })
      .flatMap(separateReplies);
    view = { target, ready, separate };
    for (const notify of observers) notify();
  }

  function keepLaunch(keep: boolean) {
    if (!localId) return;
    const saved = privateLaunches.get(localId) ?? new Map<LaunchDraft, PrivateLaunch>();
    if (keep) {
      const previous = saved.get(launch);
      saved.set(launch, {
        launch,
        binding,
        id: previous?.id ?? ++nextPrivateId,
        conflict: previous?.conflict ?? false,
      });
      privateLaunches.set(localId, saved);
    } else {
      saved.delete(launch);
      if (!saved.size) privateLaunches.delete(localId);
    }
  }

  // An empty editor can still have an earlier refused or uncertain reply.
  function syncLaunch() {
    const { text, submissions } = drafts.getSnapshot(launch);
    keepLaunch(text !== "" || submissions.length > 0);
  }

  function uncertain() {
    for (const [id, recipient] of pending) drafts.markUncertain(recipient, id);
    pending.clear();
  }

  function identify(next: Binding | null) {
    if (!next) {
      uncertain();
      ready = false;
      interrupted = true;
      refresh();
      return;
    }
    const key = launchKey(next);
    const sameLaunch = binding ? launchKey(binding) === key : !interrupted;
    const sameConversation = binding?.harnessSessionId === next.harnessSessionId;
    if (!sameLaunch || (!sameConversation && binding?.harnessSessionId)) uncertain();
    const saved = savedLaunches().find(
      (entry) => !entry.conflict && entry.binding && launchKey(entry.binding) === key
    );

    if (target !== launch || !sameLaunch) {
      launch = drafts.openLaunch();
    }
    if (saved && !drafts.getSnapshot(launch).text) {
      launch = saved.launch;
    }
    binding = next;
    interrupted = false;
    ready = true;
    if (!next.harnessSessionId) {
      target = launch;
      syncLaunch();
      refresh();
      return;
    }

    const recipient: ConversationRecipient = {
      // A missing project can mean scratch or an untracked project after
      // restart. Never share those replies between different drive addresses.
      projectId: next.projectId === null ? JSON.stringify(["private", localId]) : next.projectId,
      harnessKind: next.harnessKind,
      harnessSessionId: next.harnessSessionId,
    };
    if (drafts.promoteLaunch(launch, recipient) === "promoted") {
      keepLaunch(false);
    } else {
      // We now know which conversation the pending text met. A later adoption
      // by the same driver cannot use its generation to claim that text.
      const collided = localId ? privateLaunches.get(localId)?.get(launch) : undefined;
      if (collided) {
        collided.binding = next;
        collided.conflict = true;
      }
    }
    target = recipient;
    refresh();
  }

  return {
    subscribe(notify: () => void) {
      observers.add(notify);
      return () => {
        observers.delete(notify);
      };
    },
    snapshot: () => view,
    connect(ws: WebSocket) {
      socket = ws;
    },
    disconnect(ws: WebSocket) {
      if (ws !== socket) return;
      socket = null;
      ready = false;
      uncertain();
      interrupted = true;
      refresh();
    },
    receive(ws: WebSocket, data: Record<string, unknown>): "target" | "handled" | "transcript" {
      if (typeof data.type !== "string" || !data.type.startsWith("minsky_draft_")) {
        return "transcript";
      }
      if (ws !== socket) return "handled";
      if (data.type === "minsky_draft_target") {
        const next = readBinding(data);
        identify(next);
        return next ? "target" : "handled";
      } else if (data.type === "minsky_draft_receipt" && validPart(data.submissionId)) {
        const id = data.submissionId;
        const recipient = pending.get(id);
        if (!recipient) return "handled";
        pending.delete(id);
        if (data.accepted === true) {
          const result = drafts.acknowledge(recipient, id);
          if (result === "cleared" && recipient === launch) {
            if (target === launch) syncLaunch();
            else if (!drafts.getSnapshot(launch).submissions.length) keepLaunch(false);
          }
        } else if (data.accepted === false) drafts.markFailed(recipient, id);
        else drafts.markUncertain(recipient, id);
        // A collided launch has its own snapshot, separate from the active editor.
        refresh();
      }
      return "handled";
    },
    edit(current: DraftTarget, text: string) {
      // A keystroke queued during a binding change belongs to the editor that
      // received it. The store follows a promoted launch, never an adopted sibling.
      drafts.setText(current, text);
      if (current === target && target === launch) syncLaunch();
    },
    send(current: DraftTarget) {
      if (
        !ready ||
        current !== target ||
        !binding ||
        !localId ||
        !socket ||
        socket.readyState !== WebSocket.OPEN
      )
        return;
      const submission = drafts.beginSubmission(target);
      if (!submission) return;
      pending.set(submission.id, target);
      try {
        socket.send(
          JSON.stringify({
            ...(binding.harnessSessionId
              ? { type: "minsky_draft_input" }
              : {
                  type: "minsky_draft_launch",
                  localId,
                  driverInstanceId: binding.driverInstanceId,
                }),
            projectId: binding.projectId,
            harnessKind: binding.harnessKind,
            harnessSessionId: binding.harnessSessionId,
            driverGeneration: binding.driverGeneration,
            submissionId: submission.id,
            text: submission.text.trim(),
          })
        );
      } catch {
        // intentional-swallow: a socket failure has an unknown outcome. Retain the reply and report it in the editor.
        pending.delete(submission.id);
        drafts.markUncertain(target, submission.id);
      }
    },
  };
}

export function useConversationDraft(localId: string | null | undefined) {
  const channel = useMemo(() => channelFor(localId), [localId]);
  const { target, ready, separate } = useSyncExternalStore(channel.subscribe, channel.snapshot);
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.getSnapshot(target));
  const current = draft.submissions.find((s) => s.revision === draft.revision);
  const delivery =
    current?.status === "sending"
      ? "Sending…"
      : current?.status === "failed"
        ? "Not sent"
        : current?.status === "uncertain"
          ? "Delivery uncertain"
          : draft.text
            ? "Unsent"
            : null;
  return {
    channel,
    composer: {
      text: draft.text,
      setText: (text: string) => channel.edit(target, text),
      submit: () => channel.send(target),
      canSend: ready && current?.status !== "sending",
      delivery,
      separate,
      earlier: draft.submissions.filter(
        (s) => s.revision !== draft.revision && s.status !== "sending"
      ),
      dismiss: (id: string) => drafts.dismiss(target, id),
    },
  };
}

export type ConversationDraftComposer = ReturnType<typeof useConversationDraft>["composer"];
