/**
 * useStartDrivenSession — launch a driven session and land in its live view
 * (mt#2752, Rung 2C).
 *
 * Wraps `POST /api/driven-session` (routes/driven-sessions.ts) in a TanStack
 * mutation. Two launch shapes:
 *   - `{ taskId }` — task-bound: the daemon binds-or-creates the task's
 *     workspace and spawns against it.
 *   - `{}` — untasked scratch session (daemon-cwd default).
 *
 * On success the operator is navigated straight to `/driven/:id` (spec SC1:
 * "one action … lands the operator in the live view"), and the agents query
 * is invalidated so the new session appears in the unified run list without
 * waiting for the next poll.
 *
 * Auth: same-origin `fetch` carries the `minsky_cockpit` cookie
 * (../../auth.ts cookie bootstrap), exactly like every other mutation the
 * SPA makes (e.g. widgets/Credentials.tsx).
 */
import { createContext, useContext } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";

export interface StartDrivenSessionInput {
  /** Omitted fields retain the daemon's Claude Code subscription default. */
  harnessKind?: "claude-code" | "codex" | "claude-code-acp";
  transportId?: "claude-stream-json" | "acp";
  authMode?: "subscription" | "api-key";
  /** Task-bound launch — mutually exclusive with cwd (server-enforced). */
  taskId?: string;
  /** Explicit-directory launch. Omit BOTH fields for a scratch session. */
  cwd?: string;
  /**
   * Principal-selected dispatch model id (mt#3040), e.g. "fable". Sent to the
   * server, which validates it against the dispatch-model registry and threads
   * the resolved `--model` alias into the spawned claude binary. Omitted → the
   * CLI's default model resolution. Unlike `composePrefill` (client-only), this
   * IS sent to the server (it survives the `composePrefill`-stripping spread in
   * `postDrivenSession`).
   */
  model?: string;
  /**
   * Client-side only (mt#2986): pre-fill the driven-session composer with this
   * text after landing on /driven/:id (e.g. "/plan-task mt#X" for the plan
   * action). Never sent to the server; never auto-submitted — the operator
   * reviews and sends it themselves.
   */
  composePrefill?: string;
}

export interface StartDrivenSessionResponse {
  sessionId: string;
  harnessSessionId: string | null;
  cwd: string;
  taskId: string | null;
  minskySessionId: string | null;
  permissionMode: string;
  status: string;
}

function isStartDrivenSessionResponse(
  v: Record<string, unknown>
): v is Record<string, unknown> & StartDrivenSessionResponse {
  return typeof v["sessionId"] === "string" && typeof v["cwd"] === "string";
}

type DriveRequest = (url: string, init: RequestInit) => Promise<Response>;
export const DriveRequestContext = createContext<DriveRequest>((url, init) => fetch(url, init));

async function postDrivenSession(
  input: StartDrivenSessionInput,
  request: DriveRequest
): Promise<StartDrivenSessionResponse> {
  const { composePrefill: _composePrefill, ...requestBody } = input;
  const res = await request("/api/driven-session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(requestBody),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const message = typeof body["error"] === "string" ? body["error"] : `HTTP ${res.status}`;
    throw new Error(message);
  }
  if (!isStartDrivenSessionResponse(body)) {
    throw new Error("Unexpected response shape from /api/driven-session");
  }
  return body;
}

export function useStartDrivenSession() {
  const request = useContext(DriveRequestContext);
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  return useMutation<StartDrivenSessionResponse, Error, StartDrivenSessionInput>({
    mutationFn: (input) => postDrivenSession(input, request),
    onSuccess: (session, input) => {
      void queryClient.invalidateQueries({ queryKey: ["agents"] });
      const composeQuery = input.composePrefill
        ? `?compose=${encodeURIComponent(input.composePrefill)}`
        : "";
      navigate(`/driven/${encodeURIComponent(session.sessionId)}${composeQuery}`);
    },
  });
}
