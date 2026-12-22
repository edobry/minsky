import { describe, expect, test } from "bun:test";
import { startCiNativePostgres } from "./ci-native-postgres";

describe("startCiNativePostgres", () => {
  test.each(["darwin", "win32"])("refuses to start a server on %s", (platform) => {
    expect(() => startCiNativePostgres("/nonexistent", {}, platform)).toThrow("Linux CI only");
  });
});
