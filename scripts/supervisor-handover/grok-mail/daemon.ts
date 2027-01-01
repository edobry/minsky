import http2 from "node:http2";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

import { GROK_SCRIPT_MESSAGE_MODEL_ID } from "./types";

export type DaemonCall = (path: string, body: unknown) => Promise<{ status: number; data: string }>;

export type DaemonClient = {
  hasSession(sessionId: string): Promise<boolean>;
  sendMessage(
    sessionId: string,
    text: string
  ): Promise<{ ok: boolean; status: number; parsed: SendMessageBody }>;
};

export type SendMessageBody = {
  turnId?: string;
  deliveredAs?: string;
};

function defaultCall(socketPath: string): DaemonCall {
  return (path, body) =>
    new Promise((resolve, reject) => {
      const client = http2.connect("http://localhost", {
        createConnection: () => net.connect(socketPath),
      });
      client.on("error", reject);
      const req = client.request({
        ":method": "POST",
        ":path": path,
        "content-type": "application/json",
        "connect-protocol-version": "1",
      });
      let data = "";
      let status = 0;
      req.setEncoding("utf8");
      req.on("response", (headers) => {
        status = Number(headers[":status"] ?? 0);
      });
      req.on("data", (chunk) => {
        data += chunk;
      });
      req.on("end", () => {
        client.close();
        resolve({ status, data });
      });
      req.on("error", (error) => {
        client.close();
        reject(error);
      });
      req.end(JSON.stringify(body));
    });
}

export function createDaemonClient(deps?: {
  socketPath?: string;
  call?: DaemonCall;
}): DaemonClient {
  const socketPath =
    deps?.socketPath ?? join(homedir(), ".grok", "agent-host-daemon", "daemon.sock");
  const call = deps?.call ?? defaultCall(socketPath);

  return {
    async hasSession(sessionId) {
      const result = await call("/agent.v1.AgentHostService/HasSession", { sessionId });
      return result.status === 200 && result.data.includes('"exists":true');
    },
    async sendMessage(sessionId, text) {
      const result = await call("/agent.v1.AgentHostService/SendMessage", {
        sessionId,
        text,
        modelId: GROK_SCRIPT_MESSAGE_MODEL_ID,
      });
      let parsed: SendMessageBody = {};
      try {
        parsed = JSON.parse(result.data) as SendMessageBody;
      } catch {
        // intentional-swallow: non-JSON leaves parsed empty; caller treats as uncertain
      }
      return { ok: result.status === 200, status: result.status, parsed };
    },
  };
}
