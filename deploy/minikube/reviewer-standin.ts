/**
 * Stand-in for the five services the Reviewer talks to: GitHub, ChatGPT and its sign-in,
 * Claude and Telegram. Runs in a container beside the test cluster (reviewer-rehearsal.ts).
 * It knows only made-up pull requests and tokens, and it approves everything.
 *
 * The rehearsal sets and reads its state on port 8080. The Claude token says how Claude
 * answers: one that contains "revoked" is refused.
 */
const OWNER = "edobry";
const REPO = "minsky";
const SUMMARY = "Rehearsal review.";
const TRAILER = {
  claude: "Co-Authored-By: Claude <noreply@anthropic.com>",
  chatgpt: "Co-Authored-By: Codex <noreply@openai.com>",
};

export interface State {
  /** The open pull requests, with who wrote them. */
  prs: Record<number, keyof typeof TRAILER>;
  chatgpt: "ok" | "used up";
  /** How long Claude takes, so that several reviews can overlap. */
  claudeMs: number;
  /** What was posted: the pull request and the first lines of the review. */
  reviews: { pr: number; head: string; commit: string; at: string }[];
  claude: { apiKey: boolean; signedIn: boolean; model: string }[];
}
const state: State = { prs: {}, chatgpt: "ok", claudeMs: 0, reviews: [], claude: [] };

const headOf = (pr: number) => pr.toString(16).padStart(4, "0").repeat(10);
const repository = { name: REPO, full_name: `${OWNER}/${REPO}`, owner: { login: OWNER } };
export const pull = (pr: number) => ({
  number: pr,
  title: `Rehearsal ${pr}`,
  body: "<!-- minsky:tier=2 -->",
  state: "open",
  draft: false,
  merged: false,
  changed_files: 1,
  user: { login: "rehearsal-author" },
  head: { sha: headOf(pr), ref: `branch-${pr}`, repo: repository },
  base: { sha: "b".repeat(40), ref: "main", repo: repository },
});
export const event = (pr: number) => ({
  action: "opened",
  number: pr,
  pull_request: pull(pr),
  repository,
});

const PATCH = "@@ -1 +1 @@\n-old\n+new";
const review = {
  findings: [],
  spec_verifications: [],
  documentation_impact: { kind: "no-update-needed", evidence: SUMMARY },
  conclude: { event: "APPROVE", summary: SUMMARY },
};

async function github(request: Request, path: string): Promise<Response> {
  const base = `/repos/${OWNER}/${REPO}`;
  const [, number, part] = path.match(new RegExp(`^${base}/pulls/(\\d+)(?:/(\\w+))?$`)) ?? [];
  const pr = Number(number);
  const get = request.method === "GET";
  if (path.endsWith("/access_tokens"))
    return Response.json(
      { token: "made-up", expires_at: new Date(Date.now() + 3_600_000).toISOString() },
      { status: 201 }
    );
  if (path === "/app") return Response.json({ slug: "rehearsal-reviewer" });
  if (path === `${base}/pulls`) return Response.json(Object.keys(state.prs).map(Number).map(pull));
  if (pr && !part)
    return request.headers.get("accept")?.includes("diff")
      ? new Response(`diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n${PATCH}\n`)
      : Response.json(pull(pr));
  if (part === "files")
    return Response.json([
      { filename: "a.ts", status: "modified", additions: 1, deletions: 1, patch: PATCH },
    ]);
  if (part === "commits")
    return Response.json([
      { sha: headOf(pr), commit: { message: `Change\n\n${TRAILER[state.prs[pr] ?? "claude"]}` } },
    ]);
  if (part === "reviews") {
    const answer = (r: State["reviews"][number], id: number) => ({
      id: id + 1,
      user: { login: "rehearsal-reviewer[bot]", type: "Bot" },
      state: "APPROVED",
      body: r.head,
      commit_id: r.commit,
      submitted_at: r.at,
      html_url: "https://github.com/",
    });
    if (get) return Response.json(state.reviews.filter((r) => r.pr === pr).map(answer));
    const sent = (await request.json()) as { body?: string; commit_id?: string };
    const head = (sent.body ?? "").split("\n").slice(0, 6).join("\n");
    const posted = { pr, head, commit: sent.commit_id ?? headOf(pr), at: new Date().toISOString() };
    state.reviews.push(posted);
    return Response.json(answer(posted, state.reviews.length));
  }
  if (path === "/graphql") {
    const reviewThreads = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
    return Response.json({ data: { repository: { pullRequest: { reviewThreads } } } });
  }
  if (path.endsWith("/check-runs") && get) return Response.json({ total_count: 0, check_runs: [] });
  return get
    ? Response.json([])
    : Response.json({ id: 1, html_url: "https://github.com/" }, { status: 201 });
}

const stream = (events: Record<string, unknown>[]) =>
  new Response(
    events.map((data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } }
  );

async function chatgpt(request: Request): Promise<Response> {
  if (state.chatgpt === "used up")
    return Response.json(
      { error: { code: "subscription_sharing_usage_limit_exceeded", message: "Used up" } },
      { status: 429 }
    );
  const body = (await request.json()) as { input?: { type?: string }[] };
  const called = body.input?.some((item) => item.type === "function_call_output");
  const call = (id: string, name: string, args: object) => ({
    type: "response.output_item.done",
    item: { type: "function_call", call_id: id, name, arguments: JSON.stringify(args) },
  });
  const text = { type: "output_text", text: SUMMARY };
  return stream([
    ...(called
      ? [{ type: "response.output_item.done", item: { type: "message", content: [text] } }]
      : [
          call("1", "submit_documentation_impact", review.documentation_impact),
          call("2", "conclude_review", review.conclude),
        ]),
    {
      type: "response.completed",
      response: { id: "r", usage: { input_tokens: 1, output_tokens: 1 } },
    },
  ]);
}

async function claude(request: Request, path: string): Promise<Response> {
  if (path !== "/v1/messages")
    return Response.json({ type: "error", error: { type: "not_found_error" } }, { status: 404 });
  const token = request.headers.get("authorization") ?? "";
  // The program compresses longer requests.
  const sent = new Uint8Array(await request.arrayBuffer());
  const zipped = request.headers.get("content-encoding") === "gzip";
  const text = new TextDecoder().decode(zipped ? Bun.gunzipSync(sent) : sent);
  const body = JSON.parse(text) as { model: string; messages: unknown };
  const apiKey = request.headers.has("x-api-key");
  state.claude.push({ apiKey, signedIn: token.startsWith("Bearer "), model: body.model });
  if (token.includes("revoked"))
    return Response.json(
      {
        type: "error",
        error: { type: "authentication_error", message: "OAuth token has been revoked." },
      },
      { status: 401 }
    );
  await Bun.sleep(state.claudeMs);
  const answered = JSON.stringify(body.messages).includes("tool_result");
  const [block, delta] = answered
    ? [
        { type: "text", text: "" },
        { type: "text_delta", text: SUMMARY },
      ]
    : [
        { type: "tool_use", id: "toolu_1", name: "StructuredOutput", input: {} },
        { type: "input_json_delta", partial_json: JSON.stringify(review) },
      ];
  const usage = { input_tokens: 1, output_tokens: 1 };
  const message = { id: "msg_1", type: "message", role: "assistant", model: body.model };
  return stream([
    {
      type: "message_start",
      message: { ...message, content: [], stop_reason: null, stop_sequence: null, usage },
    },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: answered ? "end_turn" : "tool_use", stop_sequence: null },
      usage,
    },
    { type: "message_stop" },
  ]);
}

if (import.meta.main) {
  Bun.serve({
    port: 443,
    idleTimeout: 0,
    tls: { cert: Bun.file("/pki/standin.crt"), key: Bun.file("/pki/standin.key") },
    async fetch(request) {
      const { hostname, pathname } = new URL(request.url);
      if (hostname === "api.github.com") return github(request, pathname);
      if (hostname === "api.openai.com") return chatgpt(request);
      if (hostname === "api.anthropic.com") return claude(request, pathname);
      if (hostname === "api.telegram.org")
        return Response.json({ ok: true, result: { message_id: 1 } });
      return new Response("Unexpected host", { status: 500 });
    },
  });
  Bun.serve({
    port: 8080,
    async fetch(request) {
      if (request.method === "POST") Object.assign(state, await request.json());
      return Response.json(state);
    },
  });
}
