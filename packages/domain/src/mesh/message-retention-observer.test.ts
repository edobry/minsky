import { describe, expect, mock, test } from "bun:test";
import { observeMessageRetention } from "./message-retention-observer";

const SAMPLE = 8;
const ID = "obs-abcd1234efgh5678";
const KIND = "display-counter.v1";
const BODY = [
  "Display sample 1. Read-only check succeeded, 8 tiles visible.",
  "Display sample 2. Read-only check succeeded, 8 tiles visible.",
].join("\n");
const NOTICE = `No action. 2 display checks succeeded. Unchanged at 8 tiles. Record ${ID}.`;
const PRIVATE = "Hold the release until the reviewer confirms recovery.";

function fixture() {
  return {
    enabled: true,
    sourceVerified: true,
    body: BODY,
    observation: { kind: KIND, samples: [SAMPLE, SAMPLE] },
    reference: { id: ID, original: BODY, verifiedReadable: true },
  } as const;
}

function withBody(body: string) {
  const input = fixture();
  return { ...input, body, reference: { ...input.reference, original: body } };
}

describe("observeMessageRetention", () => {
  test("requires explicit opt-in before counting either envelope", () => {
    const counter = mock(() => 1);
    const { body, observation, sourceVerified, reference } = fixture();
    const input = { body, observation, sourceVerified, reference };

    expect(observeMessageRetention(input, counter)).toEqual({ outcome: "disabled" });
    expect(observeMessageRetention({ ...input, enabled: false }, counter)).toEqual({
      outcome: "disabled",
    });
    expect(counter).not.toHaveBeenCalled();
  });

  test("compares the exact pair once, returns only numbers and a category and leaves inputs alone", () => {
    const input = fixture();
    const before = structuredClone(input);
    const counter = mock((text: string) => (text === BODY ? 92 : 78));

    const result = observeMessageRetention(input, counter);

    expect(counter.mock.calls).toEqual([[BODY], [NOTICE]]);
    expect(result).toEqual({ outcome: "candidate", originalTokens: 92, noticeTokens: 78 });
    expect(input).toEqual(before);
  });

  test("a measured tie or increase never counts as a reduction", () => {
    for (const noticeTokens of [92, 96]) {
      const counter = (text: string) => (text === BODY ? 92 : noticeTokens);
      expect(observeMessageRetention(fixture(), counter)).toEqual({
        outcome: "noReduction",
        originalTokens: 92,
        noticeTokens,
      });
    }
  });

  test("a structured event needs independent source and readable exact original evidence", () => {
    const { body, observation, reference, enabled, sourceVerified } = fixture();
    const base = { body, observation, enabled, sourceVerified };
    const counter = mock(() => 11);
    const cases = [
      { body, observation, enabled, reference },
      { ...base, sourceVerified: false, reference },
      base,
      { ...base, reference: { ...reference, verifiedReadable: false } },
      { ...base, reference: { ...reference, original: PRIVATE } },
      ...["", "obs-abc", ID.toUpperCase(), `${ID}\n`, `${ID}${PRIVATE}`].map((id) => ({
        ...base,
        reference: { ...reference, id },
      })),
    ];

    for (const input of cases) {
      expect(observeMessageRetention(input, counter)).toEqual({ outcome: "ineligible" });
    }
    expect(counter).not.toHaveBeenCalled();
  });

  test("preserves free text, instructions, failed readings and even a one-byte mismatch", () => {
    const counter = mock(() => 11);
    for (const body of [
      PRIVATE,
      "",
      `${BODY}\n`,
      BODY.slice(1),
      BODY.replace("succeeded", "failed"),
      `${BODY}\nRelease the hold.`,
      `Verify this.\n${BODY}`,
      `${BODY} Recover and restart.`,
    ]) {
      expect(observeMessageRetention(withBody(body), counter)).toEqual({ outcome: "ineligible" });
    }
    const { enabled, body, reference, sourceVerified } = fixture();
    expect(observeMessageRetention({ enabled, body, reference, sourceVerified }, counter)).toEqual({
      outcome: "ineligible",
    });
    expect(counter).not.toHaveBeenCalled();
  });

  test("rejects a change even if body and reference agree on the new value", () => {
    const input = withBody(
      BODY.replace(
        "sample 2. Read-only check succeeded, 8",
        "sample 2. Read-only check succeeded, 9"
      )
    );
    const counter = mock(() => 11);
    const observation = { kind: KIND, samples: [SAMPLE, 9] } as const;

    expect(observeMessageRetention({ ...input, observation }, counter)).toEqual({
      outcome: "ineligible",
    });
    expect(counter).not.toHaveBeenCalled();
  });

  test("unexpected fields and invalid or sparse readings cannot be interpreted as successes", () => {
    const input = fixture();
    const counter = mock(() => 11);
    const cases = [
      { ...input, action: PRIVATE },
      { ...input, observation: { ...input.observation, success: false } },
      { ...input, reference: { ...input.reference, superseded: true } },
      ...[
        [],
        [-1, -1],
        [2.2, 2.2],
        [NaN, NaN],
        [SAMPLE],
        new Array<number>(2),
        Object.assign([SAMPLE, SAMPLE], { action: PRIVATE }),
      ].map((samples) => ({
        ...input,
        observation: { kind: input.observation.kind, samples },
      })),
    ];

    for (const entry of cases) {
      expect(observeMessageRetention(entry, counter)).toEqual({ outcome: "ineligible" });
    }
    expect(counter).not.toHaveBeenCalled();
  });

  test("does not run input accessors or recognize a different event kind", () => {
    const counter = mock(() => 11);
    const read = mock(() => {
      throw new Error(PRIVATE);
    });
    const disabled = Object.defineProperty(fixture(), "enabled", { get: read });
    const unknown = fixture();
    Object.defineProperty(unknown.observation, "kind", { value: "unrecognized" });
    const accessor = fixture();
    Object.defineProperty(accessor.observation.samples, 0, { get: read });
    const inherited = Object.create(fixture()) as ReturnType<typeof fixture>;

    expect(observeMessageRetention(disabled, counter)).toEqual({ outcome: "disabled" });
    expect(observeMessageRetention(inherited, counter)).toEqual({ outcome: "disabled" });
    for (const input of [unknown, accessor]) {
      expect(observeMessageRetention(input, counter)).toEqual({ outcome: "ineligible" });
    }
    expect(read).not.toHaveBeenCalled();
    expect(counter).not.toHaveBeenCalled();
  });

  test("rejects proxies before reflection can run their traps or throw on a revoked value", () => {
    const input = fixture();
    const counter = mock(() => 11);
    const trap = mock(() => {
      throw new Error(PRIVATE);
    });
    const revoked = Proxy.revocable(input.reference, {});
    revoked.revoke();
    const cases = [
      new Proxy(input, { getOwnPropertyDescriptor: trap }),
      { ...input, observation: new Proxy(input.observation, { ownKeys: trap }) },
      { ...input, reference: revoked.proxy },
      {
        ...input,
        observation: {
          ...input.observation,
          samples: new Proxy(input.observation.samples, { get: trap }),
        },
      },
    ];

    for (const entry of cases) {
      expect(observeMessageRetention(entry, counter)).toEqual({ outcome: "ineligible" });
    }
    expect(trap).not.toHaveBeenCalled();
    expect(counter).not.toHaveBeenCalled();
  });

  test("zero tiles are a valid reading", () => {
    const input = withBody(BODY.replaceAll("8 tiles", "0 tiles"));
    const observation = { kind: KIND, samples: [0, 0] } as const;
    const result = observeMessageRetention({ ...input, observation }, (text) => text.length);

    expect(result.outcome).toBe("candidate");
  });

  test("invalid token counts for either nonempty envelope leave the whole pair unmeasured", () => {
    for (const invalid of [null, 0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      for (const missing of [BODY, NOTICE]) {
        const result = observeMessageRetention(fixture(), (text) =>
          text === missing ? invalid : 6
        );
        expect(result).toEqual({ outcome: "unmeasured" });
      }
    }
  });

  test("does not disclose a failed estimator's input, error or partial measurement", () => {
    const result = observeMessageRetention(fixture(), (text) => {
      if (text === BODY) return 90;
      throw new Error(`${PRIVATE} ${text}`);
    });

    expect(result).toEqual({ outcome: "unmeasured" });
  });
});
