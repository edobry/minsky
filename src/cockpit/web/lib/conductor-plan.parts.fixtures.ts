/**
 * Invented answers of the pace read in which one part holds a value this page has never seen,
 * as a later version of the read might send it. Each is the "behind" reading with that one part
 * changed; the last changes every part but the levels. They are answers as they come over the
 * wire, so `read` is not typed as a checked reading. Every number, name and time is made up.
 */
import { fixtures } from "./conductor-plan.states.fixtures";

const { now, read } = fixtures.behind;
const UNSEEN = "a-value-not-known-yet";
const [shared, fable, fiveHour] = read.levels;
const [newest, ...olderPlans] = read.recentPlans;

const parts = {
  plan: { ...read.plan, state: UNSEEN },
  verdict: { ...read.verdict, value: UNSEEN },
  today: { ...read.today, state: UNSEEN },
  course: { ...read.course, state: UNSEEN },
  forecast: { ...read.forecast, level: UNSEEN },
  reset: { ...read.reset, state: UNSEEN },
  roster: { ...read.roster, state: UNSEEN },
  needsPrincipal: { state: "item", item: UNSEEN, ask: { known: false, reason: "no-ask" } },
  recentPlans: [{ ...newest, state: UNSEEN }, ...olderPlans],
  events: [{ type: UNSEEN, at: now }],
  endsFirst: { known: true, value: UNSEEN },
  behindPlan: { known: true, value: UNSEEN },
  series: [{ level: UNSEEN, points: [] }, ...read.series],
};
const answer = (change: Record<string, unknown>): { now: number; read: unknown } => ({
  now,
  read: { ...read, ...change },
});
const one = (part: keyof typeof parts) => answer({ [part]: parts[part] });

export const partFixtures = {
  "unseen-plan": one("plan"),
  "unseen-verdict": one("verdict"),
  // The levels keyed by their names instead of listed.
  "unseen-levels": answer({
    levels: Object.fromEntries(read.levels.map((level) => [level.level, level])),
  }),
  "unseen-level": answer({ levels: [shared, { ...fable, state: UNSEEN }, fiveHour] }),
  "unseen-today": one("today"),
  "unseen-course": one("course"),
  "unseen-forecast": one("forecast"),
  "unseen-reset": one("reset"),
  "unseen-roster": one("roster"),
  "unseen-needs": one("needsPrincipal"),
  "unseen-plans": one("recentPlans"),
  "unseen-events": one("events"),
  "unseen-ends-first": one("endsFirst"),
  "unseen-behind-plan": one("behindPlan"),
  "unseen-series": one("series"),
  "unseen-all-but-levels": answer(parts),
};
export type PartFixtureName = keyof typeof partFixtures;

/** Another state's reading as an answer, with its plan or its reset in a state never seen. */
export const withUnseenState = (
  name: keyof typeof fixtures,
  part: "plan" | "reset"
): { now: number; read: unknown } => {
  const fixture = fixtures[name];
  return {
    now: fixture.now,
    read: { ...fixture.read, [part]: { ...fixture.read[part], state: UNSEEN } },
  };
};
