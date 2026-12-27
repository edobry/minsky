import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import { gitHub, recover, undelivered, type Delivery, type GitHub } from "./deliveries";

const SINCE = new Date("2027-01-03T14:00:00Z");
let nextId = 1;
const attempt = (guid: string, minute: number, status_code: number, duration = 0.1): Delivery => ({
  id: nextId++,
  guid,
  delivered_at: `2027-01-03T14:${String(minute).padStart(2, "0")}:00Z`,
  duration,
  status: status_code === 200 ? "OK" : "failed",
  status_code,
  event: "pull_request",
  action: "opened",
});

/** Every webhook that is sent again arrives, except those in `lost`. */
function fake(attempts: Delivery[], lost: string[] = []) {
  const again: string[] = [];
  const github: GitHub = {
    attempts: async () => attempts,
    async sendAgain(id) {
      const { guid } = attempts.find((one) => one.id === id) as Delivery;
      again.push(guid);
      attempts.push(attempt(guid, 30, lost.includes(guid) ? 503 : 200));
    },
  };
  const said: string[] = [];
  const run = (execute: boolean) =>
    recover(
      github,
      SINCE,
      execute,
      (line) => void said.push(line),
      async () => {}
    );
  return { again, said, run };
}

test("undelivered keeps the latest attempt of what never arrived, oldest first", () => {
  const late = attempt("b", 9, 503);
  const early = attempt("a", 3, 0);
  const all = [late, attempt("b", 5, 502), attempt("ok", 6, 200), attempt("ok", 4, 503), early];
  expect(undelivered(all)).toEqual([early, late]);
});

describe("recover", () => {
  test("sends every missed webhook again, once, and sees it arrive", async () => {
    const { again, run } = fake([attempt("refused", 1, 502), attempt("off", 2, 503)]);
    expect(await run(true)).toBe(true);
    expect(again).toEqual(["refused", "off"]);
    expect(await run(true)).toBe(true);
    expect(again).toHaveLength(2);
  });

  test("a preview sends nothing and reports what is missing", async () => {
    const { again, said, run } = fake([attempt("off", 2, 503)]);
    expect(await run(false)).toBe(false);
    expect(again).toEqual([]);
    expect(said.some((line) => line.includes("off"))).toBe(true);
  });

  test("never repeats one that a Reviewer may have, and does not call that done", async () => {
    const { again, said, run } = fake([
      attempt("slow", 2, 0, 10),
      attempt("slow with a code", 3, 504, 10),
      attempt("recorded, then an error", 4, 500),
      attempt("refused", 5, 0),
      attempt("nobody behind the address", 6, 502),
      attempt("stopping", 7, 503),
      attempt("slow, then repeated by hand", 8, 0, 10),
      attempt("slow, then repeated by hand", 9, 502),
    ]);
    expect(await run(true)).toBe(false);
    expect(again).toEqual(["refused", "nobody behind the address", "stopping"]);
    expect(said.filter((line) => line.startsWith("  may have come"))).toHaveLength(4);
  });

  test("reports one that fails again", async () => {
    const { said, run } = fake([attempt("off", 2, 503)], ["off"]);
    expect(await run(true)).toBe(false);
    expect(said.some((line) => line.includes("still missing"))).toBe(true);
  });
});

describe("gitHub", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const app = () => ({ id: "7", key: privateKey });
  let server: ReturnType<typeof Bun.serve> | undefined;
  afterEach(() => server?.stop(true));

  test("signs as the app, reads pages until one is too old, and sends again", async () => {
    const calls: string[] = [];
    const old = { ...attempt("old", 0, 503), delivered_at: "2027-01-03T13:59:59Z" };
    const pages = [
      [attempt("new", 8, 200)],
      [attempt("mid", 4, 503), old],
      [attempt("no", 1, 503)],
    ];
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const [head, body, signature] = (request.headers.get("authorization") ?? "")
          .replace("Bearer ", "")
          .split(".") as [string, string, string];
        const signed = Buffer.from(`${head}.${body}`);
        if (!verify("RSA-SHA256", signed, publicKey, Buffer.from(signature, "base64url")))
          return new Response(null, { status: 401 });
        const url = new URL(request.url);
        calls.push(`${request.method} ${url.pathname}`);
        if (request.method === "POST") return Response.json({}, { status: 202 });
        const page = Number(url.searchParams.get("cursor") ?? 0);
        return Response.json(pages[page], {
          headers: { link: `<${url.origin}${url.pathname}?cursor=${page + 1}>; rel="next"` },
        });
      },
    });
    const github = gitHub(app, `http://127.0.0.1:${server.port}`);
    expect((await github.attempts(SINCE)).map(({ guid }) => guid)).toEqual(["new", "mid"]);
    await github.sendAgain(42);
    expect(calls).toEqual([
      "GET /app/hook/deliveries",
      "GET /app/hook/deliveries",
      "POST /app/hook/deliveries/42/attempts",
    ]);
  });

  test("never sends its token to another server", async () => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        Response.json([attempt("a", 5, 200)], {
          headers: { link: '<https://elsewhere.example/x>; rel="next"' },
        }),
    });
    const github = gitHub(app, `http://127.0.0.1:${server.port}`);
    await expect(github.attempts(SINCE)).rejects.toThrow("another server");
  });
});
