import { describe, expect, test } from "bun:test";
import { defaultApkUrl } from "./make-update-manifest";

describe("defaultApkUrl", () => {
  test("keeps an ordinary APK name as-is", () => {
    expect(defaultApkUrl("/out/minsky-cockpit-0.2.0.apk")).toBe("minsky-cockpit-0.2.0.apk");
  });

  test("encodes spaces and reserved characters as one path segment", () => {
    const url = defaultApkUrl("/out/Cockpit release #3?x%.apk");
    expect(url).toBe("Cockpit%20release%20%233%3Fx%25.apk");
    const resolved = new URL(url, "https://node.example.ts.net:8443/update.json");
    expect(resolved.pathname).toBe("/Cockpit%20release%20%233%3Fx%25.apk");
    expect(resolved.hash).toBe("");
    expect(resolved.search).toBe("");
  });

  test("a slash in the name cannot add a path segment", () => {
    expect(defaultApkUrl("a/b.apk")).toBe("b.apk");
  });
});
