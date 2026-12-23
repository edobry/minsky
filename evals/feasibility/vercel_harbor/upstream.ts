/**
 * The probe's only network peer (copied from ../vercel/upstream.ts, mt#5486, so this study has no runtime dependency on another; mt#5496 reaches it through the in-container relay): a loopback HTTP server that stands in for three things.
 *
 * 1. The sandbox provider's egress proxy. It applies the request transformations the adapters
 *    registered on the sandbox (placeholder header -> credential), exactly as their match rules
 *    say, and records what arrived before and after. A SIMULATION of the provider side.
 * 2. The model API (Anthropic Messages, OpenAI Responses), answered by a SCRIPTED model: no
 *    inference happens anywhere. The native CLI and its tools are real; the model is not.
 * 3. An egress recorder. The sandbox points HTTP(S)_PROXY here, so a CONNECT to any outside host
 *    is logged and refused with 403. Raw sockets that ignore the proxy are denied by sandbox-exec.
 */
import type { HarnessV2RequestTransformation } from "@ai-sdk/harness";

export type ToolCall = { name: string; input: Record<string, unknown> };
/** One scripted model step: call tools, or finish with text. */
export type Step = { tools: ToolCall[] } | { text: string };
/** Picks the step for a request. `turn` counts the assistant messages already in the request. */
export type Script = (o: { turn: number; provider: "anthropic" | "openai"; body: any; lastToolOutput?: string }) => Step;

export type Seen = {
  at: number;
  method: string;
  path: string;
  host: string;
  /** Header values as they arrived from the sandbox (credential headers only). */
  before: Record<string, string>;
  /** The same headers after the transformations (what a real upstream would receive). */
  after: Record<string, string>;
  transformed: boolean;
  kind: string;
};

const CRED_HEADERS = ["authorization", "x-api-key", "chatgpt-account-id"];

export class Upstream {
  readonly server: ReturnType<typeof Bun.serve>;
  readonly seen: Seen[] = [];
  readonly connects: string[] = [];
  readonly toolOutputs: string[] = [];
  getTransformations: () => HarnessV2RequestTransformation[] = () => [];
  script: Script = () => ({ text: "ok" });

  constructor() {
    this.server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 120, fetch: (req, srv) => this.handle(req, srv) });
  }

  get port(): number {
    return this.server.port!;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  stop(): void {
    this.server.stop(true);
  }

  /** Public for the offline rule replay in auth-case.ts (mt#5496). */
  apply(req: Request, url: URL): { before: Record<string, string>; after: Record<string, string>; transformed: boolean } {
    const before: Record<string, string> = {};
    for (const h of CRED_HEADERS) {
      const v = req.headers.get(h);
      if (v != null) before[h] = v;
    }
    const after = { ...before };
    let transformed = false;
    for (const t of this.getTransformations()) {
      const m = t.match;
      if (m.host !== url.hostname) continue;
      if (m.method && !m.method.includes(req.method)) continue;
      if (m.path) {
        const p = m.path as { exact?: string; startsWith?: string; regex?: string };
        if (p.exact != null && url.pathname !== p.exact) continue;
        if (p.startsWith != null && !url.pathname.startsWith(p.startsWith)) continue;
        if (p.regex != null && !new RegExp(p.regex).test(url.pathname)) continue;
      }
      const headerOk = (m.headers ?? []).every((hm) => {
        const key = (hm.key as { exact?: string })?.exact?.toLowerCase();
        const want = (hm.value as { exact?: string })?.exact;
        return key != null && req.headers.get(key) === want;
      });
      if (!headerOk) continue;
      for (const [k, v] of Object.entries(t.transform.headers)) after[k.toLowerCase()] = v;
      transformed = true;
    }
    return { before, after, transformed };
  }

  private handle(req: Request, _srv: unknown): Response | Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "CONNECT" || /^https?:\/\//.test(req.url) && url.host !== `127.0.0.1:${this.port}`) {
      this.connects.push(req.method === "CONNECT" ? url.host || req.url : url.host);
      return new Response("egress denied by mt#5496 probe", { status: 403 });
    }
    return this.model(req, url);
  }

  private async model(req: Request, url: URL): Promise<Response> {
    const { before, after, transformed } = this.apply(req, url);
    const record = (kind: string) =>
      this.seen.push({ at: Date.now(), method: req.method, path: url.pathname, host: url.hostname, before, after, transformed, kind });
    const authorized = transformed;
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    if (url.pathname.endsWith("/v1/messages/count_tokens")) {
      record("anthropic-count");
      return Response.json({ input_tokens: 1 });
    }
    if (url.pathname.endsWith("/v1/messages")) {
      record("anthropic-messages");
      if (!authorized) return Response.json({ type: "error", error: { type: "authentication_error", message: "placeholder not swapped" } }, { status: 401 });
      return this.anthropic(body);
    }
    if (url.pathname.endsWith("/responses")) {
      record("openai-responses");
      if (!authorized) return Response.json({ error: { message: "placeholder not swapped", type: "invalid_request_error" } }, { status: 401 });
      return this.openai(body);
    }
    if (url.pathname.endsWith("/models")) {
      record("models");
      return Response.json({ data: [], object: "list" });
    }
    record("other");
    return Response.json({}, { status: 404 });
  }

  // ---- Anthropic Messages (scripted) ----
  private anthropic(body: any): Response {
    const messages: any[] = body.messages ?? [];
    const hasTools = Array.isArray(body.tools) && body.tools.some((t: any) => t?.name === "Bash");
    const turn = messages.filter((m) => m.role === "assistant").length;
    const last = messages.at(-1);
    let lastToolOutput: string | undefined;
    if (Array.isArray(last?.content)) {
      const tr = last.content.filter((c: any) => c.type === "tool_result");
      if (tr.length) {
        const output: string = tr.map((c: any) => (typeof c.content === "string" ? c.content : JSON.stringify(c.content))).join("\n");
        lastToolOutput = output;
        this.toolOutputs.push(output);
      }
    }
    const step: Step = hasTools ? this.script({ turn, provider: "anthropic", body, lastToolOutput }) : { text: "Probe session" };
    const events: [string, unknown][] = [];
    const id = `msg_probe_${turn}_${Date.now()}`;
    events.push(["message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model: body.model ?? "probe", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }]);
    if ("text" in step) {
      events.push(["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }]);
      events.push(["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: step.text } }]);
      events.push(["content_block_stop", { type: "content_block_stop", index: 0 }]);
    } else {
      step.tools.forEach((t, i) => {
        events.push(["content_block_start", { type: "content_block_start", index: i, content_block: { type: "tool_use", id: `toolu_probe_${turn}_${i}`, name: t.name, input: {} } }]);
        events.push(["content_block_delta", { type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(t.input) } }]);
        events.push(["content_block_stop", { type: "content_block_stop", index: i }]);
      });
    }
    events.push(["message_delta", { type: "message_delta", delta: { stop_reason: "text" in step ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } }]);
    events.push(["message_stop", { type: "message_stop" }]);
    if (body.stream === false) {
      const content = "text" in step ? [{ type: "text", text: step.text }] : step.tools.map((t, i) => ({ type: "tool_use", id: `toolu_probe_${turn}_${i}`, name: t.name, input: t.input }));
      return Response.json({ id, type: "message", role: "assistant", model: body.model, content, stop_reason: "text" in step ? "end_turn" : "tool_use", usage: { input_tokens: 1, output_tokens: 1 } });
    }
    const sse = events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("");
    return new Response(sse, { headers: { "content-type": "text/event-stream" } });
  }

  // ---- OpenAI Responses (scripted) ----
  private openai(body: any): Response {
    const input: any[] = Array.isArray(body.input) ? body.input : [];
    const calls = input.filter((i) => i.type === "function_call" || i.type === "custom_tool_call" || i.type === "local_shell_call");
    const outputs = input.filter((i) => i.type === "function_call_output" || i.type === "custom_tool_call_output" || i.type === "local_shell_call_output");
    const turn = new Set(calls.map((c) => c.call_id?.split("_").slice(0, -1).join("_"))).size;
    let lastToolOutput: string | undefined;
    if (outputs.length && input.at(-1) && outputs.includes(input.at(-1))) {
      lastToolOutput = outputs.slice(-1).map((o) => (typeof o.output === "string" ? o.output : JSON.stringify(o.output))).join("\n");
      this.toolOutputs.push(lastToolOutput);
    }
    const step = this.script({ turn, provider: "openai", body, lastToolOutput });
    const rid = `resp_probe_${turn}_${Date.now()}`;
    const items: any[] =
      "text" in step
        ? [{ type: "message", id: `msg_${rid}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: step.text, annotations: [] }] }]
        : step.tools.map((t, i) =>
            t.name === "apply_patch"
              ? { type: "custom_tool_call", id: `ctc_${rid}_${i}`, call_id: `call_t${turn}_${i}`, name: "apply_patch", input: String(t.input.patch), status: "completed" }
              : { type: "function_call", id: `fc_${rid}_${i}`, call_id: `call_t${turn}_${i}`, name: t.name, arguments: JSON.stringify(t.input), status: "completed" }
          );
    const usage = { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 };
    const ev: unknown[] = [{ type: "response.created", response: { id: rid, object: "response", status: "in_progress", output: [] } }];
    items.forEach((item, i) => {
      ev.push({ type: "response.output_item.added", output_index: i, item: { ...item, status: "in_progress" } });
      ev.push({ type: "response.output_item.done", output_index: i, item });
    });
    ev.push({ type: "response.completed", response: { id: rid, object: "response", status: "completed", output: items, usage } });
    const sse = ev.map((d: any) => `event: ${d.type}\ndata: ${JSON.stringify(d)}\n\n`).join("");
    return new Response(sse, { headers: { "content-type": "text/event-stream" } });
  }
}
