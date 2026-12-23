import { describe, test, expect } from "bun:test";
import { arrayBufferToBase64Url } from "./base64url";

describe("arrayBufferToBase64Url", () => {
  test("encodes bytes whose base64 contains + and / using - and _", () => {
    // 0xfb 0xff 0xbf -> base64 "+/+/"
    const buf = new Uint8Array([0xfb, 0xff, 0xbf]).buffer;
    expect(arrayBufferToBase64Url(buf)).toBe("-_-_");
  });

  test("strips base64 padding", () => {
    expect(arrayBufferToBase64Url(new Uint8Array([0x66]).buffer)).toBe("Zg");
    expect(arrayBufferToBase64Url(new Uint8Array([0x66, 0x6f]).buffer)).toBe("Zm8");
    expect(arrayBufferToBase64Url(new Uint8Array([0x66, 0x6f, 0x6f]).buffer)).toBe("Zm9v");
  });

  test("encodes an empty buffer as an empty string", () => {
    expect(arrayBufferToBase64Url(new ArrayBuffer(0))).toBe("");
  });

  test("encodes a JWT header JSON to its known base64url form", () => {
    const header = new TextEncoder().encode('{"alg":"RS256","typ":"JWT"}');
    expect(arrayBufferToBase64Url(header.buffer as ArrayBuffer)).toBe(
      "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9"
    );
  });
});
