import { describe, expect, test } from "bun:test";
import { isLoopbackUrl } from "./loopback";

describe("isLoopbackUrl (mt#5336)", () => {
  test("the MCP daemon's health URL is loopback-only", () => {
    expect(isLoopbackUrl("http://127.0.0.1:48765/health")).toBe(true);
    expect(isLoopbackUrl("http://localhost:3000/health")).toBe(true);
    expect(isLoopbackUrl("http://[::1]:48765/health")).toBe(true);
  });

  test("a tunnelled or hosted URL is reachable from elsewhere", () => {
    expect(isLoopbackUrl("https://linkslate.tail34407.ts.net/health")).toBe(false);
    expect(isLoopbackUrl("https://minsky-mcp-production.up.railway.app/health")).toBe(false);
    expect(isLoopbackUrl("http://192.168.1.20:3000/health")).toBe(false);
  });

  test("an unparseable URL is not treated as loopback", () => {
    expect(isLoopbackUrl("not a url")).toBe(false);
  });
});
