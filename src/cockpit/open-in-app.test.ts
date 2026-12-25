/**
 * An item page loaded in the Claude desktop app on this Mac opens the item in the
 * Cockpit app. Every other request gets the normal page, as before (mt#5963).
 *
 * Real HTTP requests to a server from `createCockpitServer`, with a stand-in for
 * the program that opens a link. No test may reach the real one: it would bring
 * a window to the front.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the server reads the normal page from the real fs; "still gets that page" is the contract under test */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "fs";
import { createServer } from "http";
import type { Server } from "http";
import os from "os";
import path from "path";
import { createCockpitServer } from "./server";
import { isFromThisMac } from "./open-in-app";

const OWN_IPV4 = "100.101.102.103";
const OWN_IPV6 = "fd7a:115c:a1e0::1234:5678";
const PHONE = "100.101.102.200";

const UUID = "0f0f0f0f-1111-4222-8333-444444444444";
const TASK_PAGE = "/tasks/mt%23900001";
const TASK_URI = "minsky://task/mt%23900001";
const TASK_SHORT_PAGE = "/opened-in-app/task/mt%23900001";
const TASK_WEB_PAGE = `${TASK_PAGE}?view=web`;

const NORMAL_PAGE = '<!doctype html><html><body><div id="root"></div></body></html>\n';

const CHROME_NAME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/156.0.0.0 Safari/537.36";
/** What the pane of Claude desktop 19.39161.7 sent on 2026-12-22, with no `Sec-CH-UA`. */
const CLAUDE_NAME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Claude/19.39161.7 Chrome/156.0.8078.129 Safari/537.36";
const SAFARI_NAME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) " +
  "Version/27.0 Safari/605.1.15";
const FIREFOX_NAME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:150.0) Gecko/20100101 Firefox/150.0";

const UNNAMED = '"Chromium";v="156", "Not)A;Brand";v="24"';

/** A page load as the Claude pane sends it, passed on by Tailscale Serve. */
const PANE_HEADERS = {
  "x-forwarded-for": OWN_IPV4,
  "user-agent": CLAUDE_NAME,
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

let distDir: string;
let server: Server;
let baseUrl: string;
let opened: string[] = [];
let openError: Error | null = null;
let addressError: Error | null = null;

beforeAll(async () => {
  distDir = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-open-in-app-"));
  fs.writeFileSync(path.join(distDir, "index.html"), NORMAL_PAGE);
  const app = createCockpitServer({
    overrideToken: "test-open-in-app-token",
    overrideWebDistDir: distDir,
    overrideOpenInApp: {
      openUri: async (uri) => {
        opened.push(uri);
        if (openError) throw openError;
      },
      readOwnAddresses: () => {
        if (addressError) throw addressError;
        return [OWN_IPV4, OWN_IPV6];
      },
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
  fs.rmSync(distDir, { recursive: true, force: true });
});

beforeEach(() => {
  opened = [];
  openError = null;
  addressError = null;
});

function get(page: string, headers: Record<string, string>, method = "GET"): Promise<Response> {
  return fetch(`${baseUrl}${page}`, { method, headers, redirect: "manual" });
}

async function expectNormalPage(response: Response): Promise<void> {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-cache");
  expect(await response.text()).toBe(NORMAL_PAGE);
  expect(opened).toEqual([]);
}

describe("an item page loaded in the Claude app on this Mac", () => {
  test.each([
    ["task", TASK_PAGE, TASK_URI, TASK_SHORT_PAGE],
    ["ask", `/ask/${UUID}`, `minsky://ask/${UUID}`, `/opened-in-app/ask/${UUID}`],
    ["memory", `/memory/${UUID}`, `minsky://memory/${UUID}`, `/opened-in-app/memory/${UUID}`],
    ["workspace", `/agents/${UUID}`, `minsky://session/${UUID}`, `/opened-in-app/session/${UUID}`],
    [
      "pull request",
      "/changeset/900001",
      "minsky://changeset/900001",
      "/opened-in-app/changeset/900001",
    ],
    [
      "pull request of a named repository",
      "/changeset/example%2Fdemo%2312",
      "minsky://changeset/example%2Fdemo%2312",
      "/opened-in-app/changeset/example%2Fdemo%2312",
    ],
  ])("opens the %s in the app once", async (_name, page, uri, shortPage) => {
    const response = await get(page, paneHeaders());

    expect(opened).toEqual([uri]);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(shortPage);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  test("works over the Mac's IPv6 address, and whatever brand list the pane sends", async () => {
    await get(TASK_PAGE, paneHeaders({ "x-forwarded-for": OWN_IPV6, "sec-ch-ua": UNNAMED }));

    expect(opened).toEqual([TASK_URI]);
  });

  test("ends on a short page, and loading that page again opens nothing", async () => {
    for (let load = 0; load < 2; load++) {
      const response = await get(TASK_SHORT_PAGE, paneHeaders());
      const html = await response.text();

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(html).toContain("<h1>Opened in the Cockpit app</h1>");
      expect(html).toContain("Task mt#900001");
      expect(html).not.toContain("<script");
    }
    expect(opened).toEqual([]);
  });

  test("the short page's link shows the normal page and does not open the app", async () => {
    const shortPage = await (await get(TASK_SHORT_PAGE, paneHeaders())).text();
    expect(shortPage).toContain(`href="${TASK_WEB_PAGE}"`);

    await expectNormalPage(await get(TASK_WEB_PAGE, paneHeaders()));
  });

  test("other text in the address does not count as that link", async () => {
    await get(`${TASK_PAGE}?view=other&project=demo`, paneHeaders());

    expect(opened).toEqual([TASK_URI]);
  });

  test("says that the app did not open when macOS refuses the link", async () => {
    openError = new Error("no application knows this link");

    const response = await get(TASK_PAGE, paneHeaders());
    const html = await response.text();

    expect(response.status).toBe(500);
    expect(html).toContain("<h1>The Cockpit app did not open</h1>");
    expect(html).toContain(`href="${TASK_WEB_PAGE}"`);
  });
});

describe("every other request gets the normal page, as before", () => {
  const cases: [string, HeaderChanges][] = [
    // The Cockpit app and the browser checks load 127.0.0.1, with no proxy between.
    ["the pane's headers without a forwarded address", { "x-forwarded-for": undefined }],
    ["a phone", { "x-forwarded-for": PHONE }],
    [
      "a list of addresses that contains this Mac's",
      { "x-forwarded-for": `${PHONE}, ${OWN_IPV4}` },
    ],
    ["Safari on this Mac", { "user-agent": SAFARI_NAME, "sec-ch-ua": undefined }],
    ["Firefox on this Mac", { "user-agent": FIREFOX_NAME, "sec-ch-ua": undefined }],
    [
      "Chrome on this Mac",
      { "user-agent": CHROME_NAME, "sec-ch-ua": `${UNNAMED}, "Google Chrome";v="156"` },
    ],
    ["an unnamed Chromium, such as a headless check", { "user-agent": CHROME_NAME }],
    ["a Chromium that names no brand", { "user-agent": CHROME_NAME, "sec-ch-ua": UNNAMED }],
    ["a browser whose name only starts like Claude's", { "user-agent": "ClaudeBot/1.0" }],
    ["a browser that names no product at all", { "user-agent": undefined }],
    ["a prefetch", { "sec-purpose": "prefetch" }],
    ["a page loaded ahead of a click", { "sec-purpose": "prefetch;prerender" }],
    ["an older form of prefetch", { purpose: "prefetch" }],
    ["a frame in another page", { "sec-fetch-dest": "iframe" }],
    ["an image in another page", { "sec-fetch-dest": "image" }],
    ["a program that is not a browser", { "sec-fetch-dest": undefined }],
  ];

  test.each(cases)("%s", async (_name, changes) => {
    await expectNormalPage(await get(TASK_PAGE, paneHeaders(changes)));

    const shortPage = await get(TASK_SHORT_PAGE, paneHeaders(changes));
    expect(shortPage.status).toBe(302);
    expect(shortPage.headers.get("location")).toBe(TASK_PAGE);
  });

  test("a plain request to 127.0.0.1 for each of the five pages", async () => {
    const pages = [
      TASK_PAGE,
      `/ask/${UUID}`,
      `/memory/${UUID}`,
      `/agents/${UUID}`,
      "/changeset/900001",
    ];
    for (const page of pages) {
      await expectNormalPage(await get(page, { "sec-fetch-dest": "document" }));
    }
  });

  test("a HEAD request", async () => {
    const response = await get(TASK_PAGE, paneHeaders(), "HEAD");

    expect(response.status).toBe(200);
    expect(opened).toEqual([]);
  });

  test("the pane, when this Mac's addresses cannot be read", async () => {
    addressError = new Error("no network interfaces");

    await expectNormalPage(await get(TASK_PAGE, paneHeaders()));
  });

  test("only a real prefetch value counts as a prefetch", async () => {
    await get(TASK_PAGE, paneHeaders({ purpose: "dns-prefetch" }));

    expect(opened).toEqual([TASK_URI]);
  });

  test("a direct connection from another machine cannot claim this Mac's address", () => {
    const comesFromThisMac = (remoteAddress: string | undefined): boolean =>
      isFromThisMac({ method: "GET", headers: PANE_HEADERS, socket: { remoteAddress } }, () => [
        OWN_IPV4,
      ]);

    expect(comesFromThisMac("192.0.2.7")).toBe(false);
    expect(comesFromThisMac(undefined)).toBe(false);
    expect(comesFromThisMac("127.0.0.1")).toBe(true);
  });
});

describe("an address that names none of the five items gets the normal page in the pane", () => {
  test.each([
    ["the task list", "/tasks"],
    ["a page inside a workspace", `/agents/${UUID}/conversation`],
    ["another page under the same address", "/agents/cost"],
    ["a conversation", `/conversation/${UUID}`],
    ["a task id without a number", "/tasks/mt%23"],
    ["a task id with text after it", "/tasks/mt%23900001%20extra"],
    ["a task id with an unknown prefix", "/tasks/zz%23900001"],
    ["a task id that looks like an option", "/tasks/-a"],
    ["an ask that is not a UUID", "/ask/900001"],
    ["a memory with a character too many", `/memory/${UUID}0`],
    ["a workspace that is a path", "/agents/..%2F..%2Fetc"],
    ["a pull request that is not a number", "/changeset/abc"],
    ["a short page for an unknown type", "/opened-in-app/widget/900001"],
    ["a short page for a malformed id", "/opened-in-app/task/900001"],
  ])("%s", async (_name, page) => {
    await expectNormalPage(await get(page, paneHeaders()));
  });
});
