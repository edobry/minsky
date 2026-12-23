/**
 * The citation a policy close carried.
 *
 * This module used to hold the policy matcher: it loaded `CLAUDE.md`, the
 * project rules and the task spec, and decided whether a statement in them
 * covered an ask, so that the router could close the ask with
 * `responder = "policy"` and nobody was asked.
 *
 * The matcher is gone. Measured over every stored policy close, no cited
 * statement granted anything: section headings, rule file headers and
 * prohibitions were cited to approve. Almost all of those rows were per-commit
 * records that are no longer filed; the rest were real questions the principal
 * never saw. A false grant removes a person from a decision that is theirs,
 * and a false route costs one interruption. The router now closes nothing by
 * itself and reads no policy file (ADR-008 §Router).
 *
 * What stays is the shape of the citation, because stored rows carry it
 * (`response.payload.citation` on asks closed with `routing_target = 'policy'`)
 * and `transports/policy-resolver.ts` and the audit event still read it.
 *
 * Do not bring a matcher back without a caller that names the action AND a
 * statement that names the authority under which it resolves.
 */

/** A specific citation from a policy source. */
export interface PolicyCitation {
  /** Which source document was cited (e.g., "CLAUDE.md", "rules/ci-policy.md"). */
  source: string;
  /** Approximate line range of the matching statement, when detectable. */
  lineRange?: [number, number];
  /** The text that triggered the coverage match. */
  quote: string;
}
