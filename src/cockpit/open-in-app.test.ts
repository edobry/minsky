/**
 * `/r/<type>/<id>` opens the Cockpit app for a click in the Claude desktop app
 * on this Mac, and leads to the normal page for everyone else (mt#5963).
 *
 * Real HTTP requests to a server from `createCockpitServer`, with a stand-in for
 * the program that opens a link. No test may reach the real one: it would bring
 * a window to the front.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createServer } from "http";
import type { Server } from "http";
import { createCockpitServer } from "./server";
import { decideLinkTarget, type LinkRequest } from "./open-in-app";

const OWN_IPV4 = "100.101.102.103";
const OWN_IPV6 = "fd7a:115c:a1e0::1234:5678";
const PHONE = "100.101.102.200";

const UUID = "0f0f0f0f-1111-4222-8333-444444444444";
const TASK_LINK = "/r/task/mt%23900001";
const TASK_PAGE = "/tasks/mt%23900001";
const TASK_URI = "minsky://task/mt%23900001";
const TASK_OPENED = `${TASK_LINK}/opened`;

const CHROME_NAME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/156.0.0.0 Safari/537.36";
const SAFARI_NAME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) " +
  "Version/27.0 Safari/605.1.15";
const FIREFOX_NAME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:150.0) Gecko/20100101 Firefox/150.0";

const UNBRANDED = '"Chromium";v="156", "Not)A;Brand";v="24"';

/** A page load as the Claude pane sends it, passed on by Tailscale Serve. */
const PANE_HEADERS = {
  "x-forwarded-for": OWN_IPV4,
  "user-agent": CHROME_NAME,
  "sec-ch-ua": UNBRANDED,
  "sec-fetch-dest": "document",
};

type HeaderChanges = Record<string, string | undefined>;

/** The pane's headers with some changed, or removed where the value is undefined. */
function paneHeaders(changes: HeaderChanges = {}): Record<string, string> {
  return Object.fromEntries(
    Object.entries({ ...PANE_HEADERS, ...changes }).filter(
      (entry): entry is [string, string] => entry[1] !== undefined
    )
  );
}

let server: Server;
let baseUrl: string;
let opened: string[] = [];
let openError: Error | null = null;

beforeAll(async () => {
  const app = createCockpitServer({
    overrideToken: "test-open-in-app-token",
    overrideOpenInApp: {
      openUri: async (uri) => {
        opened.push(uri);
        if (openError) throw openError;
      },
      readOwnAddresses: () => [OWN_IPV4, OWN_IPV6],
    },
  });
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("unexpected address");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  opened = [];
  openError = null;
});

function get(path: string, headers: Record<string, string>, method = "GET"): Promise<Response> {
  return fetch(`${baseUrl}${path}`, { method, headers, redirect: "manual" });
}

describe("a click in the Claude app on this Mac", () => {
  test.each([
    ["task", TASK_LINK, TASK_URI],
    ["ask", `/r/ask/${UUID}`, `minsky://ask/${UUID}`],
    ["memory", `/r/memory/${UUID}`, `minsky://memory/${UUID}`],
    ["workspace", `/r/session/${UUID}`, `minsky://session/${UUID}`],
    ["pull request", "/r/changeset/900001", "minsky://changeset/900001"],
    [
      "pull request of a named repository",
      "/r/changeset/example%2Fdemo%2312",
      "minsky://changeset/example%2Fdemo%2312",
    ],
  ])("opens the %s in the app once", async (_name, link, uri) => {
    const response = await get(link, paneHeaders());

    expect(opened).toEqual([uri]);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${link}/opened`);
  });

  test("works over the Mac's IPv6 address, and when the browser sends no brand list", async () => {
    await get(TASK_LINK, paneHeaders({ "x-forwarded-for": OWN_IPV6, "sec-ch-ua": undefined }));

    expect(opened).toEqual([TASK_URI]);
  });

  test("ends on a page that says so, and loading that page again opens nothing", async () => {
    for (let load = 0; load < 2; load++) {
      const response = await get(TASK_OPENED, paneHeaders());
      const html = await response.text();

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(html).toContain("<h1>Opened in the Cockpit app</h1>");
      expect(html).toContain("Task mt#900001");
      expect(html).toContain(`href="${TASK_PAGE}"`);
      expect(html).not.toContain("<script");
    }
    expect(opened).toEqual([]);
  });

  test("says that the app did not open when macOS refuses the link", async () => {
    openError = new Error("no application knows this link");

    const response = await get(TASK_LINK, paneHeaders());
    const html = await response.text();

    expect(response.status).toBe(500);
    expect(html).toContain("<h1>The Cockpit app did not open</h1>");
    expect(html).toContain(`href="${TASK_PAGE}"`);
  });

  test("is never answered from a cache", async () => {
    for (const path of [TASK_LINK, TASK_OPENED]) {
      const response = await get(path, paneHeaders());
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });
});

describe("everyone else gets the normal page", () => {
  const cases: [string, HeaderChanges][] = [
    ["a phone", { "x-forwarded-for": PHONE }],
    ["a request that did not come through Tailscale", { "x-forwarded-for": undefined }],
    [
      "a list of addresses that contains this Mac's",
      { "x-forwarded-for": `${PHONE}, ${OWN_IPV4}` },
    ],
    ["Safari on this Mac", { "user-agent": SAFARI_NAME, "sec-ch-ua": undefined }],
    ["Firefox on this Mac", { "user-agent": FIREFOX_NAME, "sec-ch-ua": undefined }],
    ["Chrome on this Mac", { "sec-ch-ua": `${UNBRANDED}, "Google Chrome";v="156"` }],
    ["Edge on this Mac", { "sec-ch-ua": `"Microsoft Edge";v="156", ${UNBRANDED}` }],
    ["a prefetch", { "sec-purpose": "prefetch" }],
    ["an older form of prefetch", { purpose: "prefetch" }],
    ["a frame in another page", { "sec-fetch-dest": "iframe" }],
    ["an image in another page", { "sec-fetch-dest": "image" }],
    ["a program that is not a browser", { "sec-fetch-dest": undefined }],
  ];

  test.each(cases)("%s", async (_name, changes) => {
    for (const path of [TASK_LINK, TASK_OPENED]) {
      const response = await get(path, paneHeaders(changes));

      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe(TASK_PAGE);
    }
    expect(opened).toEqual([]);
  });

  test("a HEAD request", async () => {
    const response = await get(TASK_LINK, paneHeaders(), "HEAD");

    expect(response.status).toBe(302);
    expect(opened).toEqual([]);
  });

  test("a direct connection from another machine that claims this Mac's address", () => {
    const request = (remoteAddress: string | undefined): LinkRequest => ({
      method: "GET",
      headers: PANE_HEADERS,
      socket: { remoteAddress },
    });

    expect(decideLinkTarget(request("192.0.2.7"), [OWN_IPV4])).toBe("other-device");
    expect(decideLinkTarget(request(undefined), [OWN_IPV4])).toBe("other-device");
    expect(decideLinkTarget(request("127.0.0.1"), [OWN_IPV4])).toBe("app");
  });
});

describe("a link that names no item opens nothing", () => {
  test.each([
    ["a type links do not use", `/r/conversation/${UUID}`],
    ["an unknown type", "/r/widget/900001"],
    ["a property every object has", "/r/constructor/900001"],
    ["a task id without a number", "/r/task/mt%23"],
    ["a task id with text after it", "/r/task/mt%23900001%20extra"],
    ["a task id that looks like an option", "/r/task/-a"],
    ["an ask that is not a UUID", "/r/ask/900001"],
    ["a memory with a character too many", `/r/memory/${UUID}0`],
    ["a workspace that is a path", "/r/session/..%2F..%2Fetc"],
    ["a pull request that is not a number", "/r/changeset/abc"],
  ])("%s", async (_name, path) => {
    for (const link of [path, `${path}/opened`]) {
      const response = await get(link, paneHeaders());

      expect(response.status).toBe(404);
      expect(await response.text()).toContain("This link names no Cockpit item");
    }
    expect(opened).toEqual([]);
  });
});
