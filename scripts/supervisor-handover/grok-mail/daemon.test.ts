import { describe, expect, test } from "bun:test";

import { createDaemonClient } from "./daemon";
import { GROK_SCRIPT_MESSAGE_MODEL_ID } from "./types";

const SESSION = "570f6edf-0b62-43b3-8dc6-c2023fac4ddb";

describe("grok daemon client", () => {
  test("SendMessage includes modelId grok-4.7", async () => {
    let sendBody: unknown;
    const client = createDaemonClient({
      call: async (path, body) => {
        if (path === "/agent.v1.AgentHostService/SendMessage") sendBody = body;
        return {
          status: 200,
          data: JSON.stringify({
            turnId: "turn-test",
            deliveredAs: "AGENT_HOST_SEND_DELIVERY_QUEUE",
          }),
        };
      },
    });
    const result = await client.sendMessage(SESSION, "hello");
    expect(result.ok).toBe(true);
    expect(sendBody).toEqual({
      sessionId: SESSION,
      text: "hello",
      modelId: GROK_SCRIPT_MESSAGE_MODEL_ID,
    });
    expect(GROK_SCRIPT_MESSAGE_MODEL_ID).toBe("grok-4.7");
  });
});
