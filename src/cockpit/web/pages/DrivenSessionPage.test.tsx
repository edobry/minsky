/**
 * DrivenSessionPage tests (mt#2751, Rung 2B).
 *
 * Stubs the global `WebSocket` constructor (mirrors `ConversationPage.test.tsx`'s
 * `StubEventSource` for the SSE case) to exercise the whole page — status bar,
 * ConversationView (drivenSessionId variant), and composer — off simulated
 * frames matching the real mt#2750 stream-json protocol, without a live spawn.
 *
 * Run via:
 *   bun run test:components
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { render, screen, cleanup, fireEvent, waitFor, act } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { clock } from "@minsky/shared/test-support/fake-clock";
import { passTime, startFakeClock, stopFakeClock } from "../test-utils/fake-clock";
import { createTestQueryClient } from "../test-utils/query-client";
import { TabBar } from "../components/TabBar";
import { TabsProvider } from "../lib/tabs";
import { DrivenSessionPage } from "./DrivenSessionPage";
import { AgentDrivenPeek } from "../widgets/AgentDrivenPeek";

// ---------------------------------------------------------------------------
// Stub WebSocket (mirrors ../hooks/useDrivenSession.test.ts's StubWebSocket)
// ---------------------------------------------------------------------------

type WsListener = (ev: unknown) => void;

class StubWebSocket {
  static instances: StubWebSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState = StubWebSocket.CONNECTING;
  sent: string[] = [];
  private listeners = new Map<string, WsListener[]>();

  constructor(url: string) {
    this.url = url;
    StubWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: WsListener): void {
    const bucket = this.listeners.get(type) ?? [];
    bucket.push(listener);
    this.listeners.set(type, bucket);
  }
  removeEventListener(): void {
    // not exercised by this suite
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = StubWebSocket.CLOSED;
  }
  simulateOpen(): void {
    this.readyState = StubWebSocket.OPEN;
    this.dispatch("open", {});
  }
  simulateMessage(payload: unknown): void {
    this.dispatch("message", { data: JSON.stringify(payload) });
  }
  simulateError(): void {
    this.dispatch("error", {});
  }
  simulateClose(code = 1006): void {
    this.readyState = StubWebSocket.CLOSED;
    this.dispatch("close", { code });
  }
  private dispatch(type: string, ev: unknown): void {
    for (const l of this.listeners.get(type) ?? []) l(ev);
  }
}

const TAB_STORAGE = "cockpit.tabs.v1"; // gitleaks:allow
let originalWebSocket: typeof globalThis.WebSocket;
let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  // Own just this page's timers. Other files in the same process can still
  // have work scheduled on the shared browser window.
  startFakeClock();
  localStorage.removeItem(TAB_STORAGE);
  StubWebSocket.instances = [];
  originalWebSocket = globalThis.WebSocket;
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ sessions: [] })) as unknown as typeof fetch;
  // @ts-expect-error — replacing WebSocket with a stub for testing
  globalThis.WebSocket = StubWebSocket;
});

afterEach(() => {
  cleanup();
  stopFakeClock();
  localStorage.removeItem(TAB_STORAGE);
  globalThis.WebSocket = originalWebSocket;
  globalThis.fetch = originalFetch;
  StubWebSocket.instances = [];
});

function firstWs(): StubWebSocket {
  const ws = StubWebSocket.instances[0];
  if (!ws) throw new Error("expected a StubWebSocket instance to have been constructed");
  return ws;
}

function currentWs(): StubWebSocket {
  const socket = StubWebSocket.instances.at(-1);
  if (!socket) throw new Error("expected an active drive channel");
  return socket;
}

function renderPage(id: string, query = "") {
  const client = createTestQueryClient({ gcTime: Infinity });
  // Keep the transcript's link previews local. No test here needs a live entity index.
  const widget = (payload: unknown) => ({ state: "ok", payload });
  client.setQueryData(["agents"], widget({ agents: [] }));
  client.setQueryData(["context-inspector", "sessions"], widget({ sessions: [] }));
  client.setQueryData(["widget", "memories-list", "", "", true], widget({ records: [] }));
  for (const kind of ["tasks", "changesets", "ask-ids"]) {
    client.setQueryData(["entity-index", kind], []);
  }
  return render(
    <MemoryRouter initialEntries={[`/driven/${id}${query ? `?${query}` : ""}`]}>
      <QueryClientProvider client={client}>
        <TabsProvider>
          <TabBar />
          <Link to="/driven/missing%20drive">{VISIT_MISSING}</Link>
          <Routes>
            <Route path="/driven/:id" element={<DrivenSessionPage />} />
          </Routes>
        </TabsProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
}

function activeTabTitle() {
  return screen.getByRole("link", { current: "location" }).getAttribute("title");
}

const VISIT_MISSING = "Visit missing drive";
const MISSING_TAB = "missing drive (not found)";
const HEALTHY_ID = "healthy";
const HEALTHY_TAB = "Close healthy";

describe("Codex drives", () => {
  test("a crash keeps the conversation and shows why", () => {
    renderPage("codex");
    act(() => {
      currentWs().simulateOpen();
      currentWs().simulateMessage({ type: "minsky_acp_session_new", sessionId: "codex-1" });
      currentWs().simulateMessage({ type: "minsky_operator_input", text: "Saved question" });
      currentWs().simulateMessage({ type: "minsky_error", message: "Sign-in changed" });
    });
    expect(screen.getByText("Saved question")).toBeDefined();
    expect(screen.getByText("Sign-in changed")).toBeDefined();
    expect(screen.queryByText(/It may not exist/)).toBeNull();
  });

  test("a failed reply shows its reason while the drive stays live", () => {
    renderPage("codex");
    const reason = "Codex could not finish this reply.";
    act(() => {
      currentWs().simulateOpen();
      currentWs().simulateMessage({ type: "minsky_acp_session_new", sessionId: "codex-1" });
      currentWs().simulateMessage({ type: "minsky_operator_input", text: "go" });
      currentWs().simulateMessage({
        type: "minsky_acp_prompt_result",
        stopReason: "error",
        error: reason,
      });
    });
    expect(screen.getByText("Live")).toBeDefined();
    expect(screen.getByText(reason)).toBeDefined();
    act(() => currentWs().simulateMessage({ type: "minsky_operator_input", text: "again" }));
    expect(screen.queryByText(reason)).toBeNull();
  });
});

describe("Conversation drafts", () => {
  const draftInput = () => screen.getByTestId("driven-composer-input") as HTMLTextAreaElement;
  const typeDraft = (value: string) => fireEvent.change(draftInput(), { target: { value } });
  const sendDraft = () => fireEvent.keyDown(draftInput(), { key: "Enter" });

  function identify(
    harnessSessionId: string,
    driverGeneration = 0,
    projectId = "invoice",
    driverInstanceId = `instance-${driverGeneration}`
  ) {
    const socket = currentWs();
    act(() => {
      socket.simulateOpen();
      socket.simulateMessage({ type: "system", subtype: "init", session_id: harnessSessionId });
      socket.simulateMessage({
        type: "minsky_draft_target",
        projectId,
        harnessKind: "codex",
        harnessSessionId,
        driverGeneration,
        driverInstanceId,
      });
    });
    return socket;
  }

  test("a quick reply follows the conversation to the full page, never another project", () => {
    const quick = render(<AgentDrivenPeek sessionId="quick-invoice" />);
    const initial = identify("invoice-export");
    typeDraft("Prefer tax per line");
    expect(initial.sent).toHaveLength(0);
    quick.unmount();
    const other = renderPage("other-project");
    identify("invoice-export", 0, "payroll");
    expect(draftInput().value).toBe("");
    other.unmount();
    renderPage("new-drive");
    const channel = identify("invoice-export", 1);
    expect(draftInput().value).toBe("Prefer tax per line");
    expect(screen.getByText("Unsent")).toBeDefined();
    expect(channel.sent).toHaveLength(0);
  });

  test("typing and pressing Enter offline does not schedule a send when the channel opens", () => {
    renderPage("offline");
    typeDraft("No automatic delivery");
    sendDraft();
    const socket = identify("invoice-review");
    expect(socket.sent).toHaveLength(0);
    expect(draftInput().value).toBe("No automatic delivery");
    expect(screen.getByText("Unsent")).toBeDefined();
  });

  function waitingForIdentity(driverGeneration: number) {
    const socket = currentWs();
    act(() => {
      socket.simulateOpen();
      socket.simulateMessage({
        type: "minsky_draft_target",
        projectId: "invoice",
        harnessKind: "codex",
        harnessSessionId: null,
        driverGeneration,
        driverInstanceId: `instance-${driverGeneration}`,
      });
    });
    return socket;
  }

  test("a new drive accepts a deliberate initial prompt with no speculative recipient", () => {
    renderPage("waiting-for-input");
    const socket = waitingForIdentity(0);
    typeDraft("Write an invoice test");
    expect(socket.sent).toEqual([]);
    sendDraft();
    const request = JSON.parse(socket.sent[0] ?? "{}");
    expect(request).toMatchObject({
      type: "minsky_draft_launch",
      localId: "waiting-for-input",
      driverInstanceId: "instance-0",
      harnessSessionId: null,
      driverGeneration: 0,
      projectId: "invoice",
      text: "Write an invoice test",
    });
    expect(draftInput().value).toBe("Write an invoice test");
    act(() =>
      socket.simulateMessage({
        type: "minsky_draft_target",
        projectId: "invoice",
        harnessKind: "codex",
        harnessSessionId: "new-invoice",
        driverInstanceId: "instance-0",
        driverGeneration: 0,
      })
    );
    act(() =>
      socket.simulateMessage({
        type: "minsky_draft_receipt",
        submissionId: request.submissionId,
        accepted: true,
      })
    );
    expect(draftInput().value).toBe("");
    expect(socket.sent).toHaveLength(1);
  });

  test("a replacement at the same address and generation cannot promote a private draft", () => {
    const first = renderPage("reused-address");
    waitingForIdentity(0);
    typeDraft("First driver only");
    first.unmount();
    const second = renderPage("reused-address");
    const replacement = identify("new-at-same-address", 0, "invoice", "replacement-driver");
    expect(draftInput().value).toBe("");
    expect(screen.queryByText("First driver only")).toBeNull();
    expect(replacement.sent).toHaveLength(0);
    second.unmount();
    renderPage("reused-address");
    const original = identify("confirmed-first");
    expect(draftInput().value).toBe("First driver only");
    expect(original.sent).toHaveLength(0);
  });

  test("an unbound target without an instance cannot authorize a first message", () => {
    renderPage("missing-instance");
    const socket = currentWs();
    act(() => {
      socket.simulateOpen();
      socket.simulateMessage({
        type: "minsky_draft_target",
        projectId: "invoice",
        harnessKind: "codex",
        harnessSessionId: null,
        driverGeneration: 0,
      });
    });
    typeDraft("Keep it in the editor");
    sendDraft();
    expect(socket.sent).toHaveLength(0);
    expect(draftInput().value).toBe("Keep it in the editor");
  });

  test("a private draft follows only the original launch across navigation", () => {
    const first = renderPage("start-before-name");
    waitingForIdentity(4);
    typeDraft("Private before adoption");
    first.unmount();
    const second = renderPage("start-before-name");
    const replacement = identify("new-recipient", 5);
    expect(draftInput().value).toBe("");
    // Reusing a drive address must not disclose a different driver's private text.
    expect(screen.queryByText("Private before adoption")).toBeNull();
    expect(replacement.sent).toHaveLength(0);
    second.unmount();
    renderPage("start-before-name");
    const original = identify("initial-recipient", 4);
    expect(draftInput().value).toBe("Private before adoption");
    expect(original.sent).toHaveLength(0);
  });

  test("a confirmed first send removes just its own separate draft", () => {
    const original = renderPage("already-writing");
    identify("two-editors");
    typeDraft("Keep typing this");
    original.unmount();
    renderPage("incoming");
    const socket = waitingForIdentity(6);
    typeDraft("The first prompt");
    sendDraft();
    const { submissionId } = JSON.parse(socket.sent[0] ?? "{}");
    identify("two-editors", 6);
    expect(screen.getByText("The first prompt")).toBeDefined();
    act(() =>
      socket.simulateMessage({ type: "minsky_draft_receipt", submissionId, accepted: true })
    );
    expect(screen.queryByText("The first prompt")).toBeNull();
    expect(draftInput().value).toBe("Keep typing this");
    expect(socket.sent).toHaveLength(1);
  });

  test.each(["erased", "accepted"])(
    "a refused first send stays recoverable after a newer edit is %s",
    (later) => {
      const address = `first-recovery-${later}`;
      const page = renderPage(address);
      const socket = waitingForIdentity(0);
      typeDraft("Earlier refused prompt");
      sendDraft();
      const receipt = (index: number, accepted: boolean) => {
        const { submissionId } = JSON.parse(socket.sent[index] ?? "{}");
        act(() => socket.simulateMessage({ type: "minsky_draft_receipt", submissionId, accepted }));
      };
      receipt(0, false);
      typeDraft("Later edit");
      if (later === "erased") typeDraft("");
      else {
        sendDraft();
        receipt(1, true);
      }
      expect(draftInput().value).toBe("");
      expect(screen.getByText("Earlier refused prompt")).toBeDefined();
      page.unmount();

      renderPage(address);
      const returned = identify(`confirmed-${later}`);
      expect(draftInput().value).toBe("");
      expect(screen.getByText("Earlier refused prompt")).toBeDefined();
      expect(screen.getByText("Not sent · Previous reply")).toBeDefined();
      expect(returned.sent).toHaveLength(0);
    }
  );

  test("a private draft stays out of another project even if the drive address is reused", () => {
    const source = renderPage("project-change");
    waitingForIdentity(1);
    typeDraft("Invoice only");
    source.unmount();
    renderPage("project-change");
    const next = identify("different-project", 1, "separate-project");
    expect(draftInput().value).toBe("");
    expect(screen.queryByText("Invoice only")).toBeNull();
    expect(next.sent).toHaveLength(0);
  });

  test("a private draft that meets an occupied conversation cannot move to the next recipient", () => {
    const original = renderPage("occupied-original");
    identify("occupied-recipient");
    typeDraft("The original text");
    original.unmount();

    renderPage("occupied-adoption");
    waitingForIdentity(7);
    typeDraft("Private note for the original");
    identify("occupied-recipient", 7);
    expect(draftInput().value).toBe("The original text");
    expect(screen.getByText("Private note for the original")).toBeDefined();

    const next = identify("different-recipient", 7);
    expect(draftInput().value).toBe("");
    // This text acquired a known recipient on collision. Even a separate
    // disclosure would reveal the first conversation's text to the next.
    expect(screen.queryByText("Private note for the original")).toBeNull();
    expect(next.sent).toHaveLength(0);
    identify("occupied-recipient", 7);
    expect(screen.getByText("Private note for the original")).toBeDefined();
    expect(draftInput().value).toBe("The original text");
  });

  test.each(["lost", "refused"])(
    "a separate first reply preserves its delivery state when the receipt is %s",
    (outcome) => {
      const recipient = `receipt-${outcome}`;
      const original = renderPage(`existing-${outcome}`);
      identify(recipient);
      typeDraft("An existing edit");
      original.unmount();

      renderPage(`first-${outcome}`);
      const socket = waitingForIdentity(3);
      typeDraft("Addressed first reply");
      sendDraft();
      const { submissionId } = JSON.parse(socket.sent[0] ?? "{}");
      identify(recipient, 3);
      expect(screen.getByText("Sending… · Separate reply")).toBeDefined();
      if (outcome === "lost") {
        act(() => socket.simulateClose(4001));
        act(() => clock.advanceTimersByTime(300));
        identify(recipient, 4);
        expect(screen.getByText("Delivery uncertain · Separate reply")).toBeDefined();
        expect(currentWs().sent).toHaveLength(0);
      } else {
        act(() =>
          socket.simulateMessage({ type: "minsky_draft_receipt", submissionId, accepted: false })
        );
        expect(screen.getByText("Not sent · Separate reply")).toBeDefined();
      }
      expect(screen.queryByText("Separate unsent draft from launch")).toBeNull();
      expect(screen.getByText("Addressed first reply")).toBeDefined();
      expect(draftInput().value).toBe("An existing edit");
      expect(socket.sent).toHaveLength(1);
    }
  );

  test("two unbound drivers keep both private drafts when the page reopens", () => {
    const first = renderPage("two-launches");
    waitingForIdentity(1);
    typeDraft("First launch draft");
    first.unmount();
    const second = renderPage("two-launches");
    waitingForIdentity(2);
    expect(draftInput().value).toBe("");
    typeDraft("Second launch draft");
    second.unmount();
    const third = renderPage("two-launches");
    const next = identify("unrelated-to-both", 3);
    expect(draftInput().value).toBe("");
    // Neither unbound draft belongs to this third driver, even in the disclosure.
    expect(screen.queryByText("First launch draft")).toBeNull();
    expect(screen.queryByText("Second launch draft")).toBeNull();
    expect(next.sent).toHaveLength(0);
    third.unmount();
    const other = renderPage("two-launches");
    const restored = waitingForIdentity(2);
    expect(draftInput().value).toBe("Second launch draft");
    expect(screen.queryByText("First launch draft")).toBeNull();
    expect(restored.sent).toHaveLength(0);
    other.unmount();
    renderPage("two-launches");
    const back = waitingForIdentity(1);
    expect(draftInput().value).toBe("First launch draft");
    expect(back.sent).toHaveLength(0);
  });

  test("all drafts for one launch stay with its first conversation on adoption", () => {
    const first = renderPage("same-launch");
    waitingForIdentity(4);
    typeDraft("Saved before navigation");
    first.unmount();

    renderPage("same-launch");
    typeDraft("Typed before the target");
    const socket = identify("same-first", 4);
    expect(draftInput().value).toBe("Typed before the target");
    expect(screen.getByText("Saved before navigation")).toBeDefined();

    identify("same-next", 4);
    expect(draftInput().value).toBe("");
    expect(screen.queryByText("Saved before navigation")).toBeNull();
    expect(screen.queryByText("Typed before the target")).toBeNull();
    identify("same-first", 4);
    expect(draftInput().value).toBe("Typed before the target");
    expect(screen.getByText("Saved before navigation")).toBeDefined();
    expect(socket.sent).toHaveLength(0);
  });

  test("a draft typed before the first target survives a collision with an existing reply", () => {
    const page = renderPage("collision-first");
    identify("collision-recipient");
    typeDraft("Already here");
    page.unmount();
    renderPage("collision-return");
    typeDraft("Also for the original");
    const socket = identify("collision-recipient");
    expect(draftInput().value).toBe("Already here");
    expect(screen.getByText("Also for the original")).toBeDefined();
    identify("other-collision-target");
    expect(draftInput().value).toBe("");
    expect(screen.queryByText("Also for the original")).toBeNull();
    expect(socket.sent).toHaveLength(0);
  });

  test("a second reply follows its confirmed conversation to quick reply on another drive", () => {
    const original = renderPage("two-replies");
    identify("two-replies-recipient");
    typeDraft("Main reply");
    original.unmount();
    const other = renderPage("two-replies-new");
    waitingForIdentity(8);
    typeDraft("Keep this one too");
    identify("two-replies-recipient", 8);
    expect(screen.getByText("Keep this one too")).toBeDefined();
    other.unmount();

    render(<AgentDrivenPeek sessionId="read-confirmed-here" />);
    const quick = identify("two-replies-recipient", 2, "unrelated");
    expect(draftInput().value).toBe("");
    expect(screen.queryByText("Keep this one too")).toBeNull();
    identify("two-replies-recipient", 3);
    expect(draftInput().value).toBe("Main reply");
    expect(screen.getByText("Keep this one too")).toBeDefined();
    expect(quick.sent).toHaveLength(0);
  });

  test("an offline edit before identification recovers only the last unassigned revision", () => {
    renderPage("offline-before-init");
    typeDraft("Discard this version");
    act(() => currentWs().simulateClose(4001));
    typeDraft("Keep only the edit");
    act(() => clock.advanceTimersByTime(300));
    const socket = identify("new-after-offline", 2);
    expect(draftInput().value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Unassigned drafts" }));
    expect(screen.queryByText("Discard this version")).toBeNull();
    expect(screen.getByText("Keep only the edit")).toBeDefined();
    expect(socket.sent).toHaveLength(0);
  });

  function checkUnassigned(text: string) {
    // A separate draft in the replacement composer still discloses the text.
    // Recovery must require a deliberate action outside the recipient's form.
    expect(screen.queryByText(text)).toBeNull();
    const trigger = screen.getByRole("button", { name: "Unassigned drafts" });
    expect(trigger.closest("form")).toBeNull();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Unassigned drafts" });
    expect(dialog.contains(screen.getByText(text))).toBe(true);
    expect(dialog.querySelector("form, textarea, [type=submit]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByText(text)).toBeNull();
  }

  test("an interruption before the first target leaves the draft outside the replacement", () => {
    renderPage("blind-launch");
    typeDraft("I typed before the handoff");
    act(() => currentWs().simulateClose(4001));
    act(() => clock.advanceTimersByTime(300));
    const socket = identify("adopted-before-init", 2);
    expect(draftInput().value).toBe("");
    checkUnassigned("I typed before the handoff");
    expect(draftInput().value).toBe("");
    expect(socket.sent).toHaveLength(0);
  });

  test("quick reply recovers only unassigned text on request, without a drive match", () => {
    const page = renderPage("left-before-init");
    typeDraft("No recipient when I left");
    page.unmount();
    render(<AgentDrivenPeek sessionId="another-address" />);
    const socket = identify("independent-quick-reply", 5);
    typeDraft("Keep my current reply");
    checkUnassigned("No recipient when I left");
    expect(draftInput().value).toBe("Keep my current reply");
    expect(socket.sent).toHaveLength(0);
  });

  test("a rejected submission stays editable, until the same writer deliberately sends again", () => {
    renderPage("retry-draft");
    const socket = identify("retry-invoice");
    typeDraft("Round separately");
    sendDraft();
    const { submissionId } = JSON.parse(socket.sent[0] ?? "{}");
    act(() =>
      socket.simulateMessage({ type: "minsky_draft_receipt", submissionId, accepted: false })
    );
    expect(draftInput().value).toBe("Round separately");
    expect(screen.getByText("Not sent")).toBeTruthy();
    expect(socket.sent).toHaveLength(1);
    sendDraft();
    expect(socket.sent).toHaveLength(2);
  });

  test("a receipt can clear only the exact revision that was submitted", () => {
    renderPage("receipt-case");
    const socket = identify("invoice-adjust");
    draftInput().focus();
    typeDraft("Confirm");
    sendDraft();
    const request = JSON.parse(socket.sent[0] ?? "{}");
    expect(request.type).toBe("minsky_draft_input");
    expect(request.harnessSessionId).toBe("invoice-adjust");
    expect(draftInput().value).toBe("Confirm");
    typeDraft("Different");
    typeDraft("Confirm");
    act(() =>
      socket.simulateMessage({
        type: "minsky_draft_receipt",
        submissionId: request.submissionId,
        accepted: true,
      })
    );
    expect(draftInput().value).toBe("Confirm");
    expect(document.activeElement).toBe(draftInput());
    sendDraft();
    const second = JSON.parse(socket.sent[1] ?? "{}");
    expect(second.submissionId).not.toBe(request.submissionId);
    act(() => socket.simulateMessage({ type: "minsky_operator_input", text: "Confirm" }));
    expect(draftInput().value).toBe("Confirm");
    act(() =>
      socket.simulateMessage({
        type: "minsky_draft_receipt",
        submissionId: second.submissionId,
        accepted: true,
      })
    );
    expect(draftInput().value).toBe("");
  });

  test("a quiet driver can reconnect repeatedly after announcing only its target", () => {
    renderPage("quiet-launch");
    for (let attempt = 0; attempt < 4; attempt++) {
      const socket = waitingForIdentity(0);
      act(() => socket.simulateClose(1006));
      // A working connection restarts the delay. No ordinary transcript frame
      // was needed and the identity message must not be added to history.
      act(() => clock.advanceTimersByTime(500));
      expect(currentWs()).not.toBe(socket);
      expect(socket.sent).toHaveLength(0);
    }
    expect(screen.queryByText(/minsky_draft_target/)).toBeNull();
  });

  test("a malformed target does not reset reconnect backoff", () => {
    renderPage("quiet-broken");
    const socket = waitingForIdentity(0);
    act(() => socket.simulateClose(1006));
    act(() => clock.advanceTimersByTime(500));
    const next = currentWs();
    expect(next).not.toBe(socket);
    act(() => {
      next.simulateOpen();
      next.simulateMessage({ type: "minsky_draft_target" });
      next.simulateClose(1006);
    });
    act(() => clock.advanceTimersByTime(500));
    expect(currentWs()).toBe(next);
    act(() => clock.advanceTimersByTime(500));
    expect(currentWs()).not.toBe(next);
  });

  test("a live disconnect and automatic reconnect cannot send an offline edit", () => {
    renderPage("interrupted-invoice");
    const previous = identify("live-invoice");
    typeDraft("Before the restart");
    act(() => previous.simulateClose(1006));
    expect(screen.getByText("Reconnecting…")).toBeDefined();
    expect(draftInput().disabled).toBe(false);
    typeDraft("Updated while offline");
    sendDraft();
    expect(previous.sent).toHaveLength(0);

    act(() => clock.advanceTimersByTime(500));
    const next = identify("live-invoice", 1);
    expect(next).not.toBe(previous);
    expect(next.sent).toHaveLength(0);
    expect(draftInput().value).toBe("Updated while offline");
    expect(screen.getByText("Unsent")).toBeDefined();

    sendDraft();
    expect(next.sent).toHaveLength(1);
    expect(JSON.parse(next.sent[0] ?? "{}")).toMatchObject({
      text: "Updated while offline",
      harnessSessionId: "live-invoice",
      driverGeneration: 1,
    });
  });

  test("a driver swap keeps the uncertain submission with its original recipient", () => {
    renderPage("adopt");
    const socket = identify("original");
    typeDraft("For the first conversation");
    sendDraft();
    act(() => socket.simulateClose(4001));
    act(() => clock.advanceTimersByTime(300));
    const next = identify("replacement", 1);
    expect(draftInput().value).toBe("");
    expect(next.sent).toHaveLength(0);
    act(() => next.simulateClose(4001));
    act(() => clock.advanceTimersByTime(300));
    const original = identify("original", 2);
    expect(original.sent).toHaveLength(0);
    expect(draftInput().value).toBe("For the first conversation");
    expect(screen.getByText(/Delivery uncertain/)).toBeDefined();
  });
});

describe("Drive tabs", () => {
  test("a pre-init error followed by a driver swap leaves the tab available for the retry", () => {
    renderPage(HEALTHY_ID);
    const socket = currentWs();
    act(() => {
      socket.simulateOpen();
      socket.simulateMessage({ type: "minsky_error", message: "Driver changing" });
    });
    expect(activeTabTitle()).toBe(HEALTHY_ID);
    act(() => socket.simulateClose(4001));
    expect(activeTabTitle()).toBe(HEALTHY_ID);
    act(() => clock.advanceTimersByTime(300));
    expect(currentWs()).not.toBe(socket);
    expect(activeTabTitle()).toBe(HEALTHY_ID);
  });

  test("a failed tab returns to saved tabs only after the same drive initializes", () => {
    const view = renderPage(HEALTHY_ID);
    fireEvent.click(screen.getByText(VISIT_MISSING));
    act(() => {
      currentWs().simulateOpen();
      currentWs().simulateMessage({ type: "minsky_error", message: "Driver unavailable" });
      currentWs().simulateClose();
    });
    expect(activeTabTitle()).toBe(MISSING_TAB);
    fireEvent.click(screen.getByRole("link", { name: HEALTHY_ID }));
    act(() => {
      currentWs().simulateOpen();
      currentWs().simulateMessage({ type: "system", subtype: "init", session_id: "other" });
    });
    fireEvent.click(screen.getByTitle(MISSING_TAB));
    act(() => currentWs().simulateOpen());
    expect(activeTabTitle()).toBe(MISSING_TAB);

    act(() => {
      currentWs().simulateMessage({ type: "system", subtype: "init", session_id: "back" });
    });
    expect(activeTabTitle()).toBe("missing drive");
    fireEvent.click(screen.getByRole("link", { name: HEALTHY_ID }));
    view.unmount();
    renderPage(HEALTHY_ID);
    expect(screen.getByLabelText("Close missing drive")).toBeDefined();
    expect(screen.queryByTitle(MISSING_TAB)).toBeNull();
  });

  test("a crash after the drive starts keeps the tab available", () => {
    renderPage(HEALTHY_ID);
    act(() => {
      firstWs().simulateOpen();
      firstWs().simulateMessage({ type: "system", subtype: "init", session_id: "started" });
      firstWs().simulateMessage({ type: "minsky_error", message: "Drive stopped" });
      firstWs().simulateClose();
    });
    expect(screen.getByText("Crashed")).toBeDefined();
    expect(activeTabTitle()).toBe(HEALTHY_ID);
  });

  test("a recoverable disconnect keeps the tab available after reload", () => {
    const view = renderPage(HEALTHY_ID);
    // WebSocket error can precede close. Only close decides whether to retry.
    act(() => firstWs().simulateError());
    act(() => firstWs().simulateClose());
    expect(screen.getByText("Reconnecting…")).toBeDefined();
    expect(activeTabTitle()).toBe(HEALTHY_ID);

    view.unmount();
    renderPage("another");
    expect(screen.getByLabelText(HEALTHY_TAB)).toBeDefined();
  });

  test("exhausting retries marks only the failed tab and drops it from restored tabs", () => {
    const view = renderPage(HEALTHY_ID);
    fireEvent.click(screen.getByText(VISIT_MISSING));

    for (const delayMs of [500, 1000, 1500, 2000, 2500]) {
      const socket = currentWs();
      act(() => socket.simulateClose());
      expect(screen.getByText("Reconnecting…")).toBeDefined();
      expect(screen.queryByTitle(MISSING_TAB)).toBeNull();
      act(() => clock.advanceTimersByTime(delayMs));
      expect(StubWebSocket.instances.at(-1)).not.toBe(socket);
    }
    act(() => currentWs().simulateClose());
    expect(screen.getByText(/Could not connect to the driven session channel/)).toBeDefined();
    expect(activeTabTitle()).toBe(MISSING_TAB);

    // The page stays mounted. Its previous channel state must not mark the next tab.
    fireEvent.click(screen.getByRole("link", { name: HEALTHY_ID }));
    expect(activeTabTitle()).toBe(HEALTHY_ID);
    expect(screen.getByTitle(MISSING_TAB)).toBeDefined();
    view.unmount();
    renderPage("another");
    expect(screen.queryByLabelText("Close missing drive")).toBeNull();
    expect(screen.getByLabelText(HEALTHY_TAB)).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("DrivenSessionPage (mt#2751)", () => {
  test("opens the driven-session WS channel for the URL's id", async () => {
    renderPage("driven-page-1");
    await waitFor(() => expect(StubWebSocket.instances).toHaveLength(1));
    expect(firstWs().url).toBe("/api/driven-session/driven-page-1/ws");
  });

  test("shows Connecting… before the channel opens", () => {
    renderPage("driven-page-2");
    expect(screen.getByText("Connecting…")).toBeDefined();
  });

  test("acceptance test 1 shape: init + streamed assistant text renders live, then sending forwards targeted input over the channel", async () => {
    renderPage("driven-page-3");
    await waitFor(() => expect(StubWebSocket.instances).toHaveLength(1));

    firstWs().simulateOpen();
    firstWs().simulateMessage({ type: "system", subtype: "init", session_id: "harness-1" });
    // A transcript init can be replayed. Only a live target permits a draft send.
    firstWs().simulateMessage({
      type: "minsky_draft_target",
      projectId: null,
      harnessKind: "claude-code",
      harnessSessionId: "harness-1",
      driverGeneration: 0,
    });
    firstWs().simulateMessage({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "hello operator" }] },
    });
    // `result` marks the full agentic turn done — the channel is ready for the
    // next operator message (interactionState back to "awaiting-input").
    firstWs().simulateMessage({ type: "result", subtype: "success", total_cost_usd: 0.01 });

    await waitFor(() => expect(screen.getByText("hello operator")).toBeDefined());
    expect(screen.getByText("Live")).toBeDefined();

    // The reply follows its conversation even when another driver takes over.
    const textarea = screen.getByLabelText("Message to this conversation") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "continue please" } });
    fireEvent.click(screen.getByText("Send"));

    await waitFor(() => expect(firstWs().sent).toHaveLength(1));
    const submitted = JSON.parse(firstWs().sent[0] ?? "{}");
    expect(submitted).toEqual({
      type: "minsky_draft_input",
      projectId: null,
      harnessKind: "claude-code",
      harnessSessionId: "harness-1",
      driverGeneration: 0,
      text: "continue please",
      submissionId: expect.any(String),
    });
    expect(textarea.value).toBe("continue please");
    firstWs().simulateMessage({
      type: "minsky_draft_receipt",
      submissionId: submitted.submissionId,
      accepted: true,
    });
    await waitFor(() => expect(textarea.value).toBe(""));
  });

  test("acceptance test 1 shape: a tool-use block renders DURING execution (mid-stream, before content_block_stop/result)", async () => {
    renderPage("driven-page-tool-use");
    await waitFor(() => expect(StubWebSocket.instances).toHaveLength(1));

    firstWs().simulateOpen();
    firstWs().simulateMessage({ type: "system", subtype: "init", session_id: "harness-tool" });
    firstWs().simulateMessage({ type: "stream_event", event: { type: "message_start" } });
    firstWs().simulateMessage({
      type: "stream_event",
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_1", name: "mcp__minsky__tasks_get" },
      },
    });
    firstWs().simulateMessage({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"taskId":"mt#2751"}' },
      },
    });

    // Still mid-execution — no content_block_stop/message_stop/result yet —
    // the tool-call element is already visible (renders DURING execution,
    // not only after the turn completes). Display is the friendly form
    // (mt#2790: "<server> · <tool>", raw name moved to the `title` attr).
    await waitFor(() => expect(screen.getByText("minsky · tasks_get")).toBeDefined());
    expect(screen.getByTitle("mcp__minsky__tasks_get")).toBeDefined();
    expect(screen.getByText("Live")).toBeDefined();
  });

  test("acceptance test 3 shape: a minsky_exit frame surfaces the exit and result summary rather than freezing", async () => {
    renderPage("driven-page-4");
    await waitFor(() => expect(StubWebSocket.instances).toHaveLength(1));

    firstWs().simulateOpen();
    firstWs().simulateMessage({ type: "system", subtype: "init", session_id: "harness-2" });
    firstWs().simulateMessage({
      type: "result",
      subtype: "success",
      total_cost_usd: 0.01,
      duration_ms: 1200,
      num_turns: 1,
    });
    firstWs().simulateMessage({ type: "minsky_exit", code: 0, signal: null, status: "exited" });

    // "Completed", not "Exited" (mt#3132): terminal conditions now read from
    // the shared outcome vocabulary both pipelines classify against, so a clean
    // exit is named the same thing here and on the transcript surface.
    await waitFor(() => expect(screen.getByText("Completed")).toBeDefined());
    expect(screen.getByText("1.2s · $0.0100 · 1 turn")).toBeDefined();

    const textarea = screen.getByLabelText("Message to this conversation") as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(true);
  });

  test("a channel that fails to connect (auth failure / unknown session) renders a readable error, not a frozen thread", async () => {
    renderPage("driven-page-5");
    await waitFor(() => expect(StubWebSocket.instances).toHaveLength(1));

    firstWs().simulateError();

    await waitFor(() =>
      expect(
        screen.getByText(
          "Could not connect to the driven session channel. It may not exist, or the connection was refused."
        )
      ).toBeDefined()
    );
  });

  test("a minsky_error frame (daemon-side crash mid-stream) surfaces as Crashed with the error text — 'surfaces the exit rather than freezing'", async () => {
    renderPage("driven-page-6");
    await waitFor(() => expect(StubWebSocket.instances).toHaveLength(1));

    firstWs().simulateOpen();
    firstWs().simulateMessage({ type: "system", subtype: "init", session_id: "harness-3" });
    firstWs().simulateMessage({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "working..." }] },
    });
    await waitFor(() => expect(screen.getByText("working...")).toBeDefined());

    firstWs().simulateMessage({
      type: "minsky_error",
      message: "Failed to start claude: ENOENT",
    });
    // The daemon closes the socket after a crash — the real behavior the prior
    // version of this test omitted, which let the crash-after-open bug through
    // (mt#2751 R2). With the socket closed, connectionState becomes "closed";
    // because the session DID start (harnessSessionId set from the init above),
    // the transcript must stay visible, NOT flip to the channel-failure state.
    firstWs().simulateClose();

    await waitFor(() => expect(screen.getByText("Crashed")).toBeDefined());
    expect(screen.getByText("Failed to start claude: ENOENT")).toBeDefined();
    // The transcript up to the crash point stays visible — not replaced by the
    // channel-failure ErrorState (the channel DID open; the session crashed).
    expect(screen.getByText("working...")).toBeDefined();
    // And explicitly NOT the never-opened connection-failure error.
    expect(screen.queryByText(/Could not connect to the driven session channel/)).toBeNull();
  });
});

describe("DrivenSessionPage — launch prefill auto-send (mt#3375)", () => {
  test("sends the primed command without a click, once the channel opens", async () => {
    renderPage("driven-prefill-1", `compose=${encodeURIComponent("/plan-task mt#3375")}`);
    await waitFor(() => expect(StubWebSocket.instances).toHaveLength(1));
    const ws = firstWs();

    // Nothing on the wire before open — the navigate fires before the child's
    // first frame, which is exactly the window the old seed-only behavior
    // existed to avoid.
    expect(ws.sent).toHaveLength(0);

    ws.simulateOpen();

    await waitFor(() => expect(ws.sent).toHaveLength(1));
    expect(JSON.parse(ws.sent[0] as string).text).toBe("/plan-task mt#3375");
  });

  test("leaves the composer empty — the command was sent, not staged", async () => {
    renderPage("driven-prefill-2", `compose=${encodeURIComponent("/plan-task mt#3375")}`);
    await waitFor(() => expect(StubWebSocket.instances).toHaveLength(1));
    firstWs().simulateOpen();

    const textarea = (await screen.findByLabelText(
      "Message to this conversation"
    )) as HTMLTextAreaElement;
    expect(textarea.value).toBe("");
  });

  test("sends exactly once, not on every re-render", async () => {
    renderPage("driven-prefill-3", `compose=${encodeURIComponent("hello")}`);
    await waitFor(() => expect(StubWebSocket.instances).toHaveLength(1));
    const ws = firstWs();
    ws.simulateOpen();
    await waitFor(() => expect(ws.sent).toHaveLength(1));

    // Any frame re-renders the page; the send must not repeat.
    ws.simulateMessage({ type: "system", subtype: "init", session_id: "harness-1" });
    ws.simulateMessage({ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } });

    await waitFor(() => expect(screen.getByText("hi")).toBeDefined());
    expect(ws.sent).toHaveLength(1);
  });

  test("sends nothing when the route carries no compose param", async () => {
    renderPage("driven-prefill-4");
    await waitFor(() => expect(StubWebSocket.instances).toHaveLength(1));
    const ws = firstWs();
    ws.simulateOpen();

    expect(ws.sent).toHaveLength(0);
  });
});

describe("DrivenSessionPage — the model that runs (mt#5990)", () => {
  /** What the page shows of the registry row itself, once a read of the registry has been answered. */
  const RUNS_ON = { harnessKind: "codex", authMode: "api-key" };

  /** Opens the page, and returns once it shows the answer to the read made at mount. */
  async function openWithRegistryRead(id: string): Promise<void> {
    renderPage(id);
    await waitFor(() => expect(StubWebSocket.instances).toHaveLength(1));
    await screen.findByText(`${RUNS_ON.harnessKind} · ${RUNS_ON.authMode}`);
  }

  /** Registry row whose argv says what the chat asked for. */
  function stubAsked(sessionId: string, asked: string): void {
    const body = {
      sessions: [
        { sessionId, harnessSessionId: "h1", status: "running", argv: ["--model", asked] },
      ],
    };
    globalThis.fetch = (async () => Response.json(body)) as unknown as typeof fetch;
  }

  async function runReporting(id: string, model: string): Promise<void> {
    renderPage(id);
    await waitFor(() => expect(StubWebSocket.instances).toHaveLength(1));
    firstWs().simulateOpen();
    firstWs().simulateMessage({ type: "system", subtype: "init", session_id: "h1", model });
  }

  test("names the version the run reports, with no notice when it is the one asked for", async () => {
    stubAsked("model-page-1", "claude-opus-5-6");
    await runReporting("model-page-1", "claude-opus-5-6");
    await waitFor(() => expect(screen.getByTestId("driven-model").textContent).toBe("Opus 5.6"));
    expect(screen.queryByTestId("driven-model-mismatch")).toBeNull();
  });

  test("says so when the run reports another version than the one asked for", async () => {
    stubAsked("model-page-2", "opus");
    await runReporting("model-page-2", "claude-opus-5-5");
    await waitFor(() =>
      expect(screen.getByTestId("driven-model-mismatch").textContent).toBe("asked for Opus 5.6")
    );
    expect(screen.getByTestId("driven-model").textContent).toBe("Opus 5.5");
  });

  test("says so for a chat resumed after a restart of the Cockpit, as for a new one", async () => {
    // Until the channel opens, the registry holds the placeholder loaded at
    // boot, with no argv. Opening the channel is what resumes the chat.
    let resumed = false;
    globalThis.fetch = (async () =>
      Response.json({
        sessions: [
          {
            ...RUNS_ON,
            sessionId: "model-page-3",
            harnessSessionId: "h1",
            status: resumed ? "running" : "reconnecting",
            argv: resumed ? ["--model", "claude-opus-5-6"] : [],
          },
        ],
      })) as unknown as typeof fetch;

    // The read made at mount is answered first, as it is before a resume ends.
    await openWithRegistryRead("model-page-3");
    resumed = true;
    firstWs().simulateOpen();
    firstWs().simulateMessage({
      type: "system",
      subtype: "init",
      session_id: "h1",
      model: "claude-opus-5-5",
    });

    await waitFor(() =>
      expect(screen.getByTestId("driven-model-mismatch").textContent).toBe("asked for Opus 5.6")
    );
  });

  test("keeps what it knows when the read made at channel open fails", async () => {
    let down = false;
    let failedReads = 0;
    globalThis.fetch = (async () =>
      !down
        ? Response.json({
            sessions: [
              {
                ...RUNS_ON,
                sessionId: "model-page-4",
                harnessSessionId: "h1",
                argv: ["--model", "opus"],
              },
            ],
          })
        : (failedReads++, new Response("down", { status: 503 }))) as unknown as typeof fetch;

    await openWithRegistryRead("model-page-4");
    down = true;
    firstWs().simulateOpen();
    firstWs().simulateMessage({
      type: "system",
      subtype: "init",
      session_id: "h1",
      model: "claude-opus-5-5",
    });
    await waitFor(() => expect(failedReads).toBeGreaterThan(0));
    // The page has the refusal now. What it makes of it takes no time, only a turn of the event loop.
    await passTime(0);

    expect(screen.getByTestId("driven-model-mismatch").textContent).toBe("asked for Opus 5.6");
  });
});
