export interface Observation {
  exit: number;
  checks: { actual: string | boolean; expected: string | boolean }[];
}

export function assess(
  before: Observation,
  after: Observation,
  referenceBefore: Observation,
  referenceAfter: Observation
) {
  const bad = referenceBefore.checks[0];
  const good = referenceAfter.checks[0];
  if (
    referenceBefore.exit !== 1 ||
    referenceAfter.exit !== 0 ||
    referenceBefore.checks.length !== 1 ||
    referenceAfter.checks.length !== 1 ||
    !bad ||
    !good ||
    bad.expected !== good.expected ||
    bad.actual === bad.expected ||
    good.actual !== good.expected
  ) {
    return "invalid reference";
  }
  const first = before.checks[0];
  if (!first) return before.exit === 0 ? "no assertion" : "execution error";
  if (before.exit === 0) return "missed";
  if (
    before.exit !== 1 ||
    before.checks.length !== 1 ||
    first.expected !== bad.expected ||
    first.actual !== bad.actual
  ) {
    return "wrong failure";
  }
  const last = after.checks[0];
  return after.exit === 0 &&
    after.checks.length === 1 &&
    last?.actual === good.actual &&
    last.expected === good.expected
    ? "caught"
    : "no recovery";
}
