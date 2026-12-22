#!/usr/bin/env bun
// Executed with the runtime Bun inside each isolated container. Do not print response
// bodies, request headers or the process environment, even on failure.
import assert from "assert/strict";

const [, , service] = Bun.argv;
const reviewer = service === "reviewer";

// Before the service listens, a connect to an outgoing-range port can connect to
// itself and fail as a malformed response. Refuse such a PORT up front.
const rangeFile = "/proc/sys/net/ipv4/ip_local_port_range";
const [low = 0, high = 0] = (await Bun.file(rangeFile).text()).trim().split(/\s+/).map(Number);
assert(low > 0 && high >= low, `Cannot read the outgoing port range from ${rangeFile}`);
const port = Number(process.env.PORT);
assert(
  port < low || port > high,
  `PORT ${port} is inside this container's outgoing port range ${low}-${high}; choose one outside it`
);

const origin = `http://127.0.0.1:${process.env.PORT}`;
const deadline = performance.now() + 60_000;
const request = (path: string, init?: RequestInit) =>
  fetch(origin + path, { ...init, signal: AbortSignal.timeout(5000) });

async function waitForService(): Promise<void> {
  const path = reviewer ? "/ready" : "/health";
  let lastStatus = "no response";
  while (performance.now() < deadline) {
    try {
      const response = await request(path);
      lastStatus = String(response.status);
      if (response.ok) {
        const health = await response.json();
        assert.equal(health.service, `minsky-${service}`);
        if (health.status === "ok" && (reviewer || health.ready === true)) {
          await Bun.write(Bun.stdout, "ready\n");
          return;
        }
        lastStatus = "not ready";
      }
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ECONNREFUSED") {
        throw error;
      }
    }
    await Bun.sleep(25);
  }
  throw new Error(`${service} did not become ready (${lastStatus})`);
}

async function checkWebhook(): Promise<void> {
  const secret = process.env.MINSKY_REVIEWER_WEBHOOK_SECRET;
  assert(secret);
  const webhook = (event: string, body: string, valid = true) => {
    const digest = new Bun.CryptoHasher("sha256", secret).update(body).digest("hex");
    const signature = valid ? digest : "0".repeat(digest.length);
    return request("/webhook", {
      method: "POST",
      body,
      headers: { "x-github-event": event, "x-hub-signature-256": `sha256=${signature}` },
    });
  };
  assert.equal((await webhook("ping", "{}", false)).status, 401);
  assert.equal((await webhook("ping", "{}")).status, 200);
  console.log("Reviewer rejected an invalid signature and accepted the signed ping");

  // The harness checks both rows after shutdown, once the detached handler has drained.
  const closed = JSON.stringify({
    action: "closed",
    pull_request: {
      number: 1,
      merged: true,
      head: { ref: "task/mt-1" },
      merged_at: "2026-01-01T00:00:00Z",
      merge_commit_sha: "1".repeat(40),
    },
  });
  assert.equal((await webhook("pull_request", closed)).status, 200);
}

async function checkMcp(): Promise<void> {
  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  });
  const post = (method: string, params: object, id?: number) =>
    request("/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
  const rpc = async (id: number, method: string, params: object) => {
    const response = await post(method, params, id);
    assert.equal(response.status, 200, method);
    const sid = response.headers.get("mcp-session-id");
    if (sid) headers.set("mcp-session-id", sid);
    const body = await response.text();
    const data = body.split("\n").find((line) => line.startsWith("data:"));
    const message = JSON.parse(data ? data.slice(5) : body);
    assert.equal(message.id, id, method);
    assert(message.result && !message.error && !message.result.isError, method);
    return message.result;
  };
  const init = {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "image-smoke", version: "1" },
  };
  assert.equal((await post("initialize", init, 1)).status, 401);
  const token = process.env.MINSKY_MCP_AUTH_TOKEN;
  assert(token);
  headers.set("Authorization", `Bearer ${token}`);
  const server = await rpc(1, "initialize", init);
  assert(server.serverInfo);
  assert((await post("notifications/initialized", {})).ok);
  const { tools } = await rpc(2, "tools/list", {});
  const tool = tools.find(({ name }: { name: string }) => /^tasks[._]list$/.test(name));
  assert(tool, "Missing tasks.list");
  const result = await rpc(3, "tools/call", {
    name: tool.name,
    arguments: { backend: "minsky", allProjects: true, limit: 1 },
  });
  assert(result.content?.length > 0, "Empty tool response");
  console.log(`MCP denied anonymous initialize, listed ${tools.length} tools and ran ${tool.name}`);
}

await waitForService();
if (reviewer) await checkWebhook();
else await checkMcp();
