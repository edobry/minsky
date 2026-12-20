/**
 * The restart rows and restart-loop banner both service status cards share.
 *
 * Run via: bun run test:components
 */
import { describe, test, expect, afterEach } from "bun:test";
import { render, screen, cleanup } from "@testing-library/react";
import {
  RestartLoopBanner,
  ServiceRestartRows,
  type ServiceRestartPayload,
} from "./ServiceRestartRows";

const NO_LOG = "the tray app has written no log on this machine";

function restarts(over: Partial<ServiceRestartPayload> = {}): ServiceRestartPayload {
  return { count24h: 0, unknownReason: null, loopBasis: "crashes", lastCrash: null, ...over };
}

function renderRows(r: ServiceRestartPayload | null | undefined) {
  return render(
    <dl>
      <ServiceRestartRows restarts={r} />
    </dl>
  );
}

afterEach(cleanup);

describe("ServiceRestartRows", () => {
  test("shows a known count, zero included", () => {
    const { container } = renderRows(restarts({ count24h: 0 }));

    expect(screen.getByText("Restarts (24h)")).toBeTruthy();
    expect(container.textContent).toContain("Restarts (24h)0");
    expect(container.textContent).not.toContain("unknown");
  });

  test("shows unknown, never 0, when the source could not answer, with the reason on hover", () => {
    const { container } = renderRows(restarts({ count24h: null, unknownReason: NO_LOG }));

    expect(screen.getByText("unknown").getAttribute("title")).toBe(NO_LOG);
    expect(container.textContent).not.toContain("0");
  });

  test("renders nothing without a restart source", () => {
    expect(renderRows(null).container.textContent).toBe("");
    cleanup();
    expect(renderRows(undefined).container.textContent).toBe("");
  });

  test("shows the last exit's class and time when it was a crash", () => {
    const at = new Date(Date.now() - 5 * 60_000).toISOString();
    renderRows(
      restarts({ count24h: 2, lastCrash: { exitClass: "crash", cause: "unprompted", at } })
    );

    const cell = screen.getByText(/^crash · /);
    expect(screen.getByText("Last exit")).toBeTruthy();
    expect(cell.getAttribute("title")).toBe(`crash (unprompted) at ${at}`);
  });

  test("shows no last-exit row when the last exit was not a crash", () => {
    const { container } = renderRows(restarts({ count24h: 2, lastCrash: null }));

    expect(container.textContent).not.toContain("Last exit");
  });
});

describe("RestartLoopBanner", () => {
  test("names crashes when the source counted crashes", () => {
    const { container } = render(
      <RestartLoopBanner active code="A10" restarts={restarts({ count24h: 5 })} />
    );

    expect(container.textContent).toContain("A10 — Restart loop: more than 3 crashes");
  });

  test("names restarts when the source cannot tell them apart", () => {
    const { container } = render(
      <RestartLoopBanner active code="M3" restarts={restarts({ loopBasis: "restarts" })} />
    );

    expect(container.textContent).toContain("M3 — Restart loop: more than 3 restarts");
  });

  test("renders nothing while the anomaly is off", () => {
    const { container } = render(
      <RestartLoopBanner active={false} code="M3" restarts={restarts()} />
    );

    expect(container.textContent).toBe("");
  });
});
