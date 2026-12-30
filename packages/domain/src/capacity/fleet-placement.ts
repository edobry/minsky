import type { WorkRoute } from "@minsky/shared/work-outlook";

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
  const start = vertex();
  const end = vertex();
  const machines = new Map<string, Vertex>();
  const routes = new Map<WorkRoute, Vertex>();
  for (const { id, rate } of input.machines) {
    if (!id || machines.has(id) || !usable(rate)) return null;
    const node = vertex();
    machines.set(id, node);
    link(start, node, rate);
  }
  for (const { route, rate } of input.routes) {
    if (routes.has(route) || !usable(rate)) return null;
    routes.set(route, vertex());
  }
  if (!linkBudgets(input, routes, end)) return null;

  const offers = new Set<string>();
  const choices: { offer: string; route: WorkRoute; from: Vertex; to: Vertex }[] = [];
  for (const { id, machine, rate, eligible } of input.offers) {
    const pool = machines.get(machine);
    if (!id || !pool || offers.has(id) || !usable(rate)) return null;
    offers.add(id);
    const from = vertex();
    link(pool, from, rate);
    for (const route of new Set(eligible)) {
      const to = routes.get(route);
      if (!to) return null;
      link(from, to, rate);
      choices.push({ offer: id, route, from, to });
    }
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
