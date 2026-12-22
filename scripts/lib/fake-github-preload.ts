/**
 * Preload for `verify-local-reviewer-retrigger.ts`: answers api.github.com inside the process
 * and refuses every other address off this machine, so the reviewer under test can reach
 * neither GitHub nor a model. Each GitHub call is printed as one JSON line.
 */

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const realFetch = globalThis.fetch;

function github(method: string, path: string): Response {
  if (method === "POST" && path.endsWith("/access_tokens")) {
    return Response.json(
      { token: "synthetic-installation-token", expires_at: "2099-01-01T00:00:00Z" },
      { status: 201 }
    );
  }
  if (method === "GET" && /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(path)) {
    return Response.json({
      number: 1,
      state: "open",
      draft: false,
      user: { login: "synthetic-author" },
      head: { sha: "0".repeat(40) },
    });
  }
  return Response.json({ message: "not provided by the fake GitHub" }, { status: 404 });
}

async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const { hostname, pathname } = new URL(request.url);
  if (LOOPBACK.has(hostname)) return realFetch(request);
  if (hostname !== "api.github.com") throw new Error(`blocked by the check: ${hostname}`);
  const body = request.method === "GET" ? "" : await request.text();
  console.log(JSON.stringify({ event: "fake_github", method: request.method, pathname, body }));
  return github(request.method, pathname);
}

globalThis.fetch = Object.assign(fakeFetch, { preconnect: realFetch.preconnect });
