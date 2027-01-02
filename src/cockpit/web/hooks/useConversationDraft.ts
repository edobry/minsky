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
  localId: string;
  launch: LaunchDraft;
  // A confirmed conversation stays pinned even if this driver moves on.
  binding: Binding;
}
const privateLaunches = new Map<LaunchDraft, PrivateLaunch>();
let nextPrivateId = 0;

// A lost connection before any target leaves no trustworthy address, even
// if the next driver has the same URL. Keep recovery outside all recipients.
interface UnassignedDraft {
  id: number;
  launch: LaunchDraft;
  text: string;
}
let unassigned: readonly UnassignedDraft[] = [];
const recoveryListeners = new Set<() => void>();

function saveUnassigned(launch: LaunchDraft, text: string) {
  const previous = unassigned.find((entry) => entry.launch === launch);
  if ((previous?.text ?? "") === text) return;
  const others = unassigned.filter((entry) => entry.launch !== launch);
  unassigned = text ? [...others, { id: previous?.id ?? ++nextPrivateId, launch, text }] : others;
  for (const notify of recoveryListeners) notify();
}

function subscribeToRecovery(notify: () => void) {
  recoveryListeners.add(notify);
  return () => {
    recoveryListeners.delete(notify);
  };
}

export function useUnassignedDrafts() {
  return useSyncExternalStore(subscribeToRecovery, () => unassigned);
}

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
    // Only a known project and conversation may cross drive addresses.
    return [...privateLaunches.values()].filter(
      (entry) =>
        entry.localId === localId ||
        (entry.binding.projectId !== null && entry.binding.harnessSessionId !== null)
    );
  }

  function refresh() {
    const separate = savedLaunches()
      .filter((saved) => {
        if (!binding || saved.launch === target) return false;
        if (saved.binding.harnessSessionId === null) {
          return (
            binding.harnessSessionId === null && launchKey(saved.binding) === launchKey(binding)
          );
        }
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
    if (!localId || !binding) return;
    if (keep) {
      const previous = privateLaunches.get(launch);
      privateLaunches.set(launch, {
        launch,
        localId,
        binding,
        id: previous?.id ?? ++nextPrivateId,
      });
    } else {
      privateLaunches.delete(launch);
    }
  }

  // An empty editor can still have an earlier refused or uncertain reply.
  function syncLaunch() {
    const { text, submissions } = drafts.getSnapshot(launch);
    if (binding) keepLaunch(text !== "" || submissions.length > 0);
    else if (interrupted) saveUnassigned(launch, text);
  }

  function uncertain() {
    for (const [id, recipient] of pending) drafts.markUncertain(recipient, id);
    pending.clear();
  }

  function interrupt() {
    ready = false;
    uncertain();
    interrupted = true;
    if (!binding) syncLaunch();
    refresh();
  }

  function identify(next: Binding | null) {
    if (!next) {
      interrupt();
      return;
    }
    const key = launchKey(next);
    const sameLaunch = binding ? launchKey(binding) === key : !interrupted;
    const sameConversation = binding?.harnessSessionId === next.harnessSessionId;
    if (!sameLaunch || (!sameConversation && binding?.harnessSessionId)) uncertain();
    const waiting = savedLaunches().filter(
      (entry) => entry.binding.harnessSessionId === null && launchKey(entry.binding) === key
    );

    if (target !== launch || !sameLaunch) {
      launch = drafts.openLaunch();
    }
    const current = drafts.getSnapshot(launch);
    if (waiting[0] && !current.text && !current.submissions.length) {
      launch = waiting[0].launch;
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
    // Reopening an unbound driver can produce more than one draft before
    // confirmation. Pin all of them now, including those outside the editor.
    for (const entry of waiting) entry.binding = next;
    const result = drafts.promoteLaunch(launch, recipient);
    if (result === "promoted") keepLaunch(false);
    else if (result === "occupied") keepLaunch(true);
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
      interrupt();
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
