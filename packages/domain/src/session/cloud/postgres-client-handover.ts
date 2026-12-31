/**
 * Provider-independent private handover for Postgres CLI client files (mt#7020).
 *
 * A single RSA-OAEP block in `key-handover.ts` holds at most `MAX_SECRET_BYTES` (318 bytes),
 * which fits a Tailnet enrollment key but not a full TLS + password bundle. This module uses
 * envelope encryption: a fresh 256-bit AES-GCM data key encrypts the strict `minsky_cli`
 * client bundle via Web Crypto, and `key-handover.ts` (`sealSecret` / `openSecret`) wraps
 * that one-use 64-byte hex key to the receiver machine's RSA-3072 public key for one exchange.
 *
 * Both Codex and Claude adapters transport the exact same opaque single-line JSON envelope.
 * Provider, workspace, conversation, exchange, recipient fingerprint and wrapped key are all
 * bound into AES-GCM associated data (AAD), so a tampered, replayed, misdirected or stale
 * package is refused before any file is written.
 *
 * No error or summary returned here ever quotes input text, credentials, PEM material or keys.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  timingSafeEqual,
  X509Certificate,
} from "node:crypto";
import { z } from "zod";

import { LOCAL_CLI_ROLE } from "../../configuration/local-cli-selection";
import { POSTGRES_TLS_DIR_ENV, resolvePostgresTlsConnection } from "../../persistence/postgres-tls";
import {
  fingerprint,
  HandoverRefusedError,
  openSecret,
  type SealedBlock,
  sealSecret,
} from "./key-handover";

export const POSTGRES_CLIENT_HANDOVER_VERSION = 1;
export const POSTGRES_CLIENT_HANDOVER_KIND = "postgres-client-package";
export const POSTGRES_CLIENT_HANDOVER_AAD_FORMAT = "minsky.postgres-client-handover.v1";
export const POSTGRES_CLIENT_ROLE = LOCAL_CLI_ROLE;
export const POSTGRES_CLIENT_FILE_NAMES = ["ca.crt", "tls.crt", "tls.key", "password"] as const;
export const CLOUD_PROVIDERS = ["codex-cloud", "claude-cloud"] as const;

export type CloudProvider = (typeof CLOUD_PROVIDERS)[number];

const AES_ALGORITHM = "AES-GCM";
const DEK_BYTES = 32;
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const MIN_CIPHERTEXT_BYTES = IV_BYTES + GCM_TAG_BYTES;
const MAX_PEM_BYTES = 64 * 1024;
const MAX_PASSWORD_BYTES = 1024;
const MAX_PORT = 65535;
const TRANSACTION_POOLER_PORT = 6543;
const LOOPBACK_IPV4 = "127.0.0.1";
const LOOPBACK_SERVERNAME = "localhost";
const VIRTUAL_TLS_DIR = "/virtual-postgres-client-tls";
const RSA_BLOCK_HEX_LENGTH = (3072 / 8) * 2;

const DATABASE_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const IDENTIFIER_PATTERN = /^[\x21-\x7e]{1,200}$/;
const HEX_DEK_PATTERN = /^[0-9a-f]{64}$/;
const CERT_PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\r\n]+[\s\S]*?-----END CERTIFICATE-----/g;
const PRIVATE_KEY_PEM_BLOCK =
  /^-----BEGIN ((?:EC |RSA )?PRIVATE KEY)-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END \1-----$/;

function checkEncodedBody(body: string | undefined, der: Buffer): void {
  if (!body || body.replace(/[\r\n]/g, "") !== der.toString("base64")) {
    throw new PostgresHandoverRefusedError("payload");
  }
}

export type PostgresHandoverRefusal =
  /** Envelope or binding is not in the expected strict JSON format. */
  | "format"
  /** Package is bound to a different provider, workspace or conversation. */
  | "binding"
  /** Package or public key does not match the expected receiver machine fingerprint. */
  | "recipient"
  /** Package belongs to a different exchange id. */
  | "exchange"
  /** Sealed key or ciphertext SHA-256 digest does not match. */
  | "checksum"
  /** Wrapped one-use data key could not be unwrapped by this machine's private key. */
  | "key"
  /** AES-GCM authentication or decryption failed (modified ciphertext or AAD). */
  | "ciphertext"
  /** Decrypted payload violates strict minsky_cli client-only TLS/credential rules. */
  | "payload";

const REFUSAL_TEXT: Readonly<Record<PostgresHandoverRefusal, string>> = {
  format: "the package is not in the expected format",
  binding: "the package is bound to a different provider, workspace or conversation",
  recipient: "the package is sealed for a different receiver machine",
  exchange: "the package was created for a different exchange",
  checksum: "the package integrity checksum does not match",
  key: "the wrapped data key could not be opened by this machine",
  ciphertext: "the encrypted package failed authenticated decryption",
  payload: "the client bundle violates minsky_cli client-only TLS or credential rules",
};

/** Thrown on any handover refusal. Never quotes input, paths, certificates or secrets. */
export class PostgresHandoverRefusedError extends Error {
  constructor(readonly reason: PostgresHandoverRefusal) {
    super(`The Postgres client handover was refused: ${REFUSAL_TEXT[reason]}.`);
    this.name = "PostgresHandoverRefusedError";
  }
}

/** Assignment and machine identity cryptographically bound to one sealed package. */
export interface PostgresClientBinding {
  provider: CloudProvider;
  workspaceId: string;
  conversationId: string;
  /** 32 lowercase hex chars from `createExchangeId()`. */
  exchangeId: string;
  /** 64 lowercase hex chars from `fingerprint(publicKey)`. */
  recipientFingerprint: string;
}

/** Strictly the four required client-only files for the `minsky_cli` login. */
export interface PostgresClientFiles {
  caCert: string;
  clientCert: string;
  clientKey: string;
  password: string;
}

/** Plaintext contract encrypted inside one `SealedPostgresClientPackage`. */
export interface PostgresClientPayload {
  role: typeof LOCAL_CLI_ROLE;
  port: number;
  database: string;
  files: PostgresClientFiles;
}

/** Opaque, provider-independent envelope transported by Codex or Claude adapters. */
export interface SealedPostgresClientPackage {
  version: typeof POSTGRES_CLIENT_HANDOVER_VERSION;
  kind: typeof POSTGRES_CLIENT_HANDOVER_KIND;
  binding: PostgresClientBinding;
  sealedKey: SealedBlock;
  ciphertext: string;
  ciphertextSha256: string;
  createdAt: string;
}

/** Non-secret metadata summary safe for logs, previews and evidence. */
export interface PostgresClientPackageSummary {
  version: typeof POSTGRES_CLIENT_HANDOVER_VERSION;
  kind: typeof POSTGRES_CLIENT_HANDOVER_KIND;
  provider: CloudProvider;
  workspaceId: string;
  conversationId: string;
  exchangeId: string;
  recipientFingerprint: string;
  createdAt: string;
  ciphertextBytes: number;
}

export interface SealPostgresClientPackageInput {
  binding: PostgresClientBinding;
  /** Receiver's SPKI DER public key in hex (from `createHandoverKeyPair()`). */
  recipientPublicKey: string;
  payload: PostgresClientPayload;
  /** Optional ISO-8601 timestamp; defaults to `new Date(nowMs).toISOString()`. */
  createdAt?: string;
}

export interface OpenedPostgresClientPackage {
  binding: PostgresClientBinding;
  payload: PostgresClientPayload;
}

/** Injectable crypto and clock primitives for deterministic testing. */
export interface PostgresClientCryptoDeps {
  webCrypto?: Crypto;
  nowMs?: number;
}

const hexField = (length: number) => z.string().regex(new RegExp(`^[0-9a-f]{${length}}$`));

const bindingSchema = z.strictObject({
  provider: z.enum(CLOUD_PROVIDERS),
  workspaceId: z.string().regex(IDENTIFIER_PATTERN),
  conversationId: z.string().regex(IDENTIFIER_PATTERN),
  exchangeId: hexField(32),
  recipientFingerprint: hexField(64),
});

const payloadSchema = z.strictObject({
  role: z.literal(LOCAL_CLI_ROLE),
  port: z
    .number()
    .int()
    .min(1)
    .max(MAX_PORT)
    .refine((port) => port !== TRANSACTION_POOLER_PORT),
  database: z.string().min(1).max(128).regex(DATABASE_PATTERN),
  files: z.strictObject({
    caCert: z.string().min(1),
    clientCert: z.string().min(1),
    clientKey: z.string().min(1),
    password: z.string().min(1),
  }),
});

const sealedPackageSchema = z.strictObject({
  version: z.literal(POSTGRES_CLIENT_HANDOVER_VERSION),
  kind: z.literal(POSTGRES_CLIENT_HANDOVER_KIND),
  binding: bindingSchema,
  sealedKey: z.strictObject({
    block: hexField(RSA_BLOCK_HEX_LENGTH),
    sha256: hexField(64),
  }),
  ciphertext: z.string().min(1),
  ciphertextSha256: hexField(64),
  createdAt: z.iso.datetime(),
});

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sameHexDigest(left: string, right: string): boolean {
  if (left.length !== right.length || left.length % 2 !== 0) return false;
  if (!/^[0-9a-f]+$/i.test(left) || !/^[0-9a-f]+$/i.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

function buildAad(binding: PostgresClientBinding, sealedKey: SealedBlock): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    JSON.stringify([
      POSTGRES_CLIENT_HANDOVER_AAD_FORMAT,
      binding.provider,
      binding.workspaceId,
      binding.conversationId,
      binding.exchangeId,
      binding.recipientFingerprint,
      sealedKey.block,
      sealedKey.sha256,
    ])
  );
}

function extractCertificateBlocks(pem: string): string[] {
  if (pem.includes("\0") || Buffer.byteLength(pem, "utf8") > MAX_PEM_BYTES) {
    throw new PostgresHandoverRefusedError("payload");
  }
  const trimmed = pem.trim();
  const blocks = trimmed.match(CERT_PEM_BLOCK);
  if (!blocks || blocks.length === 0) {
    throw new PostgresHandoverRefusedError("payload");
  }
  // Ensure nothing exists outside CERTIFICATE blocks (rejects concatenated private/CA keys).
  const remainder = trimmed.replace(CERT_PEM_BLOCK, "").trim();
  if (remainder !== "") {
    throw new PostgresHandoverRefusedError("payload");
  }
  return blocks;
}

function extractCommonNames(subject: string): string[] {
  return subject
    .split(/\r?\n/)
    .map((line) => /^CN=(.+)$/.exec(line.trim())?.[1])
    .filter((cn): cn is string => cn !== undefined);
}

function isWithinValidity(cert: X509Certificate, nowMs: number): boolean {
  const from = Date.parse(cert.validFrom);
  const to = Date.parse(cert.validTo);
  return Number.isFinite(from) && Number.isFinite(to) && from <= nowMs && nowMs <= to;
}

function parseCertificate(block: string): X509Certificate {
  try {
    const parsed = new X509Certificate(block);
    const body = block.slice(
      "-----BEGIN CERTIFICATE-----".length,
      -"-----END CERTIFICATE-----".length
    );
    checkEncodedBody(body, parsed.raw);
    return parsed;
  } catch {
    // intentional-swallow: crypto parser errors can quote certificate fields.
    throw new PostgresHandoverRefusedError("payload");
  }
}

function validateClientMaterial(payload: PostgresClientPayload, nowMs: number): void {
  const { caCert, clientCert, clientKey, password } = payload.files;
  if (
    password.includes("\0") ||
    /[\r\n]/.test(password) ||
    Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES
  ) {
    throw new PostgresHandoverRefusedError("payload");
  }
  if (clientKey.includes("\0") || Buffer.byteLength(clientKey, "utf8") > MAX_PEM_BYTES) {
    throw new PostgresHandoverRefusedError("payload");
  }
  const keyBlock = PRIVATE_KEY_PEM_BLOCK.exec(clientKey.trim());
  if (!keyBlock) {
    throw new PostgresHandoverRefusedError("payload");
  }

  const caBlocks = extractCertificateBlocks(caCert);
  const clientBlocks = extractCertificateBlocks(clientCert);
  if (clientBlocks.length !== 1) throw new PostgresHandoverRefusedError("payload");
  const caCerts = caBlocks.map(parseCertificate);
  if (caCerts.some((ca) => !ca.ca || !isWithinValidity(ca, nowMs)))
    throw new PostgresHandoverRefusedError("payload");
  const leafCert = parseCertificate(clientBlocks[0] ?? "");

  // Reject CA certs, server certs (with DNS/IP SANs) and non-minsky_cli identities.
  if (leafCert.ca) throw new PostgresHandoverRefusedError("payload");
  if (leafCert.subjectAltName !== undefined) throw new PostgresHandoverRefusedError("payload");
  const cns = extractCommonNames(leafCert.subject);
  if (cns.length !== 1 || cns[0] !== LOCAL_CLI_ROLE) {
    throw new PostgresHandoverRefusedError("payload");
  }
  if (!isWithinValidity(leafCert, nowMs)) throw new PostgresHandoverRefusedError("payload");

  const validIssuers = caCerts.filter(
    (ca) =>
      ca.ca &&
      isWithinValidity(ca, nowMs) &&
      leafCert.checkIssued(ca) &&
      leafCert.verify(ca.publicKey)
  );
  if (validIssuers.length === 0) throw new PostgresHandoverRefusedError("payload");

  // Confirm clientKey is a valid private key matching leafCert's public key (excludes CA/server keys).
  let derivedPublicDer: Buffer;
  let leafPublicDer: Buffer;
  try {
    const privateKeyObject = createPrivateKey(clientKey);
    const type =
      keyBlock[1] === "RSA PRIVATE KEY"
        ? "pkcs1"
        : keyBlock[1] === "EC PRIVATE KEY"
          ? "sec1"
          : "pkcs8";
    checkEncodedBody(keyBlock[2], privateKeyObject.export({ type, format: "der" }));
    derivedPublicDer = createPublicKey(privateKeyObject).export({ type: "spki", format: "der" });
    leafPublicDer = leafCert.publicKey.export({ type: "spki", format: "der" });
  } catch {
    // intentional-swallow: key parse errors must never echo key material.
    throw new PostgresHandoverRefusedError("payload");
  }
  if (
    derivedPublicDer.length !== leafPublicDer.length ||
    !timingSafeEqual(derivedPublicDer, leafPublicDer)
  ) {
    throw new PostgresHandoverRefusedError("payload");
  }

  // Reuse the repository's Postgres TLS validator, including loopback hostname verification.
  const endpoint = new URL(
    `postgresql://${LOOPBACK_IPV4}:${payload.port}/${payload.database}?sslmode=verify-full`
  );
  endpoint.username = payload.role;
  endpoint.password = encodeURIComponent(password);

  const virtualFiles: Record<string, string> = {
    [`${VIRTUAL_TLS_DIR}/ca.crt`]: caCert,
    [`${VIRTUAL_TLS_DIR}/tls.crt`]: clientCert,
    [`${VIRTUAL_TLS_DIR}/tls.key`]: clientKey,
  };
  let resolved;
  try {
    resolved = resolvePostgresTlsConnection(endpoint.href, {
      env: { [POSTGRES_TLS_DIR_ENV]: VIRTUAL_TLS_DIR },
      isDirectory: (path) => path === VIRTUAL_TLS_DIR,
      readFile: (path) => {
        const value = virtualFiles[path];
        if (value === undefined) throw new Error("missing");
        return value;
      },
    });
  } catch {
    // intentional-swallow: translated to fixed handover payload refusal.
    throw new PostgresHandoverRefusedError("payload");
  }
  if (
    !resolved ||
    resolved.username !== LOCAL_CLI_ROLE ||
    resolved.database !== payload.database ||
    resolved.port !== payload.port ||
    resolved.ssl.rejectUnauthorized !== true ||
    resolved.ssl.servername !== LOOPBACK_SERVERNAME
  ) {
    throw new PostgresHandoverRefusedError("payload");
  }
}

/**
 * Validate a plaintext `minsky_cli` Postgres client bundle without encrypting or writing files.
 *
 * Enforces strict object shape (no extra keys or migration/service credentials), `minsky_cli`
 * leaf certificate CN, no server SANs, no embedded CA signing key, matching client private key,
 * CA issuance/signature, validity window at `nowMs`, and `resolvePostgresTlsConnection` checks.
 */
export function validatePostgresClientPayload(
  input: unknown,
  nowMs: number = Date.now()
): PostgresClientPayload {
  const parsed = payloadSchema.safeParse(input);
  if (!parsed.success) throw new PostgresHandoverRefusedError("payload");
  validateClientMaterial(parsed.data, nowMs);
  return parsed.data;
}

/**
 * Validate and parse a serialized single-line JSON envelope (or envelope object).
 *
 * Checks only the envelope structure and field formats; cryptographic authenticity and
 * assignment binding are verified by `openPostgresClientPackage`.
 */
export function parsePostgresClientPackage(
  input: string | SealedPostgresClientPackage
): SealedPostgresClientPackage {
  let raw: unknown = input;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input);
    } catch {
      // intentional-swallow: JSON parse errors can quote parts of the input.
      throw new PostgresHandoverRefusedError("format");
    }
  }
  const parsed = sealedPackageSchema.safeParse(raw);
  if (!parsed.success) throw new PostgresHandoverRefusedError("format");
  return parsed.data;
}

/**
 * Serialize a sealed envelope to one compact JSON line suitable for provider transport.
 *
 * Contains no plaintext certificates, private keys or passwords.
 */
export function serializePostgresClientPackage(pkg: SealedPostgresClientPackage): string {
  return JSON.stringify(parsePostgresClientPackage(pkg));
}

/**
 * Return safe non-secret metadata for logs, previews, prompts or audit evidence.
 *
 * Never includes private keys, certificates, passwords, DEKs or raw ciphertext.
 */
export function describePostgresClientPackage(
  pkg: SealedPostgresClientPackage
): PostgresClientPackageSummary {
  const valid = parsePostgresClientPackage(pkg);
  return {
    version: valid.version,
    kind: valid.kind,
    provider: valid.binding.provider,
    workspaceId: valid.binding.workspaceId,
    conversationId: valid.binding.conversationId,
    exchangeId: valid.binding.exchangeId,
    recipientFingerprint: valid.binding.recipientFingerprint,
    createdAt: valid.createdAt,
    ciphertextBytes: Buffer.from(valid.ciphertext, "base64url").length,
  };
}

/**
 * Seal a validated `minsky_cli` client bundle for one assigned cloud machine.
 *
 * Uses a fresh 256-bit AES-GCM key encrypted with Web Crypto and wraps that one-use key via
 * `sealSecret` from `key-handover.ts` using `binding.exchangeId` as the RSA-OAEP label.
 * Provider adapters pass the returned serialized envelope opaquely to the worker.
 */
export async function sealPostgresClientPackage(
  input: SealPostgresClientPackageInput,
  deps: PostgresClientCryptoDeps = {}
): Promise<SealedPostgresClientPackage> {
  const webCrypto = deps.webCrypto ?? crypto;
  const nowMs = deps.nowMs ?? Date.now();
  const bindingParsed = bindingSchema.safeParse(input.binding);
  if (!bindingParsed.success) throw new PostgresHandoverRefusedError("format");
  const binding = bindingParsed.data;

  let actualFingerprint: string;
  try {
    actualFingerprint = fingerprint(input.recipientPublicKey);
  } catch {
    // intentional-swallow: malformed public key hex is reported as recipient/format refusal.
    throw new PostgresHandoverRefusedError("format");
  }
  if (!sameHexDigest(actualFingerprint, binding.recipientFingerprint)) {
    throw new PostgresHandoverRefusedError("recipient");
  }

  const payload = validatePostgresClientPayload(input.payload, nowMs);
  const createdAt = input.createdAt ?? new Date(nowMs).toISOString();
  if (!z.iso.datetime().safeParse(createdAt).success) {
    throw new PostgresHandoverRefusedError("format");
  }

  const dekBytes = webCrypto.getRandomValues(new Uint8Array(DEK_BYTES));
  const iv = webCrypto.getRandomValues(new Uint8Array(IV_BYTES));
  try {
    const dekHex = Buffer.from(dekBytes).toString("hex");
    let sealedKey: SealedBlock;
    try {
      sealedKey = sealSecret(dekHex, input.recipientPublicKey, binding.exchangeId);
    } catch (error) {
      if (error instanceof HandoverRefusedError) throw new PostgresHandoverRefusedError("format");
      throw new PostgresHandoverRefusedError("key");
    }

    const cryptoKey = await webCrypto.subtle.importKey(
      "raw",
      dekBytes,
      { name: AES_ALGORITHM, length: DEK_BYTES * 8 },
      false,
      ["encrypt"]
    );
    const additionalData = buildAad(binding, sealedKey);
    const plaintext = new TextEncoder().encode(JSON.stringify(payload));
    const encrypted = await webCrypto.subtle.encrypt(
      { name: AES_ALGORITHM, iv, additionalData },
      cryptoKey,
      plaintext
    );
    const combined = Buffer.concat([iv, new Uint8Array(encrypted)]);
    return {
      version: POSTGRES_CLIENT_HANDOVER_VERSION,
      kind: POSTGRES_CLIENT_HANDOVER_KIND,
      binding,
      sealedKey,
      ciphertext: combined.toString("base64url"),
      ciphertextSha256: sha256Hex(combined),
      createdAt,
    };
  } finally {
    dekBytes.fill(0);
  }
}

/**
 * Verify binding, unwrap the one-use data key and decrypt a sealed Postgres client package.
 *
 * Callers MUST pass their independently confirmed `expected` binding (provider, workspaceId,
 * conversationId, exchangeId and current machine's `recipientFingerprint`). Any mismatch,
 * corruption, stale machine key or disallowed payload throws `PostgresHandoverRefusedError`.
 */
export async function openPostgresClientPackage(
  input: string | SealedPostgresClientPackage,
  expected: PostgresClientBinding,
  privateKey: string,
  deps: PostgresClientCryptoDeps = {}
): Promise<OpenedPostgresClientPackage> {
  const webCrypto = deps.webCrypto ?? crypto;
  const nowMs = deps.nowMs ?? Date.now();
  const expectedParsed = bindingSchema.safeParse(expected);
  if (!expectedParsed.success) throw new PostgresHandoverRefusedError("format");
  const expectedBinding = expectedParsed.data;

  const pkg = parsePostgresClientPackage(input);
  if (pkg.binding.exchangeId !== expectedBinding.exchangeId) {
    throw new PostgresHandoverRefusedError("exchange");
  }
  if (!sameHexDigest(pkg.binding.recipientFingerprint, expectedBinding.recipientFingerprint)) {
    throw new PostgresHandoverRefusedError("recipient");
  }
  if (
    pkg.binding.provider !== expectedBinding.provider ||
    pkg.binding.workspaceId !== expectedBinding.workspaceId ||
    pkg.binding.conversationId !== expectedBinding.conversationId
  ) {
    throw new PostgresHandoverRefusedError("binding");
  }

  const combined = Buffer.from(pkg.ciphertext, "base64url");
  if (combined.toString("base64url") !== pkg.ciphertext || combined.length < MIN_CIPHERTEXT_BYTES) {
    throw new PostgresHandoverRefusedError("format");
  }
  if (!sameHexDigest(sha256Hex(combined), pkg.ciphertextSha256)) {
    throw new PostgresHandoverRefusedError("checksum");
  }

  let dekHex: string;
  try {
    dekHex = openSecret(pkg.sealedKey, privateKey, expectedBinding.exchangeId);
  } catch (error) {
    if (error instanceof HandoverRefusedError && error.reason === "checksum") {
      throw new PostgresHandoverRefusedError("checksum");
    }
    throw new PostgresHandoverRefusedError("key");
  }
  if (!HEX_DEK_PATTERN.test(dekHex)) {
    throw new PostgresHandoverRefusedError("key");
  }

  const dekBytes = new Uint8Array(Buffer.from(dekHex, "hex"));
  try {
    const cryptoKey = await webCrypto.subtle.importKey(
      "raw",
      dekBytes,
      { name: AES_ALGORITHM, length: DEK_BYTES * 8 },
      false,
      ["decrypt"]
    );
    const iv = new Uint8Array(combined.subarray(0, IV_BYTES));
    const body = new Uint8Array(combined.subarray(IV_BYTES));
    const additionalData = buildAad(expectedBinding, pkg.sealedKey);

    let decrypted: ArrayBuffer;
    try {
      decrypted = await webCrypto.subtle.decrypt(
        { name: AES_ALGORITHM, iv, additionalData },
        cryptoKey,
        body
      );
    } catch {
      // intentional-swallow: WebCrypto OperationError carries no safe diagnostic.
      throw new PostgresHandoverRefusedError("ciphertext");
    }

    let decoded: unknown;
    try {
      decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decrypted));
    } catch {
      // intentional-swallow: JSON/UTF-8 error messages can quote decrypted secrets.
      throw new PostgresHandoverRefusedError("payload");
    }

    const payload = validatePostgresClientPayload(decoded, nowMs);
    return { binding: expectedBinding, payload };
  } finally {
    dekBytes.fill(0);
  }
}
