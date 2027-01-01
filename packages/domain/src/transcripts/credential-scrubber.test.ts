/**
 * Tests for the tool-output credential scrubber (mt#2763).
 *
 * All credential values below are SYNTHETIC — shaped to match the regex
 * (correct prefix/length/charset) but not derived from, and unrelated to,
 * any real credential from any incident. Never paste a real leaked shape
 * into a test.
 */

import { describe, test, expect } from "bun:test";

import { CREDENTIAL_SHAPES, scrubText, scrubValueDeep } from "./credential-scrubber";
import { checkForUnmaskedCredentials } from "../security/credential-shape-check";

// ── Synthetic fixtures (fake, shape-matching only) ──────────────────────────

const FAKE_PULUMI_TOKEN = `pul-${"a1b2c3d4".repeat(5)}`; // 40 hex chars
const FAKE_OPENAI_KEY = `sk-${"x".repeat(48)}`;
const FAKE_GITHUB_PAT = `ghp_${"A".repeat(36)}`;
const FAKE_GITHUB_OAUTH = `gho_${"B".repeat(36)}`;
// Deliberately NOT shaped like a real Slack token's digit-group structure
// (xoxb-<digits>-<digits>-<alnum>) — a realistic-looking digit run tripped
// GitHub push protection's secret scanner even though this value is
// synthetic. Keeping the prefix + length-floor (what OUR regex matches) while
// avoiding GitHub's own detector's shape.
const FAKE_SLACK_TOKEN = "xoxb-FAKE-NOT-A-REAL-SLACK-TOKEN-TEST-ONLY";
const FAKE_AWS_KEY = "AKIAABCDEFGHIJKLMNOP"; // AKIA + 16 uppercase alnum
const FAKE_PEM_KEY = [
  "-----BEGIN RSA PRIVATE KEY-----",
  "ZmFrZWZha2VmYWtlZmFrZWZha2VmYWtlZmFrZQ==",
  "-----END RSA PRIVATE KEY-----",
].join("\n");
const FAKE_JWT = [`eyJ${"a".repeat(10)}`, `eyJ${"b".repeat(10)}`, `${"c".repeat(10)}`].join(".");
const FAKE_PG_URL = "postgresql://fakeuser:fakepassword@db.example.invalid:5432/mydb";
const PG_SHAPE = "postgres-url-credentials";
const OPENAI_SHAPE = "openai-style-secret-key";
// mt#4159. The hex fixture mirrors the shape `.mcp.json` actually carried (64
// hex chars, no vendor sigil); the b64 fixture exercises the rest of RFC 6750
// §2.1's charset — `-`, `_`, `~`, `+`, `/`, `.` — so a body using the full
// grammar is covered, not just the hex subset that prompted the shape.
const FAKE_BEARER_HEX = "0123456789abcdef".repeat(4); // 64 chars
const FAKE_BEARER_B64 = "FAKE-not-a-real-bearer.token_value~1+2/3";

describe("credential-scrubber", () => {
  describe("CREDENTIAL_SHAPES", () => {
    test("every shape carries a non-empty precision basis", () => {
      for (const shape of CREDENTIAL_SHAPES) {
        expect(shape.precisionBasis.length).toBeGreaterThan(20);
        expect(shape.regex.global).toBe(true);
      }
    });

    test("shape names are unique", () => {
      const names = CREDENTIAL_SHAPES.map((s) => s.name);
      expect(new Set(names).size).toBe(names.length);
    });
  });

  describe("scrubText", () => {
    test("returns input unchanged when no credential shape matches", () => {
      const { text, redactions } = scrubText("just a normal sentence with no secrets in it");
      expect(text).toBe("just a normal sentence with no secrets in it");
      expect(redactions).toEqual([]);
    });

    test("handles empty string", () => {
      const { text, redactions } = scrubText("");
      expect(text).toBe("");
      expect(redactions).toEqual([]);
    });

    test("redacts a Pulumi token and retains an 8-char prefix", () => {
      const { text, redactions } = scrubText(`pulumi token present: ${FAKE_PULUMI_TOKEN}`);
      expect(text).not.toContain(FAKE_PULUMI_TOKEN);
      expect(text).toContain("[REDACTED:pulumi-token:");
      expect(text).toContain(FAKE_PULUMI_TOKEN.slice(0, 8));
      expect(redactions).toHaveLength(1);
      expect(redactions[0]?.shape).toBe("pulumi-token");
      expect(redactions[0]?.prefix8).toBe(FAKE_PULUMI_TOKEN.slice(0, 8));
    });

    test("redacts an OpenAI-shaped secret key", () => {
      const { text, redactions } = scrubText(`OPENAI_API_KEY=${FAKE_OPENAI_KEY}`);
      expect(text).not.toContain(FAKE_OPENAI_KEY);
      expect(text).toContain("[REDACTED:openai-style-secret-key:");
      expect(redactions[0]?.shape).toBe(OPENAI_SHAPE);
    });

    test("does NOT redact a short sk-prefixed identifier (precision floor)", () => {
      const { text, redactions } = scrubText("the sk-flag was set");
      expect(text).toBe("the sk-flag was set");
      expect(redactions).toEqual([]);
    });

    test("redacts GitHub personal-access and OAuth tokens", () => {
      const { text, redactions } = scrubText(`pat=${FAKE_GITHUB_PAT} oauth=${FAKE_GITHUB_OAUTH}`);
      expect(text).not.toContain(FAKE_GITHUB_PAT);
      expect(text).not.toContain(FAKE_GITHUB_OAUTH);
      expect(redactions).toHaveLength(2);
      expect(redactions.every((r) => r.shape === "github-token")).toBe(true);
    });

    test("redacts a Slack bot token", () => {
      const { text, redactions } = scrubText(`slack token: ${FAKE_SLACK_TOKEN}`);
      expect(text).not.toContain(FAKE_SLACK_TOKEN);
      expect(redactions[0]?.shape).toBe("slack-token");
    });

    test("redacts an AWS access key ID", () => {
      const { text, redactions } = scrubText(`AWS_ACCESS_KEY_ID=${FAKE_AWS_KEY}`);
      expect(text).not.toContain(FAKE_AWS_KEY);
      expect(redactions[0]?.shape).toBe("aws-access-key-id");
    });

    test("redacts a PEM private-key block in full (header through footer)", () => {
      const { text, redactions } = scrubText(`key follows:\n${FAKE_PEM_KEY}\ndone`);
      expect(text).not.toContain("ZmFrZWZha2VmYWtlZmFrZWZha2VmYWtlZmFrZQ==");
      expect(text).toContain("[REDACTED:pem-private-key:");
      expect(redactions[0]?.shape).toBe("pem-private-key");
    });

    test("redacts a JWT (three-segment dotted structure)", () => {
      const { text, redactions } = scrubText(`Authorization: Bearer ${FAKE_JWT}`);
      expect(text).not.toContain(FAKE_JWT);
      expect(redactions[0]?.shape).toBe("jwt");
    });

    test("does NOT redact a bare eyJ fragment lacking the full three-segment structure", () => {
      const { text, redactions } = scrubText("the value started with eyJhbGci but nothing else");
      expect(text).toBe("the value started with eyJhbGci but nothing else");
      expect(redactions).toEqual([]);
    });

    test("redacts a postgres URL carrying inline credentials", () => {
      const { text, redactions } = scrubText(`DATABASE_URL=${FAKE_PG_URL}`);
      expect(text).not.toContain("fakepassword");
      expect(redactions[0]?.shape).toBe(PG_SHAPE);
    });

    // mt#4017 criterion 4 / AT4 — the leak shape is JSON-EMBEDDED, not a bare
    // URL in prose: scripts/drizzle-config-loader.ts prints
    // `JSON.stringify({ postgres: { connectionString: "<url>" }, ... }, null, 2)`,
    // so the credential sits on its own quoted, indented line inside a larger
    // JSON blob. Confirms the planning audit's finding programmatically rather
    // than re-deriving it by eye.
    test("redacts a postgres URL embedded in pretty-printed JSON (mt#4017 R4 shape)", () => {
      const dbConfigJson = JSON.stringify(
        {
          postgres: { connectionString: FAKE_PG_URL },
          sqlite: { path: null },
          backend: "postgres",
        },
        null,
        2
      );
      const { text, redactions } = scrubText(dbConfigJson);
      expect(text).not.toContain("fakepassword");
      expect(text).not.toContain(FAKE_PG_URL);
      expect(redactions.some((r) => r.shape === PG_SHAPE)).toBe(true);
      // The surrounding JSON structure (quotes, indentation, sibling keys)
      // survives — only the matched credential span is replaced.
      expect(text).toContain('"connectionString": "[REDACTED:postgres-url-credentials:');
      expect(text).toContain('"backend": "postgres"');
    });

    // mt#4963. Postgres accepts a URL with an empty userinfo half, and the shape
    // used `+` on both — so either half being empty made it match NOTHING, and a
    // regex that matches nothing returns its input unchanged. The empty-USERNAME
    // case is the severe one: the password is real and fully exposed.
    //
    // Measured on the live corpus before the fix: 7 turns since the 2026-07-18
    // scrub cutoff carried an empty-half URL this shape did not see, against 0
    // unredacted both-halves-non-empty URLs in the same window — i.e. the
    // scrubber was working on exactly the inputs it could see, and only these.
    test("redacts a postgres URL with an EMPTY USERNAME (the password is still real)", () => {
      const url = "postgresql://:fakepassword@db.example.invalid:5432/mydb";
      const { text, redactions } = scrubText(`DATABASE_URL=${url}`);
      expect(text).not.toContain("fakepassword");
      expect(redactions[0]?.shape).toBe(PG_SHAPE);
    });

    test("redacts a postgres URL with an EMPTY PASSWORD", () => {
      const url = "postgresql://fakeuser:@db.example.invalid:5432/mydb";
      const { text, redactions } = scrubText(`DATABASE_URL=${url}`);
      expect(text).not.toContain(url);
      expect(redactions[0]?.shape).toBe(PG_SHAPE);
    });

    test("redacts a postgres URL with BOTH halves empty", () => {
      const url = "postgresql://:@db.example.invalid:5432/mydb";
      const { text, redactions } = scrubText(`DATABASE_URL=${url}`);
      expect(text).not.toContain(url);
      expect(redactions[0]?.shape).toBe(PG_SHAPE);
    });

    // The false-positive direction, and the reason widening the quantifiers is
    // safe: it is the trailing `@` that excludes a credential-less URL, not the
    // `+`. Without this the widening would look like a precision regression.
    test("does NOT redact a credential-less postgres URL (the @ anchor, not the quantifiers)", () => {
      const url = "postgresql://db.example.invalid:5432/mydb";
      const { text, redactions } = scrubText(`DATABASE_URL=${url}`);
      expect(text).toContain(url);
      expect(redactions).toHaveLength(0);
    });

    // mt#5918: the live database can run on this machine, so a local address is
    // redacted like any other. The shape does not look at the host.
    for (const host of ["localhost", "127.0.0.1", "[::1]", "host.docker.internal", "db"]) {
      test(`redacts the password of a postgres URL on a local host: ${host}`, () => {
        const { text, redactions } = scrubText(
          `postgres://fakeuser:fakepassword@${host}:55432/mydb`
        );
        expect(text).not.toContain("fakepassword");
        expect(redactions.map((r) => r.shape)).toEqual([PG_SHAPE]);
      });
    }

    test("redacts multiple distinct credentials in one string", () => {
      const combined = `${FAKE_PULUMI_TOKEN} and also ${FAKE_AWS_KEY}`;
      const { text, redactions } = scrubText(combined);
      expect(text).not.toContain(FAKE_PULUMI_TOKEN);
      expect(text).not.toContain(FAKE_AWS_KEY);
      expect(redactions).toHaveLength(2);
    });

    test("redacts every occurrence of a repeated credential", () => {
      const { text, redactions } = scrubText(`${FAKE_AWS_KEY} ... ${FAKE_AWS_KEY}`);
      expect(text).not.toContain(FAKE_AWS_KEY);
      expect(redactions).toHaveLength(2);
    });
  });

  describe("Tailscale keys", () => {
    const AUTH_KEY = "tskey-auth-kMadeUpCNTRL-InventedForThisTestOnly";
    const CLIENT_SECRET = "tskey-client-kMadeUpCNTRL-InventedForThisTestOnly";

    test("a one-time key and a client secret are both removed", () => {
      const { text, redactions } = scrubText(
        `TS_AUTHKEY=${AUTH_KEY} and {"oauthClientSecret":"${CLIENT_SECRET}"}`
      );

      expect(text).not.toContain("InventedForThisTestOnly");
      expect(redactions.map((r) => r.shape)).toEqual(["tailscale-key", "tailscale-key"]);
      expect(text).toEndWith('"}');
    });

    test("the older form without a kind and a key behind an escape are removed", () => {
      for (const input of ["tskey-kMadeUpCNTRL-InventedForThisTestOnly", `\\n${AUTH_KEY}`]) {
        expect(scrubText(input).text).not.toContain("InventedForThisTestOnly");
      }
    });

    test.each(["tskey-auth-...", "tskey-client-", "TS_AUTHKEY", "tskey-auth-<key>"])(
      "a mention without a key stays: %s",
      (mention) => {
        expect(scrubText(mention)).toEqual({ text: mention, redactions: [] });
      }
    );
  });

  describe("scrubValueDeep", () => {
    test("scrubs string leaves nested inside objects and arrays", () => {
      const input = {
        type: "user",
        message: {
          content: [
            { type: "text", text: `here is my token: ${FAKE_AWS_KEY}` },
            { type: "tool_result", content: [{ type: "text", text: FAKE_PULUMI_TOKEN }] },
          ],
        },
      };

      const { value, redactions } = scrubValueDeep(input);

      expect(redactions).toHaveLength(2);
      const content = (value as typeof input).message.content;
      expect(content[0]?.text).not.toContain(FAKE_AWS_KEY);
      const toolResultContent = content[1]?.content as Array<{ text: string }>;
      expect(toolResultContent[0]?.text).not.toContain(FAKE_PULUMI_TOKEN);
    });

    test("leaves non-string leaves (numbers, booleans, null) untouched", () => {
      const input = { count: 3, active: true, missing: null, name: "plain text" };
      const { value, redactions } = scrubValueDeep(input);
      expect(value).toEqual(input);
      expect(redactions).toEqual([]);
    });

    test("does not mutate the input", () => {
      const input = { text: FAKE_AWS_KEY };
      const { value } = scrubValueDeep(input);
      expect(input.text).toBe(FAKE_AWS_KEY);
      expect((value as typeof input).text).not.toBe(FAKE_AWS_KEY);
    });

    test("handles a self-referential structure without infinite recursion", () => {
      const cyclic: Record<string, unknown> = { text: FAKE_AWS_KEY };
      cyclic.self = cyclic;
      const { value, redactions } = scrubValueDeep(cyclic);
      expect(redactions).toHaveLength(1);
      expect((value as Record<string, unknown>).text).not.toBe(FAKE_AWS_KEY);
    });

    test("returns clean input with zero redactions unchanged", () => {
      const input = { type: "assistant", message: { content: "hello world" } };
      const { value, redactions } = scrubValueDeep(input);
      expect(value).toEqual(input);
      expect(redactions).toEqual([]);
    });
  });

  // ── mt#4159 — the two shapes `.mcp.json`'s credentials slipped through ─────
  //
  // Found by reading `.mcp.json` while applying mt#4140: the file's
  // `minsky-hosted` entry carries `"Authorization": "Bearer <64 hex>"`, which
  // matched none of the eight shapes and ingested verbatim.
  describe("mt#4159 — bearer tokens and the non-ghp GitHub prefixes", () => {
    test("redacts a bearer token in an Authorization header", () => {
      const { text, redactions } = scrubText(
        `"headers": { "Authorization": "Bearer ${FAKE_BEARER_HEX}" }`
      );
      expect(text).not.toContain(FAKE_BEARER_HEX);
      expect(text).toContain("[REDACTED:bearer-token:");
      expect(redactions).toHaveLength(1);
      expect(redactions[0]?.shape).toBe("bearer-token");
    });

    test("redacts a bearer token in a curl -H argument", () => {
      const { text, redactions } = scrubText(
        `curl -H 'Authorization: Bearer ${FAKE_BEARER_B64}' https://example.invalid/mcp`
      );
      expect(text).not.toContain(FAKE_BEARER_B64);
      expect(redactions[0]?.shape).toBe("bearer-token");
    });

    // PR #3016 R1: the auth-scheme token is case-insensitive per RFC 7235 §2.1, so an
    // emitter sending `BEARER` was leaving a real token unredacted.
    test.each([
      ["upper", "BEARER"],
      ["lower", "bearer"],
      ["mixed", "BeArEr"],
    ])("redacts a bearer token with a %s-case scheme", (_label, scheme) => {
      const { text, redactions } = scrubText(`Authorization: ${scheme} ${FAKE_BEARER_HEX}`);
      expect(text).not.toContain(FAKE_BEARER_HEX);
      expect(redactions).toHaveLength(1);
      expect(redactions[0]?.shape).toBe("bearer-token");
    });

    // PR #3016 R1 read `[...+/-]` as a `+`-to-`/` range admitting a comma. It is not — a
    // hyphen immediately before `]` is literal — but the charset boundary is worth pinning
    // rather than re-deriving, since over-running a header separator would redact the
    // NEXT header's name along with the token.
    test("stops at a header separator and does not consume the comma", () => {
      const input = `Authorization: Bearer ${FAKE_BEARER_HEX}, Next-Header: plain-value`;
      const { text, redactions } = scrubText(input);
      expect(redactions).toHaveLength(1);
      expect(text).not.toContain(FAKE_BEARER_HEX);
      expect(text).toContain(", Next-Header: plain-value");
    });

    test.each([
      ["ghs (server-to-server)", `ghs_${"C".repeat(36)}`],
      ["ghu (user-to-server)", `ghu_${"D".repeat(36)}`],
      ["ghr (refresh)", `ghr_${"E".repeat(36)}`],
    ])("redacts a %s GitHub token", (_label, token) => {
      const { text, redactions } = scrubText(`token=${token}`);
      expect(text).not.toContain(token);
      expect(redactions[0]?.shape).toBe("github-token");
    });

    // mem#972: a shape that cannot tell a secret from its redaction reports
    // every correctly-masking command as a leak. Each of these puts a character
    // outside RFC 6750's charset immediately after the scheme.
    test.each([
      ["asterisk mask", "Authorization: Bearer ***"],
      ["angle-bracket placeholder", "Authorization: Bearer <redacted>"],
      ["shell variable", 'curl -H "Authorization: Bearer $MINSKY_TOKEN"'],
      ["braced shell variable", 'curl -H "Authorization: Bearer ${MINSKY_TOKEN}"'],
      ["scheme with no token", "the header uses the Bearer scheme"],
      ["short token below the floor", "Authorization: Bearer abc123"],
    ])("leaves a masked or token-less form untouched: %s", (_label, input) => {
      const { text, redactions } = scrubText(input);
      expect(text).toBe(input);
      expect(redactions).toEqual([]);
    });

    // The over-redaction control: structurally similar, definitely not credentials.
    test.each([
      ["a git commit SHA", "merged as 28f8f54d0a1b2c3d4e5f60718293a4b5c6d7e8f9"],
      ["a UUID", "session cecf26e4-cf15-41f9-8dcc-a2998475762b started"],
      ["a sha256 digest", `sha256:${"ab".repeat(32)}`],
    ])("does not redact %s", (_label, input) => {
      const { text, redactions } = scrubText(input);
      expect(text).toBe(input);
      expect(redactions).toEqual([]);
    });

    // The single-pass ordering property the file docblock asserts: a more
    // specific shape wins, and its `[REDACTED:...]` output is not re-matched by
    // the bearer shape, so the value is redacted exactly once.
    test("a GitHub token presented as a bearer is redacted once, by its own shape", () => {
      const { text, redactions } = scrubText(`Authorization: Bearer ${FAKE_GITHUB_PAT}`);
      expect(text).not.toContain(FAKE_GITHUB_PAT);
      expect(redactions).toHaveLength(1);
      expect(redactions[0]?.shape).toBe("github-token");
      expect(text).not.toContain("[REDACTED:bearer-token:");
    });

    test("a JWT presented as a bearer is redacted once, by the jwt shape", () => {
      const { text, redactions } = scrubText(`Authorization: Bearer ${FAKE_JWT}`);
      expect(text).not.toContain(FAKE_JWT);
      expect(redactions).toHaveLength(1);
      expect(redactions[0]?.shape).toBe("jwt");
    });

    test("scrubValueDeep reaches a bearer token nested in a config-shaped object", () => {
      const input = {
        mcpServers: {
          "minsky-hosted": {
            type: "http",
            url: "https://example.invalid/mcp",
            headers: { Authorization: `Bearer ${FAKE_BEARER_HEX}` },
          },
        },
      };
      const { value, redactions } = scrubValueDeep(input);
      expect(redactions).toHaveLength(1);
      expect(redactions[0]?.shape).toBe("bearer-token");
      expect(JSON.stringify(value)).not.toContain(FAKE_BEARER_HEX);
    });
  });
});

// ── mt#5981 — two credentials standing next to each other ───────────────────

/** Built from parts so the repository's secret scan sees no address literal. */
const PG_SCHEME = ["postgresql", "://"].join("");
const pgUrl = (password: string, host: string, path = "", user = "fakeuser") =>
  `${PG_SCHEME}${user}:${password}@${host}${path}`;

/** The ways two or more values stand next to each other. */
const NEIGHBOUR_FORMS: ReadonlyArray<[string, (values: string[]) => string]> = [
  ["compact JSON array", (v) => JSON.stringify(v)],
  ["compact JSON object", (v) => JSON.stringify(Object.fromEntries(v.map((x, i) => [`k${i}`, x])))],
  ["comma list", (v) => v.join(",")],
  ["JSON inside JSON", (v) => JSON.stringify({ inner: JSON.stringify(v) })],
  ["space separated", (v) => v.join(" ")],
];

const EXAMPLE_HOST = "db.example.invalid";
const NEIGHBOUR = "fakeNeighbour";
const EXAMPLE_EMAIL = "a@example.invalid";
const DB_SCHEMES = [
  "postgresql",
  "postgres",
  "mysql",
  "mariadb",
  "mongodb",
  "mongodb+srv",
  "redis",
  "rediss",
  "amqp",
];
const dbUrl = (scheme: string, password: string, user = "fakeuser") =>
  `${scheme}://${user}:${password}@${EXAMPLE_HOST}`;

function* databaseExamples() {
  // Fixed-seed LCG. Keep a marker on both sides of punctuation to catch partial leaks.
  let seed = 5996;
  const draw = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const pick = (values: readonly string[]) => {
    const value = values[draw() % values.length];
    if (value === undefined) throw new Error("An empty set of fixtures");
    return value;
  };
  const separators = [
    "",
    ",",
    ";",
    "|",
    "&",
    "-",
    ".",
    "_",
    "<br>",
    "<",
    ">",
    "\n",
    " ",
    "\t",
    "\\n",
    "\\r\\n",
    "\\t",
    '","',
    '"',
    "'",
    ")(",
    "(",
    ")",
    "[",
    "]",
    "{",
    "}",
    "`",
    "\\",
  ];
  for (const separator of separators) {
    for (const scheme of DB_SCHEMES) {
      for (const middle of ["", '"', "'", "/", "@", "@@", "\\", "//", `${pick(DB_SCHEMES)}://`]) {
        const user = pick(["my-postgres", "postgres", "app_redis", scheme, ""]);
        const start = `${draw()}fakeStart${draw()}`;
        const end = `fakeEnd${draw()}`;
        const password = `${start}${middle}${end}`;
        const first = dbUrl(pick(DB_SCHEMES), NEIGHBOUR);
        const second = dbUrl(scheme, password, user);
        yield { input: first + separator + second, markers: [NEIGHBOUR, start, end] };
      }
      for (const boundary of ['",', "',", '":', "':", '",1', '"]', '"}', '",[', '",{', '","']) {
        const end = `fakeQuotedTail${draw()}`;
        const password = `${draw()}/part${boundary}${end}`;
        const input = dbUrl("postgres", NEIGHBOUR) + separator + dbUrl(scheme, password);
        yield { input, markers: [NEIGHBOUR, end] };
      }
      // The number touches the punctuation here, which can be mistaken for a port.
      for (const punctuation of ["-", "_", ".", "~", "+", "%", "/"]) {
        const end = `fakeTail${draw()}`;
        const password = `${draw()}${punctuation}${pick(DB_SCHEMES)}://${end}`;
        const input = dbUrl("postgres", NEIGHBOUR) + separator + dbUrl(scheme, password);
        yield { input, markers: [NEIGHBOUR, end] };
      }
    }
  }
}

describe("database URL credentials", () => {
  for (const scheme of DB_SCHEMES) {
    test.each(NEIGHBOUR_FORMS)(`${scheme} neighbours in %s`, (_label, join) => {
      for (const path of ["", "/db"]) {
        const urls = ["", "fakeSecond", "fakeThird"].map(
          (password, i) => dbUrl(scheme, password, i === 1 ? "" : "user") + path
        );
        const input = join(urls);
        const { text, redactions } = scrubText(input);
        expect(redactions).toHaveLength(urls.length);
        expect(text.includes("fakeSecond") || text.includes("fakeThird")).toBe(false);
        expect(checkForUnmaskedCredentials(text).hasUnmaskedCredential).toBe(false);
        if (input.startsWith("[") || input.startsWith("{")) JSON.parse(text);
      }
    });

    test(`${scheme} reads JSON boundaries independently of the following value`, () => {
      const bare = `${scheme}://db.example.invalid:5432`;
      for (const value of [1e40, -1e-12, [], {}, false, null, "plain"]) {
        const input = JSON.stringify([bare, value, EXAMPLE_EMAIL]);
        expect(scrubText(input).text === input).toBe(true);
      }
    });

    test(`${scheme} escaped password punctuation stays inside the URL`, () => {
      for (const punctuation of ['",[', '",{', '","', '",1e40,', '"]']) {
        const json = JSON.stringify([dbUrl(scheme, `123/part${punctuation}fakeTail`), "after"]);
        for (const input of [json, JSON.stringify({ json })]) {
          const { text } = scrubText(input);
          expect(text.includes("fakeTail")).toBe(false);
          JSON.parse(text);
        }
      }
    });

    test(`${scheme} without credentials leaves the next email field intact`, () => {
      for (const host of [EXAMPLE_HOST, "[::1]", "[fe80::2%25en0]"]) {
        for (const suffix of [
          "",
          ":5432",
          "/db",
          ":5432/db",
          ":5432?ssl=on",
          ":5432#fragment",
          "?opt=a:b",
        ]) {
          const bare = `${scheme}://${host}${suffix}`;
          const json = JSON.stringify({ url: bare, email: EXAMPLE_EMAIL });
          expect(scrubText(json).text === json).toBe(true);
          const nested = JSON.stringify({ json });
          expect(scrubText(nested).text === nested).toBe(true);
        }
      }
    });

    test(`${scheme} in prose keeps the whole JSON value and its neighbours`, () => {
      const bare = `${scheme}://db.example.invalid:5432`;
      for (const prefix of ["", "Try this ", 'Try "this" one: ', "It's here: "]) {
        const compact = JSON.stringify({ note: prefix + bare, email: EXAMPLE_EMAIL });
        for (const json of [compact, compact.replace('",', '"  ,')]) {
          for (const input of [json, JSON.stringify({ json })]) {
            expect(scrubText(input).text === input).toBe(true);
          }
        }
      }
    });

    test(`${scheme} apostrophes in prose and userinfo are not JSON quotes`, () => {
      for (const user of ["user", "user',more"]) {
        const url = dbUrl(scheme, "123',fakeApostropheTail", user);
        const json = JSON.stringify({ note: `Try: '${url}'` });
        for (const input of [json, JSON.stringify({ json })]) {
          const { text } = scrubText(input);
          expect(text.includes("fakeApostropheTail")).toBe(false);
          JSON.parse(text);
        }
      }
    });

    test(`${scheme} host lists end before the next JSON field`, () => {
      for (const hosts of ["one:27017,two:27018", "[::1]:27017,db:27018", "a,b:27019,c"]) {
        for (const suffix of ["", "/db?replicaSet=example", "?retry=1"]) {
          const url = `${scheme}://${hosts}${suffix}`;
          const json = JSON.stringify({ url, email: EXAMPLE_EMAIL });
          for (const input of [json, JSON.stringify({ json })]) {
            expect(scrubText(input).text === input).toBe(true);
          }
        }
      }
    });

    test(`${scheme} as a JSON key or later array element preserves the whole document`, () => {
      const url = `${scheme}://db.example.invalid:5432`;
      const other = dbUrl(scheme, "fakeBeforeAndAfter");
      const masked = scrubText(other).text;
      expect(masked.includes("fakeBeforeAndAfter")).toBe(false);
      const documents = (neighbour: string) => [
        { [url]: EXAMPLE_EMAIL },
        { first: neighbour, [url]: EXAMPLE_EMAIL, last: neighbour },
        [neighbour, url, EXAMPLE_EMAIL, neighbour],
        [{ nested: true }, url, EXAMPLE_EMAIL],
        { list: [neighbour, url, neighbour], email: EXAMPLE_EMAIL },
      ];
      const expected = documents(masked);
      for (const [index, document] of documents(other).entries()) {
        for (const newline of ["", " ", "\t", "\n", "\r\n"]) {
          const render = (value: unknown) =>
            JSON.stringify(value, null, newline ? 2 : 0).replaceAll("\n", newline);
          let input = render(document);
          let output = render(expected[index]);
          for (let depth = 0; depth < 3; depth++) {
            expect(scrubText(input).text === output).toBe(true);
            input = JSON.stringify({ json: input });
            output = JSON.stringify({ json: output });
          }
        }
      }
    });

    test(`${scheme} port and path preserve only unambiguous list prefixes`, () => {
      for (const suffix of ["/db", "/db/path?x=1", "?retry=1", "#fragment"]) {
        for (const separator of [",", ";", "|", "&", "<br>", "\\n"]) {
          const prefix = `${scheme}://db.example.invalid:5432${suffix}${separator}`;
          for (const next of DB_SCHEMES) {
            const url = dbUrl(next, NEIGHBOUR);
            // The original Postgres scrubber masked the outer password when the
            // embedded scheme was outside its vocabulary. Keep that protection.
            const ambiguous = scheme.startsWith("postgres") && !next.startsWith("postgres");
            const expected = ambiguous
              ? scrubText(dbUrl(scheme, NEIGHBOUR)).text
              : prefix + scrubText(url).text;
            expect(scrubText(prefix + url).text === expected).toBe(true);

            const separated = `${prefix} ${url}`;
            expect(scrubText(separated).text === `${prefix} ${scrubText(url).text}`).toBe(true);

            const embedded = dbUrl(scheme, `123${suffix}${separator}${next}://fakeEmbedded`);
            expect(scrubText(embedded).text.includes("fakeEmbedded")).toBe(false);
          }
        }
      }
    });

    test(`${scheme} embedded credentials and ambiguous Postgres lists use the old masking boundary`, () => {
      for (const outer of ["postgres", "postgresql"]) {
        for (const suffix of ["", "/fakePart", "?fakePart", "#fakePart"]) {
          for (const separator of [",", ";", "|", "&", "<br>", "\\n"]) {
            const prefix = `${outer}://fakeuser:123${suffix}${separator}`;
            const list = prefix + dbUrl(scheme, NEIGHBOUR);
            const password = `123${suffix}${separator}${scheme}://fakeuser:${NEIGHBOUR}`;
            const credential = dbUrl(outer, password);
            expect(list === credential).toBe(true);
            const expected = scheme.startsWith("postgres")
              ? prefix + scrubText(dbUrl(scheme, NEIGHBOUR)).text
              : scrubText(dbUrl(outer, NEIGHBOUR)).text;
            expect(scrubText(credential).text === expected).toBe(true);
          }
        }
      }
    });

    test(`${scheme} host query preserves the next JSON element`, () => {
      const input = JSON.stringify([`${dbUrl(scheme, "fakeQuerySecret")}?retry=1`, "next"]);
      const { text } = scrubText(input);
      expect(text.includes("fakeQuerySecret")).toBe(false);
      expect(JSON.parse(text)[1]).toBe("next");
    });

    test(`${scheme} keeps the host delimiters and removes the password`, () => {
      for (const host of ["[::1]", "h1:123,h2:456", ""]) {
        const url = dbUrl(scheme, "//fakeInside", "my-postgres").replace(EXAMPLE_HOST, host);
        const result = scrubText(JSON.stringify([url, "after"]));
        expect(result.text.includes("fakeInside")).toBe(false);
        expect(JSON.parse(result.text)[1]).toBe("after");
      }
    });
  }

  test("mixed neighbours remove both ends of each generated password", () => {
    let leaks = 0;
    for (const { input, markers } of databaseExamples()) {
      const { text } = scrubText(input);
      if (markers.some((marker) => text.includes(marker))) leaks++;
    }
    expect(leaks).toBe(0);
  });
});

describe("mt#5981 — neighbouring postgres addresses", () => {
  const passwords = ["fakefirstpw", "fakesecondpw", "fakethirdpw"];

  for (const path of ["", "/mydb"]) {
    for (const count of [2, 3]) {
      test.each(NEIGHBOUR_FORMS)(
        `removes all ${count} passwords (path "${path}"): %s`,
        (_label, join) => {
          const urls = passwords
            .slice(0, count)
            .map((pw, i) => pgUrl(pw, `db${i}.example.invalid:5432`, path));
          const input = join(urls);
          const { text, redactions } = scrubText(input);
          for (const pw of passwords) expect(text).not.toContain(pw);
          expect(redactions).toHaveLength(count);
          expect(checkForUnmaskedCredentials(text).hasUnmaskedCredential).toBe(false);
          if (input.startsWith("[") || input.startsWith("{")) {
            expect(() => JSON.parse(text)).not.toThrow();
          }
        }
      );
    }
  }

  test.each([";", "|", "&", ")", "]", "}", "'", "`", "\\", "<", ">", ""])(
    "removes both passwords when %j stands between them",
    (separator) => {
      const input = [pgUrl("fakefirstpw", "h1"), pgUrl("fakesecondpw", "h2")].join(separator);
      const { text } = scrubText(input);
      expect(text).not.toContain("fakefirstpw");
      expect(text).not.toContain("fakesecondpw");
    }
  );

  test.each([
    ["several hosts", "h1:5432,h2:5432"],
    ["IPv6 host", "[::1]:5432"],
    ["several IPv6 hosts", "[::1]:5432,[fe80::2%25en0]:5433"],
    ["placeholder host", "<db-host>:5432"],
    ["variable host", "${DB_HOST}:${DB_PORT}"],
  ])("redacts the whole address: %s", (_label, host) => {
    const { text } = scrubText(`url=${pgUrl("fakepw", host)} done`);
    expect(text).toBe(`url=[REDACTED:${PG_SHAPE}:postgres…] done`);
  });

  test.each([
    ["shell-quoted host", pgUrl("fakepw", `"$DB_HOST":5432`)],
    ["no host (local socket)", pgUrl("fakepw", "", "/mydb")],
    ["password in the query, no path", pgUrl("x", "h?password=fake(pw)")],
  ])("removes the password: %s", (_label, input) => {
    const { text } = scrubText(input);
    expect(text).not.toContain("fake(pw)");
    expect(text).not.toContain("fakepw");
  });

  test.each([`fake"pw,tail`, "fake'pw)tail", "fake\\pw]tail", `fake@pw"tail`, "fake@pw,x}tail"])(
    "removes a password with special characters: %s",
    (password) => {
      const { text } = scrubText(`url=${pgUrl(password, "db.example.invalid:5432", "/mydb")}`);
      expect(text).not.toContain("tail");
    }
  );

  test("an address without a password does not run into a later one", () => {
    const bare = `${PG_SCHEME}db.example.invalid:5432`;
    const input = JSON.stringify([bare, pgUrl("fakesecondpw", "h2")]);
    const { text, redactions } = scrubText(input);
    expect(text).not.toContain("fakesecondpw");
    expect(redactions).toHaveLength(1);
    expect((JSON.parse(text) as string[])[0]).toBe(bare);
  });

  const SEPARATORS = [
    ",",
    ";",
    "|",
    "<br>",
    "\n",
    " ",
    `","`,
    `"`,
    "'",
    ")(",
    "\\n",
    "\\r\\n",
    "\\t",
  ];
  for (const port of ["", ":5432"]) {
    test.each([...SEPARATORS, `","note":"text","url":"`])(
      `an address without a password stays, and so does the text after it (port "${port}"): %j`,
      (separator) => {
        const start = `${PG_SCHEME}db.example.invalid${port}${separator}`;
        const { text, redactions } = scrubText(`${start}${pgUrl("fakesecondpw", "h2")} end`);
        expect(text).toBe(`${start}[REDACTED:${PG_SHAPE}:postgres…] end`);
        expect(redactions).toHaveLength(1);

        const masked = `${start}${pgUrl("***", "h2", "", "***")}`;
        expect(checkForUnmaskedCredentials(masked).hasUnmaskedCredential).toBe(false);

        const nameOnly = `${start}${PG_SCHEME}fakeuser@h2`;
        expect(scrubText(nameOnly).text).toBe(nameOnly);
      }
    );
  }

  test.each(["postgres", "my-postgres", "app_postgres", "svc.postgres", "a%2Bpostgresql"])(
    "removes a password that starts with two slashes, of the user %s",
    (user) => {
      const { text } = scrubText(`url=${pgUrl("//fakepw", "h", "/mydb", user)} done`);
      expect(text).toBe(`url=[REDACTED:${PG_SHAPE}:postgres…]/mydb done`);
    }
  );

  test("a password with a literal @ is removed up to the last @ before a slash", () => {
    const { text } = scrubText(`url=${pgUrl("fake@pw@x/tail", "h", "/mydb")} done`);
    expect(text).toBe(`url=[REDACTED:${PG_SHAPE}:postgres…]/tail@h/mydb done`);
  });

  test("an email after an address is left alone and the JSON stays valid", () => {
    const input = JSON.stringify({ url: pgUrl("fakepw", "h"), email: EXAMPLE_EMAIL });
    const { text } = scrubText(input);
    expect((JSON.parse(text) as { email: string }).email).toBe(EXAMPLE_EMAIL);
  });

  test("check-credentials finds a real address standing next to a masked one", () => {
    const input = `${pgUrl("***", "h1", "", "***")},${pgUrl("fakesecondpw", "h2")}`;
    expect(checkForUnmaskedCredentials(input).hasUnmaskedCredential).toBe(true);
  });
});

describe("mt#5981 — neighbouring values of every other shape", () => {
  const PAIRS: ReadonlyArray<[string, string, string]> = [
    ["pulumi-token", FAKE_PULUMI_TOKEN, `pul-${"e5f6a7b8".repeat(5)}`],
    [OPENAI_SHAPE, FAKE_OPENAI_KEY, `sk-${"y".repeat(48)}`],
    ["github-token", FAKE_GITHUB_PAT, FAKE_GITHUB_OAUTH],
    ["slack-token", FAKE_SLACK_TOKEN, `${FAKE_SLACK_TOKEN}-SECOND`],
    ["aws-access-key-id", FAKE_AWS_KEY, "AKIAQRSTUVWXYZABCDEF"],
    ["pem-private-key", FAKE_PEM_KEY, FAKE_PEM_KEY.replaceAll("Zm", "Qm")],
    ["jwt", FAKE_JWT, FAKE_JWT.replaceAll("c", "d")],
    ["bearer-token", `Bearer ${FAKE_BEARER_HEX}`, `Bearer ${FAKE_BEARER_B64}`],
    // mt#6406. Two made-up values each, joined at run time.
    ...[
      ["github-fine-grained-token", "github_pat_", "A".repeat(82), "B".repeat(82)],
      ["google-api-key", "AIza", "A".repeat(35), "B".repeat(35)],
      ["google-auth-key", "AQ.Ab8R", "A".repeat(46), "B".repeat(46)],
      ["google-oauth-access-token", "ya29.", "A".repeat(60), "B".repeat(60)],
      ["atlassian-api-token", "ATATT3", "A".repeat(186), "B".repeat(186)],
      ["gitlab-token", "glpat-", "A".repeat(20), "B".repeat(20)],
      ["bitbucket-app-password", "ATBB", "A".repeat(32), "B".repeat(32)],
      ["supabase-access-token", "sbp_", "a".repeat(40), "b".repeat(40)],
      ["supabase-secret-key", "sb_secret_", "A".repeat(31), "B".repeat(31)],
      ["notion-token", "ntn_", "1".repeat(46), "2".repeat(46)],
      ["braintrust-service-token", "bt-st-", "A".repeat(40), "B".repeat(40)],
      ["tailscale-key", "tskey-auth-", "A".repeat(50), "B".repeat(50)],
      ["telegram-bot-token", "123456789:A", "A".repeat(34), "B".repeat(34)],
      [
        "railway-token",
        "RAILWAY_TOKEN=",
        "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
        "1a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
      ],
    ].map(([shape = "", sigil = "", first = "", second = ""]): [string, string, string] => [
      shape,
      `${sigil}${first}`,
      `${sigil}${second}`,
    ]),
  ];

  test("every shape except the postgres one has a pair here", () => {
    expect([...PAIRS.map(([name]) => name), PG_SHAPE].sort()).toEqual(
      CREDENTIAL_SHAPES.map((s) => s.name).sort()
    );
  });

  for (const [shape, first, second] of PAIRS) {
    test.each(NEIGHBOUR_FORMS)(`${shape}: %s`, (_label, join) => {
      const { redactions } = scrubText(join([first, second]));
      expect(redactions.map((r) => r.shape)).toEqual([shape, shape]);
    });
  }
});

// ── mt#6224 — "sk-" inside a longer word ────────────────────────────────────
//
// The shape had nothing in front of `sk-`, and its body admits hyphens. So a hyphenated word
// with "sk-" in the middle and 20 more characters matched from its second or third letter on:
// `ask-routing-…`, `task-status-…`, `risk-…`. Measured on this repository's own text before the
// change: 261 of the shape's 285 matches had a letter or digit directly in front.
describe("mt#6224 — the sk- prefix inside a longer word", () => {
  // Made up, built by repetition: the three documented layouts that share the prefix.
  const KEYS: ReadonlyArray<[string, string]> = [
    ["sk- and 48 letters", FAKE_OPENAI_KEY],
    ["sk-proj-", `sk-proj-${"Ab1_".repeat(12)}`],
    ["sk-ant-api03-", `sk-ant-api03-${"Cd2-".repeat(20)}AA`],
  ];

  test.each([
    "see docs/architecture/hooks/ask-routing-deferral-detector.md",
    "the rule task-status-workflow-protocol applies",
    "risk-assessment-of-the-deploy-path",
    "desk-booking-system-for-the-office",
    "[ask-routing-deferral-detector](docs/architecture/hooks/ask-routing-deferral-detector.md)",
    // Written as two characters, `\n` and `\t` end in a letter. The word behind them still
    // has its own letter in front of "sk-".
    JSON.stringify("first line\ntask-status-workflow-protocol\task-routing-deferral-detector"),
    encodeURIComponent("docs/ask-routing-deferral-detector and task-status-workflow-protocol"),
    // A path written with backslashes: `\a` and `\t` look like escapes and are not.
    "docs\\hooks\\ask-routing-deferral-detector.md and C:\\repo\\task-status-workflow-protocol",
    // An equals sign followed by a word is no quoted-printable escape.
    "rule=task-status-workflow-protocol dir=desk-booking-system-for-the-office",
  ])("leaves %j as it is", (input) => {
    const { text, redactions } = scrubText(input);
    expect(text).toBe(input);
    expect(redactions).toEqual([]);
    expect(checkForUnmaskedCredentials(input).hasUnmaskedCredential).toBe(false);
  });

  // The rule itself: a letter or digit in front means "sk-" does not start the word.
  test.each(["a", "Z", "7"])("a key shape with %j directly in front is no match", (front) => {
    const input = `${front}${FAKE_OPENAI_KEY}`;
    expect(scrubText(input).redactions).toEqual([]);
  });

  // Where a key stands in real text. From "after an escaped line break" on, every front ENDS
  // in a letter or digit and still stands for a separator, so a rule that only looked at one
  // character would lose the key.
  const FRONTS: ReadonlyArray<[string, (key: string) => string]> = [
    ["at the start of the text", (k) => k],
    ["after an equals sign", (k) => `OPENAI_KEY=${k}`],
    ["in a JSON value", (k) => JSON.stringify({ apiKey: k })],
    ["after Bearer", (k) => `Authorization: Bearer ${k}`],
    ["after a hyphen", (k) => `my-${k}`],
    ["after an underscore", (k) => `KEY_${k}`],
    ["as a shell default", (k) => `\${OPENAI_API_KEY:-${k}}`],
    ["after an escaped line break", (k) => JSON.stringify(`keys:\n${k}`)],
    ["after an escaped tab", (k) => JSON.stringify(`key\t${k}`)],
    ["after a \\u escape", (k) => `{\\u0022apiKey\\u0022:\\u0022${k}\\u0022}`],
    ["in percent-encoded JSON", (k) => `payload=${encodeURIComponent(JSON.stringify({ key: k }))}`],
    ["after a terminal colour code", (k) => `\u001b[32m${k}\u001b[0m`],
    ["after a colour code written as text", (k) => JSON.stringify(`\u001b[1;32m${k}`)],
    ["after a form feed and a backspace written out", (k) => JSON.stringify(`a\f\b${k}`)],
    ["after \\v", (k) => `first\\v${k}`],
    ["after \\0", (k) => `first\\0${k}`],
    ["after \\x22", (k) => `{\\x22apiKey\\x22:\\x22${k}\\x22}`],
    ["after \\x3d", (k) => `OPENAI_KEY\\x3d${k}`],
    ["after an octal escape", (k) => `printf '\\042${k}\\042'`],
    ["after a \\U escape", (k) => `OPENAI_KEY\\U0000003d${k}`],
    [
      "in JSON percent-encoded twice",
      (k) => `next=${encodeURIComponent(encodeURIComponent(JSON.stringify({ key: k })))}`,
    ],
    ["after %u0022", (k) => `key%u003D%u0022${k}%u0022`],
    ["after a quoted-printable equals sign", (k) => `api_key=3D${k}`],
    ["after \\x1b[0m written out", (k) => `\\x1b[0m${k}`],
    ["after \\033[0m written out", (k) => `\\033[1;31m${k}`],
    ["after \\e[0m written out", (k) => `\\e[0m${k}`],
    ["after ^[[0m", (k) => `^[[32m${k}^[[0m`],
    ["after a character-set code", (k) => `\u001b(B${k}`],
  ];

  for (const [layout, key] of KEYS) {
    test.each(FRONTS)(`redacts ${layout} %s`, (_label, place) => {
      const input = place(key);
      const { text, redactions } = scrubText(input);
      expect(redactions.map((r) => r.shape)).toEqual([OPENAI_SHAPE]);
      expect(text).not.toContain(key);
      // `toContain`: the check holds every shape against the original text, so behind
      // `Bearer` the bearer shape reports the same key as well.
      expect(checkForUnmaskedCredentials(input).matchedShapes).toContain(OPENAI_SHAPE);
    });
  }

  // mem#972: check that a masked form cannot match, do not assume it.
  test.each(["sk-***", "sk-...", "sk-<redacted>", "sk-$OPENAI_API_KEY", "sk-proj-abcd...wxyz"])(
    "the masked form %j is no match",
    (masked) => {
      expect(scrubText(`OPENAI_API_KEY=${masked}`).redactions).toEqual([]);
    }
  );

  test("scrubbing the scrubbed text again changes nothing", () => {
    const once = scrubText(`OPENAI_API_KEY=${FAKE_OPENAI_KEY}`).text;
    expect(scrubText(once)).toEqual({ text: once, redactions: [] });
  });

  test("a key behind a hyphenated word on the same line is still redacted", () => {
    const input = `ask-routing-deferral-detector found ${FAKE_OPENAI_KEY}`;
    const { text, redactions } = scrubText(input);
    expect(text).toBe(
      `ask-routing-deferral-detector found [REDACTED:${OPENAI_SHAPE}:${FAKE_OPENAI_KEY.slice(0, 8)}…]`
    );
    expect(redactions).toHaveLength(1);
  });
});

/**
 * What the pre-commit secret scan reports: the matches of the rule in `.gitleaks.toml` that the
 * rule's own allowlist does not excuse. gitleaks itself is not installed in CI. Its expressions
 * have no lookaround, so JavaScript reads this one the same way. The file's general allowlist is
 * left out: gitleaks holds it against the first group of a match, here only the scheme.
 */
async function databaseScanRule() {
  type Rule = {
    id: string;
    regex: string;
    allowlists: { regexes: string[]; regexTarget: string }[];
  };
  const file = Bun.file(`${import.meta.dir}/../../../../.gitleaks.toml`);
  const config = Bun.TOML.parse(await file.text()) as { rules: Rule[] };
  const rule = config.rules.find(({ id }) => id === "database-url-credentials");
  if (!rule) throw new Error("the rule is gone from .gitleaks.toml");
  return rule;
}

async function secretScanFindings(text: string): Promise<string[]> {
  const rule = await databaseScanRule();
  const excused = rule.allowlists.flatMap((list) => list.regexes);
  return [...text.matchAll(new RegExp(rule.regex, "g"))]
    .map(([match]) => match)
    .filter((match) => !excused.some((regex) => new RegExp(regex).test(match)));
}

describe("mt#6065 — the secret scan's rule for database addresses", () => {
  test("the scrubber, scan and masked exception cover exactly the same schemes", async () => {
    const rule = await databaseScanRule();
    const shape = CREDENTIAL_SHAPES.find(({ name }) => name === PG_SHAPE);
    const schemes = DB_SCHEMES.map((scheme) => scheme.replace("+", "\\+")).join("|");
    expect(shape?.regex.source.startsWith(`(?:${schemes}):`)).toBe(true);
    expect(rule.regex.startsWith(`(${schemes})://`)).toBe(true);
    expect(rule.allowlists.map((list) => list.regexTarget)).toEqual(["match"]);
    expect(rule.allowlists.flatMap((list) => list.regexes)).toEqual([
      `^(${schemes})://\\*\\*\\*:\\*\\*\\*@`,
    ]);
    for (const scheme of DB_SCHEMES) {
      const real = dbUrl(scheme, "fakeValue");
      const hidden = dbUrl(scheme, "***", "***");
      expect(await secretScanFindings(`${hidden},${real}`)).toHaveLength(1);
      expect(await secretScanFindings(hidden)).toHaveLength(0);
    }
  });

  const masked = pgUrl("***", "h1", "", "***");

  test.each([
    ",",
    ";",
    "|",
    "&",
    "<br>",
    ">",
    "(",
    ")",
    "[",
    "]",
    "{",
    "}",
    "'",
    `"`,
    "\\",
    "`",
    " ",
  ])("reports a real address after a masked one: %j", async (separator) => {
    const real = pgUrl("fakesecondpw", EXAMPLE_HOST);
    expect(await secretScanFindings(`${masked}${separator}${real}`)).toEqual([real]);
  });

  test("reports nothing for a masked address", async () => {
    expect(await secretScanFindings(`url=${masked}/mydb`)).toEqual([]);
  });

  test("reports a real address whatever its host looks like", async () => {
    for (const host of ["[::1]:5432", "${DB_HOST}", "<db-host>", ""]) {
      expect(await secretScanFindings(pgUrl("fakepw", host, "/mydb"))).toHaveLength(1);
    }
  });
});

describe("mt#6406 — provider key shapes", () => {
  // Every value is made up and joined at run time, so no key-shaped literal sits in this file.
  const body = (length: number) => "Ab1".repeat(length).slice(0, length);
  const uuid = ["0a1b2c3d", "4e5f", "4a6b", "8c7d", "9e0f1a2b3c4d"].join("-");

  const SUPABASE_PAT = "supabase-access-token";
  const TELEGRAM = "telegram-bot-token";

  const KEYS: [string, string][] = [
    ["google-api-key", ["AI", "za", body(35)].join("")],
    ["google-auth-key", ["AQ", ".Ab8R", body(46)].join("")],
    ["google-oauth-access-token", ["ya29", body(60)].join(".")],
    ["atlassian-api-token", ["ATA", "TT3", body(186)].join("")],
    ["gitlab-token", ["glpat", body(20)].join("-")],
    ["gitlab-token", `${["glpat", body(40)].join("-")}.01${"a1b2c3d"}`],
    ["bitbucket-app-password", ["AT", "BB", body(32)].join("")],
    [SUPABASE_PAT, ["sbp", "v0", "a1b2".repeat(10)].join("_")],
    ["github-fine-grained-token", ["github", "pat", body(22), body(59)].join("_")],
    [SUPABASE_PAT, ["sbp", "a1b2".repeat(10)].join("_")],
    [SUPABASE_PAT, ["sbp", "oauth", "a1b2".repeat(10)].join("_")],
    [SUPABASE_PAT, ["sbp", `fc${body(40)}`].join("_")],
    ["supabase-secret-key", ["sb", "secret", `${body(22)}_${body(8)}`].join("_")],
    ["notion-token", ["ntn", `${"1".repeat(11)}${body(35)}`].join("_")],
    ["notion-token", ["secret", body(43)].join("_")],
    ["braintrust-service-token", ["bt", "st", body(40)].join("-")],
    [TELEGRAM, ["123456789", `AA${body(33)}`].join(":")],
  ];

  test.each(KEYS)("%s is redacted and reported", (shape, key) => {
    for (const text of [key, `KEY="${key}"`, `line\\n${key}`, `value: ${key}, next`]) {
      expect(checkForUnmaskedCredentials(text).matchedShapes).toEqual([shape]);
      const scrubbed = scrubText(text);
      expect(scrubbed.text).not.toContain(key);
      expect(scrubbed.redactions.map((hit) => hit.shape)).toEqual([shape]);
    }
  });

  test.each(KEYS)("%s does not match from inside a longer word", (_shape, key) => {
    // Digits start a Telegram token, so only a digit in front makes its number longer.
    const inside = /^\d/.test(key) ? `${"9".repeat(8)}${key}` : `over${key}`;

    expect(checkForUnmaskedCredentials(inside).matchedShapes).toEqual([]);
  });

  test("a Telegram token in an API address is redacted", () => {
    const token = ["123456789", `AA${body(33)}`].join(":");

    const { text } = scrubText(`https://api.telegram.org/bot${token}/getMe`);

    expect(text).not.toContain(token);
  });

  test("the longer GitHub installation token is caught through its JWT part", () => {
    const jwt = [`eyJ${body(20)}`, `eyJ${body(40)}`, body(43)].join(".");

    const found = checkForUnmaskedCredentials(["ghs", "123456", jwt].join("_"));

    expect(found.matchedShapes).toEqual(["jwt"]);
  });

  test.each([
    "docs/AIza-prefix.md and the word AIzaSy",
    "FAQ.About the settings, see AQ.Ab",
    "scripts/check-sbp_tokens.ts reads sbp_access_token_for_the_project",
    "a key starts with `sb_secret_` or `sb_publishable_`",
    `the sb_publishable_ key is public: ${["sb", "publishable", body(31)].join("_")}`,
    "client_secret_basic and MINSKY_secret_request_in_chat_detector_name",
    "the debt-st-atement-of-work-for-the-quarter document, cntn_ and ntn_token",
    "github_pat_ tokens are fine-grained; see github_pat_handling.md",
    `at 1700000000:Archived, sha256:${"ab12".repeat(16)}`,
  ])("ordinary text is left alone: %s", (text) => {
    expect(checkForUnmaskedCredentials(text).matchedShapes).toEqual([]);
    expect(scrubText(text).text).toBe(text);
  });

  const telegram = ["123456789", `AA${body(33)}`].join(":");
  const oldNotion = ["secret", body(43)].join("_");

  test.each([
    [TELEGRAM, telegram, `_${telegram}_`],
    [TELEGRAM, telegram, `${telegram}-next`],
    [TELEGRAM, telegram, `${telegram}next`],
    ["notion-token", oldNotion, `_${oldNotion}_`],
    ["notion-token", oldNotion, `${oldNotion}next`],
  ])("%s is redacted with text glued to it", (shape, key, text) => {
    const scrubbed = scrubText(text);

    expect(scrubbed.text).not.toContain(key);
    expect(scrubbed.redactions.map((hit) => hit.shape)).toEqual([shape]);
  });

  test.each([
    "1700000000:Archived_the_old_rows",
    `localhost:8080:A${"b".repeat(20)}`,
    "issue 123456:Add-the-follow-up-work",
    "the prefixes AQ.Ab8R, ya29., ATATT3, ATBB and glpat- named in prose",
    "glpat-<your-token> and ya29.... are placeholders",
  ])("ordinary text stays as it is: %s", (text) => {
    expect(checkForUnmaskedCredentials(text).matchedShapes).toEqual([]);
  });

  test("a Railway account token in an Authorization header is caught as a bearer token", () => {
    const found = checkForUnmaskedCredentials(`Authorization: Bearer ${uuid}`);

    expect(found.matchedShapes).toEqual(["bearer-token"]);
  });

  describe("Railway tokens, which are bare UUIDs", () => {
    test.each([
      `RAILWAY_TOKEN=${uuid}`,
      `RAILWAY_API_TOKEN="${uuid}"`,
      `export MINSKY_RAILWAY_API_TOKEN='${uuid}'`,
      `{"RAILWAY_TOKEN": "${uuid}"}`,
      `{\\"RAILWAY_TOKEN\\":\\"${uuid}\\"}`,
      `RAILWAY_TOKEN: ${uuid}`,
      `Project-Access-Token: ${uuid}`,
      `{"project-access-token": "${uuid}"}`,
      `-H 'PROJECT-ACCESS-TOKEN: ${uuid}'`,
    ])("the value after the variable or header name is redacted: %s", (text) => {
      expect(checkForUnmaskedCredentials(text).matchedShapes).toEqual(["railway-token"]);
      expect(scrubText(text).text).not.toContain(uuid);
    });

    test.each([
      uuid,
      `taskId: ${uuid}`,
      `RAILWAY_SERVICE_ID=${uuid}`,
      `RAILWAY_PROJECT_ID="${uuid}"`,
      `set RAILWAY_TOKEN first, then open service ${uuid}`,
      `RAILWAY_TOKEN_ID=${uuid}`,
      `apiToken: ${uuid}`,
      `send the Project-Access-Token header, then open ${uuid}`,
      `X-Request-Id: ${uuid}`,
    ])("an ordinary id is left alone: %s", (text) => {
      expect(checkForUnmaskedCredentials(text).matchedShapes).toEqual([]);
      expect(scrubText(text).text).toBe(text);
    });
  });
});
