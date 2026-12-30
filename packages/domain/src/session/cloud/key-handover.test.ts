import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import {
  createExchangeId,
  createHandoverKeyPair,
  createOneTimeCode,
  deviceSuffix,
  enrollBranch,
  fingerprint,
  groupHex,
  type HandoverRefusal,
  HandoverRefusedError,
  type HandoverResult,
  MAX_SECRET_BYTES,
  openSecret,
  parseEnrollBranch,
  readEnrollAnswer,
  readEnrollRequest,
  readRequest,
  readResult,
  sealSecret,
  writeEnrollAnswer,
  writeEnrollRequest,
  writeRequest,
  writeResult,
} from "./key-handover";

const SECRET = "tskey-auth-kMadeUpCNTRL-InventedForThisTestOnly0000000000000";

// Making an RSA key is slow, so the tests share two. None of them changes a pair.
const pair = createHandoverKeyPair();
const otherPair = createHandoverKeyPair();
const exchange = { exchangeId: createExchangeId(), code: createOneTimeCode() };
const otherExchange = { exchangeId: createExchangeId(), code: createOneTimeCode() };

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

function withField(message: string, field: string, change: (value: string) => unknown): string {
  const fields = JSON.parse(message) as Record<string, string>;
  return JSON.stringify({ ...fields, [field]: change(String(fields[field])) });
}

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

describe("request", () => {
  const request = writeRequest(exchange, pair.publicKey);

  test("gives the public key back, also with a line break at the end as Git adds it", () => {
    expect(readRequest(`${request}\n`, exchange)).toBe(pair.publicKey);
  });

  test("holds neither the one-time code nor the private key", () => {
    expect(request).not.toContain(exchange.code);
    expect(request).not.toContain("PRIVATE");
  });

  test("a wrong fingerprint is refused", () => {
    expect(refusal(() => readRequest(withField(request, "sha256", changed), exchange))).toBe(
      "fingerprint"
    );
  });

  test("a wrong authentication code is refused", () => {
    expect(refusal(() => readRequest(withField(request, "hmac", changed), exchange))).toBe(
      "authentication"
    );
  });

  test("a key offered by someone without the one-time code is refused", () => {
    const forged = writeRequest({ ...exchange, code: otherExchange.code }, otherPair.publicKey);

    expect(refusal(() => readRequest(forged, exchange))).toBe("authentication");
  });

  test("a request for another exchange is refused, also when it names this one", () => {
    const stale = writeRequest({ ...otherExchange, code: exchange.code }, pair.publicKey);
    const renamed = withField(stale, "exchangeId", () => exchange.exchangeId);

    expect(refusal(() => readRequest(stale, exchange))).toBe("exchange");
    expect(refusal(() => readRequest(renamed, exchange))).toBe("authentication");
  });

  test.each([
    ["no JSON", "hello"],
    ["another version", withField(request, "version", () => 2)],
    ["an extra field", withField(request, "extra", () => "x")],
    ["a public key that is no hex", withField(request, "publicKey", () => "zz")],
  ])("%s is refused", (_name, text) => {
    expect(refusal(() => readRequest(text, exchange))).toBe("format");
  });
});

describe("result", () => {
  const failed: HandoverResult = {
    status: "failed",
    steps: ["key", "daemon"],
    failedStep: "join",
    message: "Tailscale refused the key",
  };

  test("comes back as it was written, with and without a failed step", () => {
    const ready: HandoverResult = { status: "ready", steps: ["join"], message: "Joined" };

    expect(readResult(writeResult(exchange, failed), exchange)).toEqual(failed);
    expect(readResult(writeResult(exchange, ready), exchange)).toEqual(ready);
  });

  test("a changed field, another exchange and a request in its place are refused", () => {
    const text = writeResult(exchange, failed);
    const edited = withField(text, "failedStep", () => "minsky");

    expect(refusal(() => readResult(edited, exchange))).toBe("authentication");
    expect(refusal(() => readResult(text, otherExchange))).toBe("exchange");
    expect(refusal(() => readResult(writeRequest(exchange, pair.publicKey), exchange))).toBe(
      "format"
    );
  });
});

/** One case per way a message can be wrong: the text and the reason it is refused. */
const reasonOf = (read: (text: string) => unknown, text: string) => refusal(() => read(text));

describe("enrolment request", () => {
  const fields = {
    exchangeId: exchange.exchangeId,
    suffix: "ab12cd34",
    sessionId: "session_01Hh2QNWtH5ZwwrBhULbpGxW",
    publicKey: pair.publicKey,
    createdAt: "2026-12-30T04:00:00.000Z",
  };
  const message = writeEnrollRequest(fields);
  const read = (text: string) => readEnrollRequest(text, exchange.exchangeId);

  test("is one line, and the reader gives the fields back, with and without a session id", () => {
    expect(message).not.toContain("\n");
    expect(read(`${message}\n`)).toEqual(fields);
    const { sessionId: _sessionId, ...without } = fields;
    const text = writeEnrollRequest(without);
    expect(text).not.toContain("sessionId");
    expect(read(text)).toEqual(without);
  });

  test.each([
    ["no JSON", "hello", "format"],
    ["one more field", withField(message, "extra", () => "x"), "format"],
    ["another kind", withField(message, "kind", () => "enroll-answer"), "format"],
    ["another version", withField(message, "version", () => 2), "format"],
    ["a short exchange id", withField(message, "exchangeId", (id) => id.slice(1)), "format"],
    ["a long suffix", withField(message, "suffix", (suffix) => `${suffix}0`), "format"],
    ["a short public key", withField(message, "publicKey", () => "abcd"), "format"],
    ["a short fingerprint", withField(message, "sha256", (hash) => hash.slice(2)), "format"],
    ["a time that is none", withField(message, "createdAt", () => "yesterday"), "format"],
    ["a fingerprint of another key", withField(message, "sha256", changed), "fingerprint"],
    ["a changed public key", withField(message, "publicKey", changed), "fingerprint"],
  ] as const)("with %s is refused", (_name, text, reason) => {
    expect(reasonOf(read, text)).toBe(reason);
  });

  test("for another exchange than the expected one is refused", () => {
    expect(refusal(() => readEnrollRequest(message, otherExchange.exchangeId))).toBe("exchange");
  });

  test("an answer in its place is refused", () => {
    const answer = writeEnrollAnswer({
      exchangeId: exchange.exchangeId,
      ...sealSecret(SECRET, pair.publicKey, exchange.exchangeId),
      createdAt: fields.createdAt,
    });
    expect(reasonOf(read, answer)).toBe("format");
  });
});

describe("enrolment answer", () => {
  const fields = {
    exchangeId: exchange.exchangeId,
    ...sealSecret(SECRET, pair.publicKey, exchange.exchangeId),
    createdAt: "2026-12-30T04:00:05.000Z",
  };
  const message = writeEnrollAnswer(fields);
  const read = (text: string) => readEnrollAnswer(text, exchange.exchangeId);

  test("is one line, holds no secret, and gives the fields back", () => {
    expect(message).not.toContain("\n");
    expect(message).not.toContain(SECRET);
    expect(read(`${message}\n`)).toEqual(fields);
    expect(openSecret(read(message), pair.privateKey, exchange.exchangeId)).toBe(SECRET);
  });

  test.each([
    ["one more field", withField(message, "extra", () => "x"), "format"],
    ["another kind", withField(message, "kind", () => "enroll-request"), "format"],
    ["another version", withField(message, "version", () => 2), "format"],
    ["a short block", withField(message, "block", (block) => block.slice(2)), "format"],
    ["a short SHA-256", withField(message, "sha256", (hash) => hash.slice(2)), "format"],
    ["a wrong SHA-256", withField(message, "sha256", changed), "checksum"],
    ["a changed block", withField(message, "block", changed), "checksum"],
  ] as const)("with %s is refused", (_name, text, reason) => {
    expect(reasonOf(read, text)).toBe(reason);
  });

  test("for another exchange than the expected one is refused", () => {
    expect(refusal(() => readEnrollAnswer(message, otherExchange.exchangeId))).toBe("exchange");
  });
});

describe("enrolment branch names", () => {
  const exchangeId = exchange.exchangeId;

  test("are built and parsed by one pair, outside the handover's prefix", () => {
    for (const kind of ["request", "answer"] as const) {
      const name = enrollBranch({ suffix: "ab12cd34", exchangeId, kind });
      expect(name).toBe(`claude/enroll-ab12cd34-${exchangeId}-${kind}`);
      expect(name).not.toStartWith("claude/tailnet-");
      expect(parseEnrollBranch(name)).toEqual({ suffix: "ab12cd34", exchangeId, kind });
    }
  });

  test.each([
    "claude/tailnet-ab12cd34-request-0",
    `claude/enroll-ab12cd34-${"0".repeat(31)}-request`,
    `claude/enroll-ab12cd3-${"0".repeat(32)}-request`,
    `claude/enroll-ab12cd34-${"0".repeat(32)}-result`,
    `claude/enroll-ab12cd34-${"0".repeat(32)}-answer/x`,
  ])("%s is no enrolment branch", (name) => {
    expect(parseEnrollBranch(name)).toBeNull();
  });
});

test("the device suffix is the start of the session id's SHA-256", () => {
  expect(deviceSuffix("session_01Hh2QNWtH5ZwwrBhULbpGxW")).toMatch(/^[0-9a-f]{8}$/);
  expect(deviceSuffix("abc")).toBe("ba7816bf");
});
