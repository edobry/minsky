import { describe, expect, test } from "bun:test";
import {
  extractProvenance,
  serializeProvenance,
  parseProvenance,
  PROVENANCE_MARKER_START,
  PROVENANCE_MARKER_END,
  type ReviewProvenance,
} from "./review-provenance";
import type { ReviewToolCall } from "./output-tools";

const DOC_IMPACT_NO_UPDATE = "no-update-needed" as const;

// Tool name constants — prevents magic-string-duplication lint warnings.
const TOOL_SUBMIT_SPEC_VERIFICATION = "submit_spec_verification";
const TOOL_SUBMIT_DOCUMENTATION_IMPACT = "submit_documentation_impact";
const TOOL_SUBMIT_FINDING = "submit_finding";
const TOOL_SUBMIT_ADOPTION_SWEEP = "submit_adoption_sweep";
const TOOL_CONCLUDE_REVIEW = "conclude_review";

// Adoption-sweep classification constants.
const ADOPTION_MISSING_CONSUMERS = "Missing consumers";

describe("extractProvenance", () => {
  test("extracts spec verification entries", () => {
    const toolCalls: ReviewToolCall[] = [
      {
        name: TOOL_SUBMIT_SPEC_VERIFICATION,
        args: { criterion: "SC1: foo", status: "Met", evidence: "Found in bar.ts" },
      },
      {
        name: TOOL_SUBMIT_SPEC_VERIFICATION,
        args: { criterion: "SC2: baz", status: "Not Met", evidence: "Missing from qux.ts" },
      },
    ];

    const result = extractProvenance(toolCalls);
    expect(result.specVerification).toHaveLength(2);
    expect(result.specVerification[0]).toEqual({
      criterion: "SC1: foo",
      status: "Met",
      evidence: "Found in bar.ts",
    });
    expect(result.specVerification[1]).toEqual({
      criterion: "SC2: baz",
      status: "Not Met",
      evidence: "Missing from qux.ts",
    });
  });

  test("extracts an Unverifiable spec-verification entry WITHOUT incrementing findings.blocking (mt#3919)", () => {
    // The single highest-risk detail per mt#3919's gate (h): Unverifiable must
    // not reproduce the false-BLOCKING defect it exists to fix. extractProvenance
    // only increments `blocking` from `submit_finding` calls with severity
    // BLOCKING — a spec-verification entry, whatever its status, never does.
    const toolCalls: ReviewToolCall[] = [
      {
        name: TOOL_SUBMIT_SPEC_VERIFICATION,
        args: {
          criterion: "mt#3874's spec must be updated to the scoped name",
          status: "Unverifiable",
          evidence: "mt#3874's spec could not be fetched: status=not-found",
        },
      },
    ];

    const result = extractProvenance(toolCalls);
    expect(result.specVerification).toHaveLength(1);
    expect(result.specVerification[0]?.status).toBe("Unverifiable");
    expect(result.findings.blocking).toBe(0);
  });

  test("extracts documentation impact (uses last call)", () => {
    const toolCalls: ReviewToolCall[] = [
      {
        name: TOOL_SUBMIT_DOCUMENTATION_IMPACT,
        args: { kind: DOC_IMPACT_NO_UPDATE, evidence: "Internal refactor" },
      },
      {
        name: TOOL_SUBMIT_DOCUMENTATION_IMPACT,
        args: {
          kind: "updated-in-pr",
          evidence: "Updated docs/foo.md",
          affectedDocs: ["docs/foo.md"],
        },
      },
    ];

    const result = extractProvenance(toolCalls);
    expect(result.docImpact).toEqual({
      kind: "updated-in-pr",
      evidence: "Updated docs/foo.md",
      affectedDocs: ["docs/foo.md"],
    });
  });

  test("counts findings by severity", () => {
    const toolCalls: ReviewToolCall[] = [
      {
        name: TOOL_SUBMIT_FINDING,
        args: {
          severity: "BLOCKING",
          file: "a.ts",
          line: 1,
          summary: "Bug",
          details: "Details",
        },
      },
      {
        name: TOOL_SUBMIT_FINDING,
        args: {
          severity: "NON-BLOCKING",
          file: "b.ts",
          line: 2,
          summary: "Nit",
          details: "Details",
        },
      },
      {
        name: TOOL_SUBMIT_FINDING,
        args: {
          severity: "BLOCKING",
          file: "c.ts",
          line: 3,
          summary: "Bug2",
          details: "Details",
        },
      },
      {
        name: TOOL_SUBMIT_FINDING,
        args: {
          severity: "PRE-EXISTING",
          file: "d.ts",
          line: 4,
          summary: "Old",
          details: "Details",
        },
      },
    ];

    const result = extractProvenance(toolCalls);
    expect(result.findings.blocking).toBe(2);
    expect(result.findings.nonBlocking).toBe(2);
    expect(result.findings.synthesizedBlocking).toBe(0);
  });

  test("counts a synthesized BLOCKING finding separately (mt#2685 review R1)", () => {
    // The empty-findings recovery pass (empty-findings-recovery.ts) tags its
    // synthesized finding with SYNTHESIZED_FINDING_FILE. extractProvenance
    // must detect that sentinel and report it under findings.synthesizedBlocking
    // WITHOUT requiring a separate "was this synthesized" parameter — the pass
    // pre-pends the synthesized submit_finding into the same toolCalls array
    // real findings live in (see applyRecoveryAndCompose Step 0), so this is
    // the only signal extractProvenance has to work with.
    const toolCalls: ReviewToolCall[] = [
      {
        name: TOOL_SUBMIT_FINDING,
        args: {
          severity: "BLOCKING",
          file: "src/real.ts",
          line: 10,
          summary: "A real model-emitted finding",
          details: "Details",
        },
      },
      {
        name: TOOL_SUBMIT_FINDING,
        args: {
          severity: "BLOCKING",
          file: "(review summary)",
          line: 1,
          summary: "Reviewer concluded REQUEST_CHANGES but emitted no structured findings",
          details: "Synthesized details",
        },
      },
    ];

    const result = extractProvenance(toolCalls);
    // Total blocking count includes BOTH the real and synthesized finding —
    // this is intentional (see empty-findings-recovery.ts's module doc:
    // synthesis preserves REQUEST_CHANGES semantics for the merge gate,
    // which reads the total blocking count).
    expect(result.findings.blocking).toBe(2);
    expect(result.findings.synthesizedBlocking).toBe(1);
  });

  test("extracts conclusion", () => {
    const toolCalls: ReviewToolCall[] = [
      {
        name: TOOL_CONCLUDE_REVIEW,
        args: { event: "APPROVE", summary: "Looks good" },
      },
    ];

    const result = extractProvenance(toolCalls);
    expect(result.conclusion).toEqual({ event: "APPROVE", summary: "Looks good" });
  });

  test("returns nulls for missing tool calls", () => {
    const result = extractProvenance([]);
    expect(result.specVerification).toEqual([]);
    expect(result.docImpact).toBeNull();
    expect(result.findings).toEqual({ blocking: 0, nonBlocking: 0, synthesizedBlocking: 0 });
    expect(result.conclusion).toBeNull();
    expect(result.adoptionSweep).toBeNull();
  });

  test("ignores non-output tool calls", () => {
    const toolCalls: ReviewToolCall[] = [
      {
        name: "submit_inline_comment",
        args: { file: "a.ts", line: 1, body: "Comment" },
      },
      {
        name: "submit_thread_resolve",
        args: { threadId: "PRT_123", reason: "Fixed" },
      },
    ];

    const result = extractProvenance(toolCalls);
    expect(result.specVerification).toEqual([]);
    expect(result.docImpact).toBeNull();
    expect(result.findings).toEqual({ blocking: 0, nonBlocking: 0, synthesizedBlocking: 0 });
    expect(result.conclusion).toBeNull();
  });

  test("adoptionSweep is null when no submit_adoption_sweep calls", () => {
    const toolCalls: ReviewToolCall[] = [
      {
        name: TOOL_SUBMIT_SPEC_VERIFICATION,
        args: { criterion: "SC1", status: "Met", evidence: "OK" },
      },
    ];

    const result = extractProvenance(toolCalls);
    expect(result.adoptionSweep).toBeNull();
  });

  test("extracts single Adopted adoption sweep entry", () => {
    const toolCalls: ReviewToolCall[] = [
      {
        name: TOOL_SUBMIT_ADOPTION_SWEEP,
        args: {
          symbol: TOOL_SUBMIT_ADOPTION_SWEEP,
          kind: "mcp-tool",
          consumersFound: ["services/reviewer/src/providers.ts:276"],
          classification: "Adopted",
          notes: "Registered in OUTPUT_TOOL_NAMES.",
        },
      },
    ];

    const result = extractProvenance(toolCalls);
    expect(result.adoptionSweep).not.toBeNull();
    expect(result.adoptionSweep).toHaveLength(1);
    const entry = result.adoptionSweep?.[0];
    expect(entry?.symbol).toBe(TOOL_SUBMIT_ADOPTION_SWEEP);
    expect(entry?.kind).toBe("mcp-tool");
    expect(entry?.consumersFound).toEqual(["services/reviewer/src/providers.ts:276"]);
    expect(entry?.classification).toBe("Adopted");
    expect(entry?.notes).toBe("Registered in OUTPUT_TOOL_NAMES.");
  });

  test("extracts Missing consumers adoption sweep entry", () => {
    const toolCalls: ReviewToolCall[] = [
      {
        name: TOOL_SUBMIT_ADOPTION_SWEEP,
        args: {
          symbol: "newMcpTool",
          kind: "mcp-tool",
          consumersFound: [],
          classification: ADOPTION_MISSING_CONSUMERS,
        },
      },
    ];

    const result = extractProvenance(toolCalls);
    expect(result.adoptionSweep).not.toBeNull();
    expect(result.adoptionSweep).toHaveLength(1);
    const entry = result.adoptionSweep?.[0];
    expect(entry?.symbol).toBe("newMcpTool");
    expect(entry?.classification).toBe(ADOPTION_MISSING_CONSUMERS);
    expect(entry?.consumersFound).toEqual([]);
    expect(entry?.notes).toBeUndefined();
  });

  test("extracts multiple adoption sweep entries", () => {
    const toolCalls: ReviewToolCall[] = [
      {
        name: TOOL_SUBMIT_ADOPTION_SWEEP,
        args: {
          symbol: "toolA",
          kind: "function",
          consumersFound: ["src/a.ts:10"],
          classification: "Adopted",
        },
      },
      {
        name: TOOL_SUBMIT_ADOPTION_SWEEP,
        args: {
          symbol: "toolB",
          kind: "mcp-tool",
          consumersFound: [],
          classification: ADOPTION_MISSING_CONSUMERS,
        },
      },
    ];

    const result = extractProvenance(toolCalls);
    expect(result.adoptionSweep).not.toBeNull();
    expect(result.adoptionSweep).toHaveLength(2);
    expect(result.adoptionSweep?.[0]?.symbol).toBe("toolA");
    expect(result.adoptionSweep?.[1]?.symbol).toBe("toolB");
  });
});

describe("serializeProvenance", () => {
  const blockingDocImpact = "blocking-needs-update";
  const comment = "<!-- example -->";
  const plain: ReviewProvenance = {
    ...extractProvenance([]),
    docImpact: { kind: DOC_IMPACT_NO_UPDATE, evidence: "Internal change" },
    conclusion: { event: "APPROVE", summary: "Verified" },
  };

  function legacyRecord(value: ReviewProvenance) {
    return `${PROVENANCE_MARKER_START}${JSON.stringify(value)}${PROVENANCE_MARKER_END}`;
  }

  test("leaves plain records unchanged and reads earlier records with literal markup", () => {
    expect(serializeProvenance(plain)).toBe(legacyRecord(plain));
    const legacy = { ...plain, conclusion: { event: "APPROVE" as const, summary: "Use <em>" } };
    expect(parseProvenance(legacyRecord(legacy))).toEqual(legacy);
  });

  // mt#6613: the readers stop at the first close, including one in a quoted example.
  test("round-trips a quoted HTML comment in documentation evidence", () => {
    const value: ReviewProvenance = {
      ...plain,
      docImpact: { kind: DOC_IMPACT_NO_UPDATE, evidence: `The example says "${comment}".` },
    };

    const record = serializeProvenance(value);

    expect(parseProvenance(`Review text\n${record}`)).toEqual(value);
    expect(record.indexOf(PROVENANCE_MARKER_END)).toBe(
      record.length - PROVENANCE_MARKER_END.length
    );
  });

  test("keeps nested markers and escape sequences inside a single record", () => {
    const embedded = legacyRecord(plain);
    const escaped = String.raw`\u003c \u003e \\ "<tag>" \< \> / &`;
    const value: ReviewProvenance = {
      specVerification: [
        { criterion: `Render ${comment}`, status: "Not Met", evidence: `${escaped}\nΔ 🪶` },
      ],
      docImpact: { kind: blockingDocImpact, evidence: embedded, affectedDocs: ["<doc>"] },
      findings: { blocking: 1, nonBlocking: 0, synthesizedBlocking: 0 },
      conclusion: { event: "REQUEST_CHANGES", summary: `${embedded}\n${escaped}` },
      adoptionSweep: [
        {
          symbol: "list<T>",
          kind: "function",
          consumersFound: ["a.ts:1 <b>"],
          classification: "Adopted",
          notes: "<!--open--> <!--> <!--!> --!> -->",
        },
      ],
    };

    const record = serializeProvenance(value);

    expect(record.lastIndexOf(PROVENANCE_MARKER_START)).toBe(0);
    const json = record.slice(
      PROVENANCE_MARKER_START.length,
      record.indexOf(PROVENANCE_MARKER_END)
    );
    expect(json).not.toMatch(/<!--|--!?>/);
    expect(JSON.parse(json)).toEqual(value);
    expect(parseProvenance(record)).toEqual(value);
  });

  test("does not recover an embedded approval from a malformed outer record", () => {
    const malformed = `${PROVENANCE_MARKER_START}{"broken":${legacyRecord(plain)}}${PROVENANCE_MARKER_END}`;
    expect(parseProvenance(malformed)).toBeNull();
  });

  const limit = 65_536;
  const repeatedComments = "<!--x-->".repeat(limit / 16);
  type ReviewEvent = "APPROVE" | "REQUEST_CHANGES";
  type CapturedReview = { body: string; event: ReviewEvent };

  async function submitToFake(record: string, event: ReviewEvent, requests: CapturedReview[]) {
    // Only the body-limit tests need the GitHub client and its dependencies.
    const { submitReview } = await import("./github-client.ts");
    const octokit = {
      rest: {
        pulls: {
          createReview: async (request: CapturedReview) => {
            requests.push(request);
            return { data: { id: 1, html_url: "https://example.test/reviews/1" } };
          },
        },
      },
    } as unknown as Parameters<typeof submitReview>[0];

    await submitReview(octokit, "owner", "repo", 1, event, record);
  }

  async function submittedBody(record: string, event: ReviewEvent = "APPROVE"): Promise<string> {
    const requests: CapturedReview[] = [];
    await submitToFake(record, event, requests);

    expect(requests).toHaveLength(1);
    const [request] = requests;
    if (!request) throw new Error("Missing review");
    expect(request.event).toBe(event);
    return request.body;
  }

  test("keeps large generic types below the body limit without altering the record", async () => {
    const value: ReviewProvenance = {
      ...plain,
      specVerification: [
        { criterion: "Array<T> ".repeat(limit / 16), status: "Met", evidence: "Verified" },
      ],
    };
    const original = legacyRecord(value);

    const body = await submittedBody(serializeProvenance(value));

    expect(original.length).toBeLessThan(limit);
    expect(body).toBe(original);
    expect(parseProvenance(body)).toEqual(value);
  });

  test("preserves the verdict when escaping pushes evidence over the body limit", async () => {
    const evidence = `${comment}\n${repeatedComments}`;
    const value: ReviewProvenance = {
      ...plain,
      docImpact: { kind: DOC_IMPACT_NO_UPDATE, evidence },
    };
    const record = serializeProvenance(value);

    const body = await submittedBody(record);

    expect(legacyRecord(value).length).toBeLessThan(limit);
    expect(record.length).toBeGreaterThan(limit);
    expect(body.length).toBeLessThanOrEqual(limit);
    const parsed = parseProvenance(body);
    expect(parsed?.docImpact?.evidence).toStartWith(comment);
    expect(parsed?.docImpact?.evidence).toEndWith("…");
    expect(parsed?.conclusion).toEqual(value.conclusion);
    expect(parsed?.findings).toEqual(value.findings);
  });

  test("keeps a quoted approval inside blocking documentation through compaction", async () => {
    const approval = serializeProvenance(plain);
    const blocking: ReviewProvenance = {
      ...plain,
      docImpact: {
        kind: blockingDocImpact,
        evidence: `${approval}\n${repeatedComments}`,
        affectedDocs: ["README.md"],
      },
      findings: { blocking: 1, nonBlocking: 0, synthesizedBlocking: 0 },
      conclusion: { event: "REQUEST_CHANGES", summary: "Update the documentation" },
    };

    const record = serializeProvenance(blocking);
    const body = await submittedBody(record, "REQUEST_CHANGES");

    expect(parseProvenance(record)).toEqual(blocking);
    expect(record.length).toBeGreaterThan(limit);
    expect(body.length).toBeLessThanOrEqual(limit);
    const parsed = parseProvenance(body);
    expect(parsed?.docImpact?.evidence).toStartWith(approval);
    expect(parsed?.docImpact?.kind).toBe(blockingDocImpact);
    expect(parsed?.findings).toEqual(blocking.findings);
    expect(parsed?.conclusion).toEqual(blocking.conclusion);
  });

  test("refuses an oversized required criterion before making a submission", async () => {
    const value: ReviewProvenance = {
      ...plain,
      specVerification: [{ criterion: repeatedComments, status: "Met", evidence: "Verified" }],
    };
    const requests: CapturedReview[] = [];

    const record = serializeProvenance(value);

    expect(legacyRecord(value).length).toBeLessThan(limit);
    expect(record.length).toBeGreaterThan(limit);
    expect(parseProvenance(record)).toEqual(value);
    await expect(submitToFake(record, "APPROVE", requests)).rejects.toThrow(
      "Review cannot fit GitHub's body limit without losing required findings or metadata"
    );
    expect(requests).toHaveLength(0);
  });

  test("produces valid HTML comment with JSON", () => {
    const provenance: ReviewProvenance = {
      specVerification: [{ criterion: "SC1", status: "Met", evidence: "OK" }],
      docImpact: { kind: DOC_IMPACT_NO_UPDATE, evidence: "Internal" },
      findings: { blocking: 0, nonBlocking: 1, synthesizedBlocking: 0 },
      conclusion: { event: "APPROVE", summary: "Good" },
      adoptionSweep: null,
    };

    const result = serializeProvenance(provenance);
    expect(result).toStartWith(PROVENANCE_MARKER_START);
    expect(result).toEndWith(PROVENANCE_MARKER_END);

    const jsonStr = result.slice(
      PROVENANCE_MARKER_START.length,
      result.length - PROVENANCE_MARKER_END.length
    );
    const parsed = JSON.parse(jsonStr);
    expect(parsed.specVerification).toHaveLength(1);
    expect(parsed.conclusion.event).toBe("APPROVE");
  });
});

describe("parseProvenance", () => {
  test("parses provenance from a review body", () => {
    const provenance: ReviewProvenance = {
      specVerification: [{ criterion: "SC1", status: "Met", evidence: "OK" }],
      docImpact: { kind: DOC_IMPACT_NO_UPDATE, evidence: "Internal" },
      findings: { blocking: 0, nonBlocking: 0, synthesizedBlocking: 0 },
      conclusion: { event: "APPROVE", summary: "Good" },
      adoptionSweep: null,
    };

    const body = `## Review\n\nSome review text\n\n${serializeProvenance(provenance)}`;
    const result = parseProvenance(body);
    expect(result).not.toBeNull();
    if (!result) throw new Error("expected provenance");
    expect(result.specVerification).toHaveLength(1);
  });

  test("round-trips an Unverifiable spec-verification status (mt#3919)", () => {
    const provenance: ReviewProvenance = {
      specVerification: [
        {
          criterion: "mt#3874's spec must be updated to the scoped name",
          status: "Unverifiable",
          evidence: "mt#3874's spec could not be fetched: status=error",
        },
      ],
      docImpact: { kind: DOC_IMPACT_NO_UPDATE, evidence: "Internal" },
      findings: { blocking: 0, nonBlocking: 0, synthesizedBlocking: 0 },
      conclusion: { event: "APPROVE", summary: "Good" },
      adoptionSweep: null,
    };

    const body = `## Review\n\n${serializeProvenance(provenance)}`;
    const result = parseProvenance(body);
    expect(result).not.toBeNull();
    if (!result) throw new Error("expected provenance");
    expect(result.specVerification[0]?.status).toBe("Unverifiable");
    expect(result.docImpact?.kind).toBe(DOC_IMPACT_NO_UPDATE);
    expect(result.conclusion?.event).toBe("APPROVE");
  });

  test("returns null for body without provenance", () => {
    const result = parseProvenance("## Review\n\nJust text");
    expect(result).toBeNull();
  });

  test("returns null for malformed JSON", () => {
    const result = parseProvenance(
      `${PROVENANCE_MARKER_START}{broken json${PROVENANCE_MARKER_END}`
    );
    expect(result).toBeNull();
  });

  test("returns null for incomplete marker", () => {
    const result = parseProvenance(`${PROVENANCE_MARKER_START}{"valid": true}`);
    expect(result).toBeNull();
  });

  test("returns null for invalid schema (missing required fields)", () => {
    const result = parseProvenance(
      `${PROVENANCE_MARKER_START}{"specVerification": "not-an-array"}${PROVENANCE_MARKER_END}`
    );
    expect(result).toBeNull();
  });

  test("roundtrips correctly with null adoptionSweep (legacy)", () => {
    const original: ReviewProvenance = {
      specVerification: [
        { criterion: "SC1: test", status: "Met", evidence: "Found" },
        { criterion: "SC2: other", status: "N/A", evidence: "Not applicable" },
      ],
      docImpact: {
        kind: "updated-in-pr",
        evidence: "Updated docs",
        affectedDocs: ["docs/a.md", "docs/b.md"],
      },
      findings: { blocking: 1, nonBlocking: 3, synthesizedBlocking: 0 },
      conclusion: { event: "REQUEST_CHANGES", summary: "One blocker" },
      adoptionSweep: null,
    };

    const serialized = serializeProvenance(original);
    const parsed = parseProvenance(`Header text\n\n${serialized}`);
    expect(parsed).toEqual(original);
  });

  test("roundtrips correctly with adoptionSweep array (mt#2059)", () => {
    const original: ReviewProvenance = {
      specVerification: [{ criterion: "SC1", status: "Met", evidence: "OK" }],
      docImpact: { kind: DOC_IMPACT_NO_UPDATE, evidence: "Internal" },
      findings: { blocking: 0, nonBlocking: 0, synthesizedBlocking: 0 },
      conclusion: { event: "APPROVE", summary: "Good" },
      adoptionSweep: [
        {
          symbol: "newMcpTool",
          kind: "mcp-tool",
          consumersFound: ["src/adapters/mcp/tools.ts:99"],
          classification: "Adopted",
          notes: "Wired in tools registry.",
        },
        {
          symbol: "missingExport",
          kind: "function",
          consumersFound: [],
          classification: ADOPTION_MISSING_CONSUMERS,
        },
      ],
    };

    const serialized = serializeProvenance(original);
    const parsed = parseProvenance(`Header text\n\n${serialized}`);
    expect(parsed).toEqual(original);
    expect(parsed?.adoptionSweep).toHaveLength(2);
    expect(parsed?.adoptionSweep?.[0]?.symbol).toBe("newMcpTool");
    expect(parsed?.adoptionSweep?.[1]?.classification).toBe(ADOPTION_MISSING_CONSUMERS);
  });
});
