/**
 * The runtime rows and banners both service status cards share (mt#5483).
 *
 * Run via: bun run test:components
 */
import { describe, test, expect, afterEach } from "bun:test";
import { render, screen, cleanup } from "@testing-library/react";
import {
  ServiceRuntimeBanners,
  ServiceRuntimeRows,
  describeUnreachable,
  type ServiceRuntimePayload,
} from "./ServiceRuntimeRows";

const PROCESS_URL = "http://127.0.0.1:3000/health";
const PUBLIC_URL = "https://linkslate.example.ts.net/health";
const RUNNING = "177d43b12d0b51c8ac811671b53d8f0e854cba4e";
const HEAD = "c4773be4f98c00b5f1ec72522b0fa3254f2abdde";
const RESTART = "minsky mcp restart --execute";
const CODES = { restartOverdue: "M5", schemaNotCurrent: "M6", publicUnreachable: "M7" };

function runtime(over: Partial<ServiceRuntimePayload> = {}): ServiceRuntimePayload {
  return {
    reachability: {
      process: { url: PROCESS_URL, ok: true, statusCode: 200 },
      public: null,
    },
    runningCommit: RUNNING,
    startedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    checkout: {
      state: "current",
      head: RUNNING,
      behindForMs: null,
      waiting: null,
      restartExpectedWithinSeconds: 120,
      restartCommand: RESTART,
    },
    schema: null,
    anomalies: { publicUnreachable: false, restartOverdue: false, schemaNotCurrent: false },
    ...over,
  };
}

function renderRows(r: ServiceRuntimePayload | null) {
  return render(
    <dl>
      <ServiceRuntimeRows runtime={r} />
    </dl>
  );
}

afterEach(cleanup);

describe("ServiceRuntimeRows", () => {
  test("shows the running commit as a short hash, the start time and the checkout state", () => {
    renderRows(runtime());
    expect(screen.getByText("Running commit")).toBeTruthy();
    expect(screen.getByText(RUNNING.slice(0, 7))).toBeTruthy();
    expect(screen.getByText("Started")).toBeTruthy();
    expect(screen.getByText("Checkout")).toBeTruthy();
    expect(screen.getByText("current")).toBeTruthy();
  });

  test("a service with one endpoint has no Public URL row; one with two has it", () => {
    renderRows(runtime());
    expect(screen.queryByText("Public URL")).toBeNull();
    cleanup();

    renderRows(
      runtime({
        reachability: {
          process: { url: PROCESS_URL, ok: true, statusCode: 200 },
          public: { url: PUBLIC_URL, ok: false, statusCode: 502 },
        },
      })
    );
    expect(screen.getByText("Public URL")).toBeTruthy();
    expect(screen.getByText("502")).toBeTruthy();
  });

  test("facts the service does not report render no row", () => {
    renderRows(runtime({ runningCommit: null, startedAt: null, checkout: null, schema: null }));
    for (const label of ["Running commit", "Started", "Checkout", "Schema", "Public URL"]) {
      expect(screen.queryByText(label)).toBeNull();
    }
  });

  test("behind shows for how long; schema renders only when reported", () => {
    renderRows(
      runtime({
        checkout: {
          state: "behind",
          head: HEAD,
          behindForMs: 3 * 60_000,
          waiting: null,
          restartExpectedWithinSeconds: 120,
          restartCommand: RESTART,
        },
        schema: { state: "behind", pendingTags: ["0123_x", "0124_y"], apply: "apply-it" },
      })
    );
    expect(screen.getByText("behind for 3m")).toBeTruthy();
    expect(screen.getByText("behind (2 pending)")).toBeTruthy();
  });

  test("no runtime block (an older server) renders nothing", () => {
    const { container } = renderRows(null);
    expect(container.querySelector("dl")?.children.length).toBe(0);
  });
});

describe("describeUnreachable", () => {
  test("process down names the process URL", () => {
    const text = describeUnreachable(
      runtime({
        reachability: {
          process: { url: PROCESS_URL, ok: false, statusCode: null },
          public: { url: PUBLIC_URL, ok: false, statusCode: null },
        },
      })
    );
    expect(text).toContain("Process down");
    expect(text).toContain(PROCESS_URL);
    expect(text).not.toContain("Process up");
  });

  test("process up with the public URL failing says so, and that a restart will not help", () => {
    const text = describeUnreachable(
      runtime({
        reachability: {
          process: { url: PROCESS_URL, ok: true, statusCode: 200 },
          public: { url: PUBLIC_URL, ok: false, statusCode: null },
        },
      })
    );
    expect(text).toContain("Process up, public URL unreachable");
    expect(text).toContain(PUBLIC_URL);
    expect(text).toContain("Restarting the service will not help");
  });
});

describe("ServiceRuntimeBanners", () => {
  test("nothing anomalous renders no banner", () => {
    const { container } = render(<ServiceRuntimeBanners runtime={runtime()} codes={CODES} />);
    expect(container.textContent).toBe("");
  });

  test("restart overdue names the declared bound and the start command", () => {
    render(
      <ServiceRuntimeBanners
        codes={CODES}
        runtime={runtime({
          checkout: {
            state: "behind",
            head: HEAD,
            behindForMs: 4 * 60_000,
            waiting: null,
            restartExpectedWithinSeconds: 120,
            restartCommand: RESTART,
          },
          anomalies: { publicUnreachable: false, restartOverdue: true, schemaNotCurrent: false },
        })}
      />
    );
    const banner = screen.getByText(/M5/);
    expect(banner.textContent).toContain(RUNNING.slice(0, 7));
    expect(banner.textContent).toContain(HEAD.slice(0, 7));
    expect(banner.textContent).toContain("restart within 120s");
    expect(banner.textContent).toContain(RESTART);
  });

  test("schema behind carries the apply command the service named", () => {
    render(
      <ServiceRuntimeBanners
        codes={CODES}
        runtime={runtime({
          schema: {
            state: "behind",
            pendingTags: ["0123_x"],
            apply: "minsky persistence migrate --execute",
          },
          anomalies: { publicUnreachable: false, restartOverdue: false, schemaNotCurrent: true },
        })}
      />
    );
    expect(screen.getByText(/M6/).textContent).toContain("minsky persistence migrate --execute");
  });

  test("a card that words public reachability itself passes no code and gets no second banner", () => {
    const { container } = render(
      <ServiceRuntimeBanners
        codes={{ restartOverdue: "A7", schemaNotCurrent: "A8" }}
        runtime={runtime({
          reachability: {
            process: { url: PROCESS_URL, ok: true, statusCode: 200 },
            public: { url: PUBLIC_URL, ok: false, statusCode: null },
          },
          anomalies: { publicUnreachable: true, restartOverdue: false, schemaNotCurrent: false },
        })}
      />
    );
    expect(container.textContent).toBe("");
  });
});

describe("a service that is only waiting to restart", () => {
  for (const [waiting, text] of [
    ["request", "behind for 5m, waiting for a request to restart"],
    ["running-work", "behind for 5m, waiting for running work to finish"],
  ] as const) {
    test(`says so in the checkout row (${waiting})`, () => {
      renderRows(
        runtime({
          checkout: {
            state: "behind",
            head: HEAD,
            behindForMs: 5 * 60_000,
            waiting,
            restartExpectedWithinSeconds: 120,
            restartCommand: RESTART,
          },
        })
      );
      expect(screen.getByText(text)).toBeTruthy();
    });
  }
});
