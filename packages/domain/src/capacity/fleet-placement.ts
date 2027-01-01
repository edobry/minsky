import type { WorkRoute } from "@minsky/shared/work-outlook";
import { shareOf, type Bounds, type JobCredit } from "./fleet-evidence";

/** Comparable, divisible work per hour in one interval. Each offer needs a
 * particular machine pool and may use one of its verified eligible routes.
 * These budgets are already net of commitments and ongoing exempt work. */
export interface PlacementInput {
  readonly machines: readonly { id: string; rate: number }[];
  readonly routes: readonly { route: WorkRoute; rate: number }[];
  /** Joint budgets expressed in the same units as the individual routes. */
  readonly shared?: readonly { id: string; routes: readonly WorkRoute[]; rate: number }[];
  readonly offers: readonly {
    id: string;
    machine: string;
    /** A protected offer must draw on every required slot, including its named machine. */
    slots?: readonly string[];
    rate: number;
    eligible: readonly WorkRoute[];
  }[];
}

interface Vertex {
  edges: Map<Vertex, number>;
}

const vertex = (): Vertex => ({ edges: new Map() });
const usable = (rate: number) => Number.isFinite(rate) && rate >= 0;

function link(from: Vertex, to: Vertex, rate: number) {
  from.edges.set(to, rate);
  to.edges.set(from, 0);
}

// The narrowest applicable budget comes first. Each group spends through
// its enclosing group, so all child routes compete for one allowance.
// Crossing groups have no such hierarchy. Refuse that placement instead
// of routing around an applicable cap or charging it twice.
function linkBudgets(input: PlacementInput, routes: Map<WorkRoute, Vertex>, end: Vertex) {
  const ids = new Set<string>();
  const groups = (input.shared ?? []).map((group) => ({ ...group, node: vertex() }));
  groups.sort((a, b) => a.routes.length - b.routes.length);
  for (const [index, group] of groups.entries()) {
    const members = group.routes;
    if (!group.id || ids.has(group.id) || !usable(group.rate)) return false;
    if (
      !members.length ||
      new Set(members).size !== members.length ||
      members.some((r) => !routes.has(r))
    )
      return false;
    ids.add(group.id);
    let parent: Vertex | undefined;
    for (const candidate of groups.slice(index + 1)) {
      if (!members.some((r) => candidate.routes.includes(r))) continue;
      if (!members.every((r) => candidate.routes.includes(r))) return false;
      parent ??= candidate.node;
    }
    link(group.node, parent ?? end, group.rate);
  }
  for (const { route, rate } of input.routes) {
    const node = routes.get(route);
    if (!node) return false;
    const parent = groups.find((group) => group.routes.includes(route));
    link(node, parent?.node ?? end, rate);
  }
  return true;
}

// A reverse edge lets a later constrained offer displace a flexible one
// onto another eligible route. Stop only when no augmenting path remains.
function augment(start: Vertex, end: Vertex) {
  const queue = [start];
  const previous = new Map([[start, start]]);
  for (const node of queue) {
    if (node === end) break;
    for (const [next, left] of node.edges) {
      if (left <= 0 || previous.has(next)) continue;
      previous.set(next, node);
      queue.push(next);
    }
  }
  if (!previous.has(end)) return false;
  const path: { from: Vertex; to: Vertex; left: number }[] = [];
  let amount = Infinity;
  let to = end;
  while (to !== start) {
    const from = previous.get(to);
    const left = from?.edges.get(to);
    if (!from || left === undefined) throw new Error("Incomplete assignment path");
    path.push({ from, to, left });
    amount = Math.min(amount, left);
    to = from;
  }
  for (const edge of path) {
    edge.from.edges.set(edge.to, edge.left - amount);
    const reverse = edge.to.edges.get(edge.from) ?? 0;
    edge.to.edges.set(edge.from, reverse + amount);
  }
  return true;
}

/** The witness stays private. A fractional flow permits no discrete start. */
export function placeFleetWork(input: PlacementInput) {
  return solve(input, []);
}

type OfferLimit = { id: string; route: WorkRoute; rate: Bounds };
type Limits = { rows: readonly OfferLimit[]; key: keyof Bounds };

// A window budget belongs to the account, not each offer. Pass equal limits
// through one edge. A tighter limit also spends through all looser limits
// on its route, so ordinary work and exempt work share the physical stock.
function offerEntries(routes: Map<WorkRoute, Vertex>, { rows, key }: Limits) {
  const entries = new Map<WorkRoute, Map<string, Vertex>>();
  for (const [route, node] of routes) {
    const offers = rows.filter((row) => row.route === route);
    const byId = new Map<string, Vertex>();
    let parent = node;
    let previous = Infinity;
    for (const { id, rate } of offers.sort((a, b) => b.rate[key] - a.rate[key])) {
      const cap = rate[key];
      if (!usable(cap) || byId.has(id)) return null;
      if (cap < previous) {
        const entry = vertex();
        link(entry, parent, cap);
        parent = entry;
        previous = cap;
      }
      byId.set(id, parent);
    }
    entries.set(route, byId);
  }
  return entries;
}

// Every listed pool is required. Send work from the broadest pool
// through nested pools to its offer. As with joint provider limits,
// crossing requirements cannot be represented by a single path.
function machineEntries(input: PlacementInput, start: Vertex, live: ReadonlySet<string>) {
  const pools = new Map<string, { rate: number; members: Set<string>; node: Vertex }>();
  for (const { id, rate } of input.machines) {
    if (!id || pools.has(id) || !usable(rate)) return null;
    pools.set(id, { rate, members: new Set(), node: vertex() });
  }
  for (const { id, machine, slots = [machine] } of input.offers) {
    // An inactive offer still needs valid evidence, but cannot couple two pools.
    if (!slots.includes(machine) || new Set(slots).size !== slots.length) return null;
    if (slots.some((slot) => !pools.has(slot))) return null;
    if (!live.has(id) || slots.some((slot) => pools.get(slot)?.rate === 0)) continue;
    for (const slot of slots) pools.get(slot)?.members.add(id);
  }
  const groups = [...pools.values()].filter((g) => g.members.size > 0);
  groups.sort((a, b) => a.members.size - b.members.size);
  const entries = new Map<string, Vertex>();
  for (const [index, pool] of groups.entries()) {
    const members = [...pool.members];
    let parent: Vertex | undefined;
    for (const candidate of groups.slice(index + 1)) {
      if (!members.some((id) => candidate.members.has(id))) continue;
      if (!members.every((id) => candidate.members.has(id))) return null;
      parent ??= candidate.node;
    }
    link(parent ?? start, pool.node, pool.rate);
    for (const id of members) if (!entries.has(id)) entries.set(id, pool.node);
  }
  return entries;
}

function solve(input: PlacementInput, unpriced: readonly WorkRoute[], limits?: Limits) {
  const start = vertex();
  const end = vertex();
  const routes = new Map<WorkRoute, Vertex>();
  for (const { route, rate } of input.routes) {
    if (routes.has(route) || !usable(rate)) return null;
    routes.set(route, vertex());
  }
  // A missing member still participates in validation of the full group
  // hierarchy. It has neither a priced edge nor an offer in a subtotal.
  for (const route of unpriced) {
    if (routes.has(route)) return null;
    routes.set(route, vertex());
  }
  if (!linkBudgets(input, routes, end)) return null;

  const entries = limits && offerEntries(routes, limits);
  if (entries === null) return null;
  const offers = new Map<string, Vertex>();
  const choices: { offer: string; route: WorkRoute; from: Vertex; to: Vertex }[] = [];
  for (const { id, rate, eligible } of input.offers) {
    if (!id || offers.has(id) || !usable(rate)) return null;
    const from = vertex();
    offers.set(id, from);
    for (const route of new Set(eligible)) {
      const to = entries ? entries.get(route)?.get(id) : routes.get(route);
      if (!to) return null;
      link(from, to, rate);
      choices.push({ offer: id, route, from, to });
    }
  }

  // Walk positive edges backwards before adding any machine edges.
  // This includes the offer rate, its allocation, and every provider budget.
  const reachable = new Set([end]);
  for (const node of reachable) {
    for (const prior of node.edges.keys()) {
      if ((prior.edges.get(node) ?? 0) > 0) reachable.add(prior);
    }
  }
  const live = new Set<string>();
  for (const [id, node] of offers) if (reachable.has(node)) live.add(id);
  const machines = machineEntries(input, start, live);
  if (!machines) return null;
  for (const { id, rate } of input.offers) {
    const pool = machines.get(id);
    const node = offers.get(id);
    if (pool && node) link(pool, node, rate);
  }

  while (augment(start, end)) {
    // Each pass reroutes existing flow or assigns additional work.
  }
  const assignments = choices.flatMap(({ offer, route, from, to }) => {
    const rate = to.edges.get(from) ?? 0;
    return rate > 0 ? [{ offer, route, rate }] : [];
  });
  const ceiling = assignments.reduce((total, assignment) => total + assignment.rate, 0);
  return usable(ceiling) ? { ceiling, assignments } : null;
}

/** This is one verified snapshot. Free and occupied capacity have
 * separate witnesses. Ordinary offers cannot include an active item. */
export interface PlacementSnapshot {
  /** New placements only. Existing funded work has already been deducted. */
  readonly offerLimits?: readonly OfferLimit[];
  machines: readonly { id: string; rate: number; occupied: number }[];
  offers: PlacementInput["offers"];
  active: readonly {
    id: string;
    machine: string;
    route: WorkRoute;
    eligible: readonly WorkRoute[];
    rate: { lower: number; value: number; upper: number };
  }[];
}
export type JointLimits = NonNullable<PlacementInput["shared"]>;

/** A virtual pinned offer on each route measures supply in the absence
 * of demand limits. The same network enforces nested shared allowances. */
export function jointSupply(
  roster: readonly { route: WorkRoute; rate: number | null }[],
  shared: JointLimits
) {
  const routes: { route: WorkRoute; rate: number }[] = [];
  const unpriced: WorkRoute[] = [];
  for (const { route, rate } of roster) {
    if (rate === null) unpriced.push(route);
    else routes.push({ route, rate });
  }
  if (!routes.length) return null;
  const machines = routes.map(({ route, rate }) => ({ id: route, rate }));
  const offers = routes.map(({ route, rate }) => ({
    id: route,
    machine: route,
    eligible: [route],
    rate,
  }));
  return solve({ routes, shared, machines, offers }, unpriced)?.ceiling ?? null;
}

interface Funding {
  route: WorkRoute;
  available: number;
  free: number;
  held: number;
  exempt: number;
  exemptLimit: number;
  funded: ReadonlyMap<string, JobCredit | null> | undefined;
}

function jointFunding(limits: JointLimits, budgets: Funding[]) {
  return limits.map((limit) => {
    const members = budgets.filter((b) => limit.routes.includes(b.route));
    const exempt = members.reduce((sum, b) => sum + b.exempt, 0);
    const ordinary = members.reduce((sum, b) => sum + Math.max(0, b.held - b.exempt), 0);
    return { ...limit, exempt, ordinary };
  });
}

// The named exempt amount is already in the aggregate forecast. Protect
// the rest of that forecast before counting any ordinary part of this job.
function chargeable(
  budget: Funding,
  credit: JobCredit,
  rate: number,
  key: keyof Bounds,
  groups: ReturnType<typeof jointFunding>
) {
  const covered = Math.min(rate, credit.exempt[key], budget.exemptLimit);
  const ordinary = Math.min(
    rate - covered,
    credit[key] - credit.exempt[key],
    Math.max(0, budget.held - budget.exempt)
  );
  let supported = covered + ordinary;
  for (const group of groups) {
    if (!group.routes.includes(budget.route)) continue;
    const exempt = shareOf(covered, Math.max(covered, group.exempt), group.rate);
    const extra = shareOf(ordinary, group.ordinary, group.rate - group.exempt);
    if (exempt === null || extra === null) return null;
    supported = Math.min(supported, exempt + extra);
  }
  return supported;
}

/** An unstarted reservation remains a deduction. Only actual, funded
 * placements on occupied machines can contribute to the current rate. */
export function placeSnapshot(
  snapshot: PlacementSnapshot,
  limits: JointLimits,
  budgets: Funding[],
  key: "lower" | "upper" | "value"
) {
  if (!snapshot.active || "shared" in snapshot) return null;
  const { machines, offers, active } = snapshot;
  const pending = new Set(offers.map((o) => o.id));
  const occupied = machines.map((m) => ({ id: m.id, rate: m.occupied }));
  const busy = new Map(occupied.map((m) => [m.id, m.rate]));
  const byRoute = new Map(budgets.map((b) => [b.route, b]));
  const groups = jointFunding(limits, budgets);
  const supported = (rate: Bounds) =>
    0 <= rate.lower && rate.lower <= rate.value && rate.value <= rate.upper && usable(rate.upper);
  const runningOffers: PlacementInput["offers"][number][] = [];
  for (const work of active) {
    const budget = byRoute.get(work.route);
    const credit = budget?.funded?.get(work.id);
    if (
      !work.eligible.includes(work.route) ||
      pending.has(work.id) ||
      !supported(work.rate) ||
      !budget ||
      credit === null ||
      (credit &&
        (!supported(credit) || !supported(credit.exempt) || credit.exempt[key] > credit[key]))
    )
      return null;
    const left = (busy.get(work.machine) ?? -1) - work.rate.upper;
    if (left < 0) return null;
    busy.set(work.machine, left);
    // Occupancy is real even if the work has no matching unpaid amount.
    // Keep zero-rate offers so duplicate IDs and unknown routes still fail.
    const rate = credit ? chargeable(budget, credit, work.rate[key], key, groups) : 0;
    if (rate === null) return null;
    runningOffers.push({
      id: work.id,
      rate,
      machine: work.machine,
      eligible: [work.route],
    });
  }
  const ongoing = placeFleetWork({
    machines: occupied,
    shared: limits,
    routes: budgets.map((b) => ({
      route: b.route,
      rate: Math.min(b.available, Math.max(b.exemptLimit, b.held)),
    })),
    offers: runningOffers,
  });
  if (!ongoing) return null;
  const running = (route: WorkRoute) =>
    ongoing.assignments.reduce((n, a) => n + (a.route === route ? a.rate : 0), 0);
  const routes = budgets.map((b) => ({
    route: b.route,
    rate: Math.min(b.free, Math.max(0, b.available - running(b.route))),
  }));
  const shared = limits.map((limit) => {
    const charged = budgets.reduce(
      (sum, b) =>
        limit.routes.includes(b.route) ? sum + Math.max(running(b.route), b.held, b.exempt) : sum,
      0
    );
    return { ...limit, rate: Math.max(0, limit.rate - charged) };
  });
  const plan = solve(
    { machines, offers, routes, shared },
    [],
    snapshot.offerLimits && { rows: snapshot.offerLimits, key }
  );
  return plan ? { ...plan, ongoing } : null;
}
