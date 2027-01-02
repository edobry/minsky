import { afterEach, expect, test } from "bun:test";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { focusManager, onlineManager } from "@tanstack/react-query";
import type { ClaudeFetch } from "../lib/conductor-claude";
import { CLAUDE_NOW, codexSample, ok } from "../lib/conductor-reading.fixtures";
import { passTime, startFakeClock, stopFakeClock } from "../test-utils/fake-clock";
import { activityName, ConductorPage, findBalance, renderPage } from "./conductor-page.fixtures";

afterEach(() => {
  cleanup();
  stopFakeClock();
  focusManager.setFocused(undefined);
});

const checking = "Checking for updates";
const standby = "Last check";
const liveInterval = 5_000;

test("checks stored balances on an open page and shows all outstanding reads", async () => {
  startFakeClock();
  const claude = Promise.withResolvers<ClaudeFetch>();
  const codex = Promise.withResolvers<ClaudeFetch>();
  const visits: boolean[] = [];
  let codexChecks = 0;
  let planChecks = 0;
  let groupChecks = 0;
  renderPage(
    <ConductorPage
      loadClaude={async (_signal, visit) => {
        visits.push(!!visit);
        return visits.length === 1 ? ok(CLAUDE_NOW) : claude.promise;
      }}
      loadCodex={async () => (++codexChecks === 1 ? codexSample() : codex.promise)}
      loadAntigravity={async () => {
        groupChecks++;
        return { observedAt: CLAUDE_NOW, groups: [] };
      }}
      loadPlan={async () => {
        planChecks++;
        return { state: "cant-tell", reason: "network", detail: null };
      }}
      now={() => CLAUDE_NOW}
    />
  );
  await findBalance("83% left");
  await screen.findByText(standby, { exact: false });
  await passTime(liveInterval);
  expect(visits).toEqual([true, false]);
  expect(codexChecks).toBe(2);
  expect(groupChecks).toBe(1);
  expect(planChecks).toBe(1);
  expect(await screen.findByText(checking)).toBeDefined();
  expect(await findBalance("83% left")).toBeDefined();
  await passTime(liveInterval);
  expect(visits).toEqual([true, false]);
  expect(codexChecks).toBe(2);
  codex.resolve(codexSample(26));
  expect(await findBalance("74% left")).toBeDefined();
  expect(screen.getByText(checking)).toBeDefined();
  claude.resolve({ status: "unavailable", reason: "network" });
  await screen.findByText(standby, { exact: false });
  expect(screen.queryByText(checking)).toBeNull();
});

test("the last automatic check advances without redating an unchanged reading", async () => {
  startFakeClock();
  let now = CLAUDE_NOW;
  renderPage(<ConductorPage loadClaude={async () => ok(CLAUDE_NOW)} now={() => now} />);
  const activity = await screen.findByRole("group", { name: activityName });
  const checkedAt = () => activity.querySelector("time")?.getAttribute("datetime");
  await waitFor(() => expect(checkedAt()).toBe(new Date(now).toISOString()));
  // The compact 24-hour clock uses the same convention as each window on the phone.
  expect(activity.querySelector("time")?.textContent).toBe(
    new Date(now).toLocaleTimeString(undefined, { hourCycle: "h23" })
  );
  const observed = screen.getByText(/Claude: last observed/).textContent?.split(" · ")[0] ?? "";
  expect(observed).toContain("last observed");
  now += liveInterval;
  await passTime(liveInterval);
  await waitFor(() => expect(checkedAt()).toBe(new Date(now).toISOString()));
  expect(screen.getByText(/Claude: last observed/).textContent?.split(" · ")[0]).toBe(observed);
  expect(activity.getAttribute("aria-busy")).toBe("false");
});

test("losing the connection leaves an outstanding check busy until it settles", async () => {
  startFakeClock();
  const online = onlineManager.isOnline();
  const held = Promise.withResolvers<ClaudeFetch>();
  try {
    onlineManager.setOnline(true);
    renderPage(<ConductorPage loadClaude={() => held.promise} />);
    const activity = await screen.findByRole("group", { name: activityName });
    await screen.findByText(checking);
    onlineManager.setOnline(false);
    await passTime(0);
    expect(activity.textContent).toContain(checking);
    expect(activity.getAttribute("aria-busy")).toBe("true");
    held.resolve(ok(CLAUDE_NOW));
    await screen.findByText("Waiting for connection");
    expect(activity.getAttribute("aria-busy")).toBe("false");
  } finally {
    held.resolve(ok(CLAUDE_NOW));
    onlineManager.setOnline(online);
  }
});

test("an offline page waits, reconnects without a reload and cancels on unmount", async () => {
  startFakeClock();
  const online = onlineManager.isOnline();
  const queued = Promise.withResolvers<ClaudeFetch>();
  const signals: (AbortSignal | undefined)[] = [];
  try {
    onlineManager.setOnline(false);
    const { unmount } = renderPage(
      <ConductorPage
        loadClaude={async (signal) => {
          signals.push(signal);
          return signals.length === 1 ? ok(CLAUDE_NOW) : queued.promise;
        }}
        now={() => CLAUDE_NOW}
      />
    );
    const activity = screen.getByRole("group", { name: activityName });
    expect(activity.textContent).toContain("Waiting for connection");
    expect(activity.getAttribute("aria-busy")).toBe("false");
    expect(signals).toHaveLength(0);
    onlineManager.setOnline(true);
    await screen.findByText(/Claude: last observed/);
    await screen.findByText(standby, { exact: false });
    expect(signals).toHaveLength(1);
    await passTime(liveInterval);
    await screen.findByText(checking);
    expect(activity.getAttribute("aria-busy")).toBe("true");
    expect(signals).toHaveLength(2);
    unmount();
    expect(signals[1]?.aborted).toBe(true);
    await passTime(liveInterval * 2);
    expect(signals).toHaveLength(2);
  } finally {
    onlineManager.setOnline(online);
    queued.resolve(ok(CLAUDE_NOW));
  }
});
