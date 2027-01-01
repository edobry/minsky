import { expect, test } from "bun:test";
import { grokInvocation } from "./grok-usage";

test("uses the installed Grok 2.x command outside the project with no metered keys", () => {
  const env = {
    HOME: "/Users/test",
    PATH: "./bin:/repo/node_modules/.bin:/usr/bin",
    XAI_API_KEY: "private-marker",
    CURSOR_API_KEY: "private-marker",
    GROK_MODELS_BASE_URL: "private-marker",
  };
  const call = grokInvocation(env, (path) => {
    expect(path).toBe("/Users/test/.bun/bin:/Users/test/.local/bin:/usr/bin");
    return "/Users/test/.local/bin/grok";
  });
  expect(call?.argv).toEqual(["/Users/test/.local/bin/grok", "usage", "--json"]);
  expect(call?.env.GROK_DISABLE_AUTOUPDATER).toBe("1");
  expect(JSON.stringify(call)).not.toContain("private-marker");
  expect(grokInvocation(env, () => null)).toBeNull();
  expect(grokInvocation(env, () => "/repo/node_modules/.bin/grok")).toBeNull();
});
