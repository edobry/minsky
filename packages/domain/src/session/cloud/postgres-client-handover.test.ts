import {
  BasicConstraintsExtension,
  PemConverter,
  SubjectAlternativeNameExtension,
  X509CertificateGenerator,
} from "@peculiar/x509";
import { beforeAll, describe, expect, test } from "bun:test";

import { LOCAL_CLI_ROLE } from "../../configuration/local-cli-selection";
import {
  createExchangeId,
  createHandoverKeyPair,
  fingerprint,
  HandoverRefusedError,
  MAX_SECRET_BYTES,
  openSecret,
  readEnrollAnswer,
  readEnrollRequest,
  sealSecret,
  writeEnrollAnswer,
  writeEnrollRequest,
} from "./key-handover";
import {
  CLOUD_PROVIDERS,
  describePostgresClientPackage,
  openPostgresClientPackage,
  parsePostgresClientPackage,
  POSTGRES_CLIENT_HANDOVER_KIND,
  POSTGRES_CLIENT_HANDOVER_VERSION,
  type PostgresClientBinding,
  type PostgresClientPayload,
  type PostgresHandoverRefusal,
  PostgresHandoverRefusedError,
  sealPostgresClientPackage,
  serializePostgresClientPackage,
} from "./postgres-client-handover";

const INVENTED_PASSWORD_MARKER = "InventedPgCliPasswordMarker987654321";
const INVENTED_TAILNET_KEY = "tskey-auth-kMadeUpCNTRL-InventedTailnetKeyOnly00000000";
const FIXED_NOW_MS = Date.parse("2026-12-30T12:00:00.000Z");
const FIXED_CREATED_AT = new Date(FIXED_NOW_MS).toISOString();

const EC_ALGO = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" } as const;
const VALIDITY = {
  notBefore: new Date("2026-01-01T00:00:00Z"),
  notAfter: new Date("2028-01-01T00:00:00Z"),
};

interface SyntheticPki {
  caCert: string;
  caKey: string;
  otherCaCert: string;
  cliCert: string;
  cliKey: string;
  migrateCert: string;
  migrateKey: string;
  serverCert: string;
  serverKey: string;
}

async function generateCa(cn: string) {
  const keys = await crypto.subtle.generateKey(EC_ALGO, true, ["sign", "verify"]);
  const name = `CN=${cn}`;
  const cert = await X509CertificateGenerator.createSelfSigned({
    keys,
    name,
    ...VALIDITY,
    signingAlgorithm: EC_ALGO,
    extensions: [new BasicConstraintsExtension(true, undefined, true)],
  });
  const keyPem = PemConverter.encode(
    await crypto.subtle.exportKey("pkcs8", keys.privateKey),
    "PRIVATE KEY"
  );
  return {
    name,
    signingKey: keys.privateKey,
    certPem: `${cert.toString("pem")}\n`,
    keyPem: `${keyPem}\n`,
  };
}

async function generateLeaf(
  ca: Awaited<ReturnType<typeof generateCa>>,
  cn: string,
  serverDnsNames?: string[]
) {
  const keys = await crypto.subtle.generateKey(EC_ALGO, true, ["sign", "verify"]);
  const extensions =
    serverDnsNames && serverDnsNames.length > 0
      ? [
          new BasicConstraintsExtension(false, undefined, true),
          new SubjectAlternativeNameExtension(
            serverDnsNames.map((value) => ({ type: "dns" as const, value }))
          ),
        ]
      : [new BasicConstraintsExtension(false, undefined, true)];
  const cert = await X509CertificateGenerator.create({
    publicKey: keys.publicKey,
    signingKey: ca.signingKey,
    subject: `CN=${cn}`,
    issuer: ca.name,
    ...VALIDITY,
    signingAlgorithm: EC_ALGO,
    extensions,
  });
  const keyPem = PemConverter.encode(
    await crypto.subtle.exportKey("pkcs8", keys.privateKey),
    "PRIVATE KEY"
  );
  return { certPem: `${cert.toString("pem")}\n`, keyPem: `${keyPem}\n` };
}

const receiverPair = createHandoverKeyPair();
const replacementPair = createHandoverKeyPair();

let pki: SyntheticPki;
let validPayload: PostgresClientPayload;
let secretMarkers: string[];

beforeAll(async () => {
  const ca = await generateCa("minsky-synthetic-test-ca");
  const otherCa = await generateCa("minsky-other-synthetic-ca");
  const cli = await generateLeaf(ca, LOCAL_CLI_ROLE);
  const migrate = await generateLeaf(ca, "minsky_migrate");
  const server = await generateLeaf(ca, "localhost", [
    "localhost",
    "postgres.local-minsky.svc.cluster.local",
  ]);
  pki = {
    caCert: ca.certPem,
    caKey: ca.keyPem,
    otherCaCert: otherCa.certPem,
    cliCert: cli.certPem,
    cliKey: cli.keyPem,
    migrateCert: migrate.certPem,
    migrateKey: migrate.keyPem,
    serverCert: server.certPem,
    serverKey: server.keyPem,
  };
  validPayload = {
    role: LOCAL_CLI_ROLE,
    port: 51282,
    database: "minsky",
    files: {
      caCert: pki.caCert,
      clientCert: pki.cliCert,
      clientKey: pki.cliKey,
      password: INVENTED_PASSWORD_MARKER,
    },
  };
  // Distinct non-header slices from private material to verify non-disclosure.
  const keyBody = pki.cliKey.split("\n")[1] ?? "";
  secretMarkers = [INVENTED_PASSWORD_MARKER, keyBody, receiverPair.privateKey.split("\n")[1] ?? ""];
});

function makeBinding(overrides: Partial<PostgresClientBinding> = {}): PostgresClientBinding {
  return {
    provider: "codex-cloud",
    workspaceId: "ws-synthetic-7020",
    conversationId: "conv-synthetic-7020",
    exchangeId: createExchangeId(),
    recipientFingerprint: fingerprint(receiverPair.publicKey),
    ...overrides,
  };
}

function flipLastHexChar(hex: string): string {
  return `${hex.slice(0, -1)}${hex.endsWith("0") ? "1" : "0"}`;
}

function flipBase64UrlChar(text: string): string {
  const bytes = Buffer.from(text, "base64url");
  const idx = Math.floor(bytes.length / 2);
  bytes[idx] = (bytes[idx] ?? 0) ^ 0xff;
  return bytes.toString("base64url");
}

async function refusalOf(
  action: () => Promise<unknown>
): Promise<PostgresHandoverRefusal | "accepted"> {
  try {
    await action();
    return "accepted";
  } catch (error) {
    if (!(error instanceof PostgresHandoverRefusedError)) throw error;
    const text = `${error.message} ${error.stack ?? ""} ${String(error.cause)}`;
    for (const marker of secretMarkers) {
      expect(text).not.toContain(marker);
    }
    return error.reason;
  }
}

describe("existing key-handover size limit reproduction (AT1)", () => {
  test("a realistic multi-file Postgres client package exceeds MAX_SECRET_BYTES and is refused by sealSecret", () => {
    const serialized = JSON.stringify(validPayload);
    expect(Buffer.byteLength(serialized, "utf8")).toBeGreaterThan(MAX_SECRET_BYTES);

    let caught: unknown;
    try {
      sealSecret(serialized, receiverPair.publicKey, createExchangeId());
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HandoverRefusedError);
    expect((caught as HandoverRefusedError).reason).toBe("secret-size");
  });

  test("the existing short Tailnet key handover still works unchanged alongside Postgres delivery", () => {
    const exchangeId = createExchangeId();
    const requestText = writeEnrollRequest({
      exchangeId,
      suffix: "ab12cd34",
      sessionId: "session_01SyntheticOnly000000000",
      publicKey: receiverPair.publicKey,
      createdAt: FIXED_CREATED_AT,
    });
    const parsedRequest = readEnrollRequest(requestText, exchangeId);
    const sealed = sealSecret(INVENTED_TAILNET_KEY, parsedRequest.publicKey, exchangeId);
    const answerText = writeEnrollAnswer({
      exchangeId,
      ...sealed,
      createdAt: FIXED_CREATED_AT,
    });
    const parsedAnswer = readEnrollAnswer(answerText, exchangeId);

    expect(openSecret(parsedAnswer, receiverPair.privateKey, exchangeId)).toBe(
      INVENTED_TAILNET_KEY
    );
  });
});

describe("postgres client handover envelope encryption and binding", () => {
  test("accepts exactly the providers recorded by the shared workspace launcher", () => {
    expect([...CLOUD_PROVIDERS].sort()).toEqual(["claude-cloud", "codex-cloud"]);
  });

  test.each([...CLOUD_PROVIDERS])(
    "seals and opens the same synthetic multi-file fixture for provider %s without exposing private fields",
    async (provider) => {
      const binding = makeBinding({ provider });
      const pkg = await sealPostgresClientPackage(
        {
          binding,
          recipientPublicKey: receiverPair.publicKey,
          payload: validPayload,
          createdAt: FIXED_CREATED_AT,
        },
        { nowMs: FIXED_NOW_MS }
      );

      expect(pkg.version).toBe(POSTGRES_CLIENT_HANDOVER_VERSION);
      expect(pkg.kind).toBe(POSTGRES_CLIENT_HANDOVER_KIND);
      expect(pkg.binding).toEqual(binding);

      const serialized = serializePostgresClientPackage(pkg);
      expect(serialized).not.toContain("\n");
      for (const marker of secretMarkers) {
        expect(serialized).not.toContain(marker);
      }
      expect(serialized).not.toContain("BEGIN CERTIFICATE");
      expect(serialized).not.toContain("BEGIN PRIVATE KEY");

      const summary = describePostgresClientPackage(pkg);
      expect(summary.provider).toBe(provider);
      expect(summary.workspaceId).toBe(binding.workspaceId);
      expect(summary.conversationId).toBe(binding.conversationId);
      for (const marker of secretMarkers) {
        expect(JSON.stringify(summary)).not.toContain(marker);
      }

      const parsed = parsePostgresClientPackage(serialized);
      expect(parsed).toEqual(pkg);

      const opened = await openPostgresClientPackage(serialized, binding, receiverPair.privateKey, {
        nowMs: FIXED_NOW_MS,
      });
      expect(opened.binding).toEqual(binding);
      expect(opened.payload).toEqual(validPayload);
    }
  );

  test("refuses a package sealed for another provider, workspace, conversation, exchange or machine", async () => {
    const binding = makeBinding({ provider: "codex-cloud" });
    const serialized = serializePostgresClientPackage(
      await sealPostgresClientPackage(
        {
          binding,
          recipientPublicKey: receiverPair.publicKey,
          payload: validPayload,
          createdAt: FIXED_CREATED_AT,
        },
        { nowMs: FIXED_NOW_MS }
      )
    );

    expect(
      await refusalOf(() =>
        openPostgresClientPackage(
          serialized,
          { ...binding, provider: "claude-cloud" },
          receiverPair.privateKey,
          { nowMs: FIXED_NOW_MS }
        )
      )
    ).toBe("binding");

    expect(
      await refusalOf(() =>
        openPostgresClientPackage(
          serialized,
          { ...binding, workspaceId: "ws-other-9999" },
          receiverPair.privateKey,
          { nowMs: FIXED_NOW_MS }
        )
      )
    ).toBe("binding");

    expect(
      await refusalOf(() =>
        openPostgresClientPackage(
          serialized,
          { ...binding, conversationId: "conv-other-9999" },
          receiverPair.privateKey,
          { nowMs: FIXED_NOW_MS }
        )
      )
    ).toBe("binding");

    expect(
      await refusalOf(() =>
        openPostgresClientPackage(
          serialized,
          { ...binding, exchangeId: createExchangeId() },
          receiverPair.privateKey,
          { nowMs: FIXED_NOW_MS }
        )
      )
    ).toBe("exchange");

    expect(
      await refusalOf(() =>
        openPostgresClientPackage(
          serialized,
          { ...binding, recipientFingerprint: fingerprint(replacementPair.publicKey) },
          replacementPair.privateKey,
          { nowMs: FIXED_NOW_MS }
        )
      )
    ).toBe("recipient");

    // Even if the expected fingerprint matches, a replacement machine's private key cannot unwrap the DEK.
    expect(
      await refusalOf(() =>
        openPostgresClientPackage(serialized, binding, replacementPair.privateKey, {
          nowMs: FIXED_NOW_MS,
        })
      )
    ).toBe("key");
  });

  test("refuses tampered ciphertext, wrong checksums, tampered AAD fields and swapped sealed keys", async () => {
    const binding = makeBinding({ provider: "claude-cloud" });
    const pkg = await sealPostgresClientPackage(
      {
        binding,
        recipientPublicKey: receiverPair.publicKey,
        payload: validPayload,
        createdAt: FIXED_CREATED_AT,
      },
      { nowMs: FIXED_NOW_MS }
    );

    const flippedCiphertext = flipBase64UrlChar(pkg.ciphertext);
    // Tampered ciphertext with old checksum -> checksum refusal.
    expect(
      await refusalOf(() =>
        openPostgresClientPackage(
          { ...pkg, ciphertext: flippedCiphertext },
          binding,
          receiverPair.privateKey,
          { nowMs: FIXED_NOW_MS }
        )
      )
    ).toBe("checksum");

    // Tampered ciphertext with recomputed checksum -> AEAD tag failure.
    const recomputedHash = new Bun.CryptoHasher("sha256")
      .update(Buffer.from(flippedCiphertext, "base64url"))
      .digest("hex");
    expect(
      await refusalOf(() =>
        openPostgresClientPackage(
          { ...pkg, ciphertext: flippedCiphertext, ciphertextSha256: recomputedHash },
          binding,
          receiverPair.privateKey,
          { nowMs: FIXED_NOW_MS }
        )
      )
    ).toBe("ciphertext");

    // Tampered sealedKey block with old sha256 -> checksum refusal.
    expect(
      await refusalOf(() =>
        openPostgresClientPackage(
          {
            ...pkg,
            sealedKey: { ...pkg.sealedKey, block: flipLastHexChar(pkg.sealedKey.block) },
          },
          binding,
          receiverPair.privateKey,
          { nowMs: FIXED_NOW_MS }
        )
      )
    ).toBe("checksum");

    // Swapped sealedKey from another package sealed for the same recipient + exchange -> AAD mismatch.
    const secondPkg = await sealPostgresClientPackage(
      {
        binding,
        recipientPublicKey: receiverPair.publicKey,
        payload: validPayload,
        createdAt: FIXED_CREATED_AT,
      },
      { nowMs: FIXED_NOW_MS }
    );
    expect(
      await refusalOf(() =>
        openPostgresClientPackage(
          { ...pkg, sealedKey: secondPkg.sealedKey },
          binding,
          receiverPair.privateKey,
          { nowMs: FIXED_NOW_MS }
        )
      )
    ).toBe("ciphertext");

    // Extra unexpected envelope field is refused.
    expect(
      await refusalOf(() =>
        openPostgresClientPackage(
          JSON.stringify({ ...pkg, extra: "unexpected" }),
          binding,
          receiverPair.privateKey,
          { nowMs: FIXED_NOW_MS }
        )
      )
    ).toBe("format");

    // Missing required envelope pieces are refused.
    const withoutSealedKey = { ...pkg, sealedKey: undefined };
    const withoutCiphertext = { ...pkg, ciphertext: undefined };
    const withoutConversation = {
      ...pkg,
      binding: { ...pkg.binding, conversationId: undefined },
    };
    for (const broken of [withoutSealedKey, withoutCiphertext, withoutConversation]) {
      expect(
        await refusalOf(() =>
          openPostgresClientPackage(JSON.stringify(broken), binding, receiverPair.privateKey, {
            nowMs: FIXED_NOW_MS,
          })
        )
      ).toBe("format");
    }
  });
});

describe("strict payload and material validation", () => {
  test("refuses missing required client files", async () => {
    const binding = makeBinding();
    for (const missingKey of ["caCert", "clientCert", "clientKey", "password"] as const) {
      const incomplete = { ...validPayload.files };
      delete (incomplete as Record<string, unknown>)[missingKey];
      expect(
        await refusalOf(() =>
          sealPostgresClientPackage(
            {
              binding,
              recipientPublicKey: receiverPair.publicKey,
              payload: { ...validPayload, files: incomplete as PostgresClientPayload["files"] },
              createdAt: FIXED_CREATED_AT,
            },
            { nowMs: FIXED_NOW_MS }
          )
        )
      ).toBe("payload");
    }
  });
  test("refuses mismatched recipient public key when sealing", async () => {
    const binding = makeBinding({
      recipientFingerprint: fingerprint(replacementPair.publicKey),
    });
    expect(
      await refusalOf(() =>
        sealPostgresClientPackage(
          {
            binding,
            recipientPublicKey: receiverPair.publicKey,
            payload: validPayload,
            createdAt: FIXED_CREATED_AT,
          },
          { nowMs: FIXED_NOW_MS }
        )
      )
    ).toBe("recipient");
  });

  test.each([
    "extra key",
    "other key",
    "extra certificate",
    "incomplete certificate",
    "malformed CA",
  ] as const)("refuses unvalidated material after a valid first block (%s)", async (scenario) => {
    const files = { ...validPayload.files };
    const malformed = "-----BEGIN CERTIFICATE-----\nYWJj\n-----END CERTIFICATE-----\n";
    if (scenario === "extra key") files.clientKey += `\n${pki.cliKey}`;
    if (scenario === "other key") files.clientKey += `\n${pki.migrateKey}`;
    if (scenario === "extra certificate") files.clientCert += `\n${pki.serverCert}`;
    if (scenario === "incomplete certificate") files.clientCert += `\n${malformed}`;
    if (scenario === "malformed CA") files.caCert += `\n${malformed}`;
    const result = await refusalOf(() =>
      sealPostgresClientPackage(
        {
          binding: makeBinding(),
          recipientPublicKey: receiverPair.publicKey,
          payload: { ...validPayload, files },
          createdAt: FIXED_CREATED_AT,
        },
        { nowMs: FIXED_NOW_MS }
      )
    );
    expect(result).toBe("payload");
  });

  test("refuses migration role, server material, CA signing key, mismatched key pair, wrong CA, extra files, bad port and expired cert", async () => {
    const binding = makeBinding();
    const attempt = (payload: unknown, nowMs = FIXED_NOW_MS) =>
      refusalOf(() =>
        sealPostgresClientPackage(
          {
            binding,
            recipientPublicKey: receiverPair.publicKey,
            payload: payload as PostgresClientPayload,
            createdAt: FIXED_CREATED_AT,
          },
          { nowMs }
        )
      );

    // Migration role instead of minsky_cli.
    expect(await attempt({ ...validPayload, role: "minsky_migrate" })).toBe("payload");
    // Transaction pooler port 6543.
    expect(await attempt({ ...validPayload, port: 6543 })).toBe("payload");
    // Invalid database name.
    expect(await attempt({ ...validPayload, database: "minsky/other" })).toBe("payload");
    // Unexpected extra field on payload (e.g. migrate login).
    expect(await attempt({ ...validPayload, migrate: { password: "x" } })).toBe("payload");
    // Unexpected extra file inside files.
    expect(
      await attempt({
        ...validPayload,
        files: { ...validPayload.files, caKey: pki.caKey },
      })
    ).toBe("payload");
    // CA signing key concatenated into caCert.
    expect(
      await attempt({
        ...validPayload,
        files: { ...validPayload.files, caCert: `${pki.caCert}${pki.caKey}` },
      })
    ).toBe("payload");
    // Migration certificate (CN=minsky_migrate) in clientCert.
    expect(
      await attempt({
        ...validPayload,
        files: { ...validPayload.files, clientCert: pki.migrateCert, clientKey: pki.migrateKey },
      })
    ).toBe("payload");
    // Server certificate & key (DNS SAN localhost / postgres.local-minsky.svc.cluster.local).
    expect(
      await attempt({
        ...validPayload,
        files: { ...validPayload.files, clientCert: pki.serverCert, clientKey: pki.serverKey },
      })
    ).toBe("payload");
    // CA certificate placed in clientCert.
    expect(
      await attempt({
        ...validPayload,
        files: { ...validPayload.files, clientCert: pki.caCert, clientKey: pki.caKey },
      })
    ).toBe("payload");
    // Mismatched clientKey (server key paired with cliCert).
    expect(
      await attempt({
        ...validPayload,
        files: { ...validPayload.files, clientKey: pki.serverKey },
      })
    ).toBe("payload");
    // Untrusted CA (different CA that did not sign cliCert).
    expect(
      await attempt({
        ...validPayload,
        files: { ...validPayload.files, caCert: pki.otherCaCert },
      })
    ).toBe("payload");
    // Multiline password.
    expect(
      await attempt({
        ...validPayload,
        files: { ...validPayload.files, password: "line1\nline2" },
      })
    ).toBe("payload");
    // Expired certificate relative to injected clock.
    expect(await attempt(validPayload, Date.parse("2030-01-01T00:00:00Z"))).toBe("payload");
  });
});
