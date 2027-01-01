import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import {
  createExchangeId,
  createHandoverKeyPair,
  deviceSuffix,
  fingerprint,
  groupHex,
  type HandoverRefusal,
  HandoverRefusedError,
  MAX_SECRET_BYTES,
  openSecret,
  sealSecret,
} from "./key-handover";

const SECRET = "tskey-auth-kMadeUpCNTRL-InventedForThisTestOnly0000000000000";

// Making an RSA key is slow, so the tests share two. None of them changes a pair.
const pair = createHandoverKeyPair();
const otherPair = createHandoverKeyPair();
const exchange = { exchangeId: createExchangeId() };
const otherExchange = { exchangeId: createExchangeId() };

/** The named reason of a refusal, after checking that nothing in the error holds the secret. */
function refusal(action: () => unknown): HandoverRefusal | "accepted" {
  try {
    action();
    return "accepted";
  } catch (error) {
    if (!(error instanceof HandoverRefusedError)) throw error;
    expect(`${error.message} ${error.stack} ${String(error.cause)}`).not.toContain(SECRET);
    return error.reason;
  }
}

/** The same hex with its last digit changed. */
const changed = (hex: string) => `${hex.slice(0, -1)}${hex.endsWith("0") ? "1" : "0"}`;

describe("seal and open", () => {
  test("the receiver gets the same text", () => {
    const sealed = sealSecret(SECRET, pair.publicKey, exchange.exchangeId);

    expect(JSON.stringify(sealed)).not.toContain(SECRET);
    expect(openSecret(sealed, pair.privateKey, exchange.exchangeId)).toBe(SECRET);
  });

  test("a block made by WebCrypto with the same label opens", async () => {
    const algorithm = { name: "RSA-OAEP", hash: "SHA-256" };
    const spki = Buffer.from(pair.publicKey, "hex");
    const key = await crypto.subtle.importKey("spki", spki, algorithm, false, ["encrypt"]);
    const label = new TextEncoder().encode(exchange.exchangeId);
    const bytes = await crypto.subtle.encrypt(
      { name: "RSA-OAEP", label },
      key,
      new TextEncoder().encode(SECRET)
    );
    const block = groupHex(Buffer.from(bytes).toString("hex"));

    expect(openSecret({ block }, pair.privateKey, exchange.exchangeId)).toBe(SECRET);
  });

  test("a changed block is refused, with its old SHA-256 and with a new one", () => {
    const sealed = sealSecret(SECRET, pair.publicKey, exchange.exchangeId);
    const block = changed(sealed.block);
    const open = (sha256: string) => () =>
      openSecret({ block, sha256 }, pair.privateKey, exchange.exchangeId);

    expect(refusal(open(sealed.sha256))).toBe("checksum");
    expect(refusal(open(fingerprint(block)))).toBe("block");
  });

  test("a block for another exchange or another key is refused", () => {
    const sealed = sealSecret(SECRET, pair.publicKey, exchange.exchangeId);

    expect(refusal(() => openSecret(sealed, pair.privateKey, otherExchange.exchangeId))).toBe(
      "block"
    );
    expect(refusal(() => openSecret(sealed, otherPair.privateKey, exchange.exchangeId))).toBe(
      "block"
    );
  });

  test("a text that is no block is refused without being quoted", () => {
    expect(refusal(() => openSecret({ block: SECRET }, pair.privateKey, "label"))).toBe("format");
    expect(refusal(() => openSecret({ block: "" }, pair.privateKey, "label"))).toBe("format");
  });

  test("the longest secret passes; an empty or longer one is refused", () => {
    const longest = "x".repeat(MAX_SECRET_BYTES);
    const seal = (secret: string) => sealSecret(secret, pair.publicKey, exchange.exchangeId);

    expect(openSecret(seal(longest), pair.privateKey, exchange.exchangeId)).toBe(longest);
    expect(refusal(() => seal(`${longest}x`))).toBe("secret-size");
    expect(refusal(() => seal(""))).toBe("secret-size");
  });

  test("only a 3072 bit RSA key is accepted for sealing", () => {
    const short = generateKeyPairSync("rsa", {
      modulusLength: 1024,
      publicKeyEncoding: { type: "spki", format: "der" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    }).publicKey.toString("hex");

    expect(refusal(() => sealSecret(SECRET, short, exchange.exchangeId))).toBe("format");
    expect(refusal(() => sealSecret(SECRET, "abcd", exchange.exchangeId))).toBe("format");
  });
});

test("the device suffix is the start of the session id's SHA-256", () => {
  expect(deviceSuffix("session_01Hh2QNWtH5ZwwrBhULbpGxW")).toMatch(/^[0-9a-f]{8}$/);
  expect(deviceSuffix("abc")).toBe("ba7816bf");
});
