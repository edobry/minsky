import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type SimulationNodeDatum,
} from "d3-force";
import { volume, type MessageNetwork } from "./message-network";

export const MAP_WIDTH = 840;
export const COMPACT_WIDTH = 460;
export const MAP_HEIGHT = 548;
const GUTTER = 64;
const LABEL_HEIGHT = 20;
const MAX_LABELS = 20;
const MAX_RADIUS = 43;
const MIN_RADIUS = 9;
const LABEL_LENGTH = 20;

interface Body extends SimulationNodeDatum {
  id: string;
  radius: number;
}

interface Label {
  countInLabel: boolean;
  leader: boolean;
  x: number;
  y: number;
  width: number;
  text: string;
}

export interface MapPoint {
  x: number;
  y: number;
  radius: number;
  label?: Label;
}

type Network = Pick<MessageNetwork, "nodes" | "links">;

function placeLabel(
  name: string,
  point: MapPoint,
  points: Iterable<MapPoint>,
  boardWidth: number,
  allowLeader: boolean,
  count: number
): Label | undefined {
  const title = name.replace(/ supervisor$/i, "");
  const chars = Array.from(title);
  const limit = boardWidth === COMPACT_WIDTH ? 16 : LABEL_LENGTH;
  // Preserve distinguishing suffixes. For peripheral nodes a clipped caption
  // is less useful than the full name in the adjacent directory.
  if (chars.length > limit && !allowLeader) return undefined;
  const suffix = 6;
  const namePart =
    chars.length > limit
      ? `${chars.slice(0, limit - suffix - 1).join("")}…${chars.slice(-suffix).join("")}`
      : title;
  const countInLabel = allowLeader && point.radius < 22;
  const text = countInLabel ? `${namePart} (${count})` : namePart;
  const width = Array.from(text).length * 8.6 + 12;
  const dy = point.radius + LABEL_HEIGHT / 2 + 5;
  const dx = point.radius + width / 2 + 5;
  const bounds = [...points];
  const offsets: Array<[number, number]> = [
    [0, dy],
    [0, -dy],
    [dx, 0],
    [-dx, 0],
  ];
  if (allowLeader) {
    // A dense core can leave no space beside even its busiest hub. The
    // outside gutter has room for a callout joined to the hub by a rule.
    for (const below of [point.y > MAP_HEIGHT / 2, point.y <= MAP_HEIGHT / 2]) {
      const available = boardWidth - (below ? 0 : 64);
      const slots = Math.max(1, Math.floor(available / width));
      const centers = Array.from({ length: slots }, (_, i) => ((i + 0.5) * available) / slots);
      centers.sort((a, b) => Math.abs(a - point.x) - Math.abs(b - point.x));
      for (const gap of [LABEL_HEIGHT * 2, LABEL_HEIGHT * 0.8]) {
        const edge = below ? MAP_HEIGHT - gap : gap;
        for (const center of centers) offsets.push([center - point.x, edge - point.y]);
      }
    }
  }
  for (const [ox, oy] of offsets) {
    const x = Math.min(boardWidth - width / 2, Math.max(width / 2, point.x + ox));
    const y = point.y + oy;
    if (y < LABEL_HEIGHT / 2 || y > MAP_HEIGHT - LABEL_HEIGHT / 2) continue;
    // Leave PanZoomSVG's fixed-size buttons readable at the smallest viewport.
    if (x + width / 2 > boardWidth - 64 && y < 175) continue;
    const occupied = bounds.some((other) => {
      const label = other.label;
      if (
        label &&
        Math.abs(x - label.x) < (width + label.width) / 2 &&
        Math.abs(y - label.y) < LABEL_HEIGHT
      )
        return true;
      const horizontal = Math.max(0, Math.abs(x - other.x) - width / 2);
      const vertical = Math.max(0, Math.abs(y - other.y) - LABEL_HEIGHT / 2);
      return Math.hypot(horizontal, vertical) < other.radius + 2;
    });
    if (!occupied)
      return {
        x,
        y,
        width,
        text,
        countInLabel,
        leader: Math.abs(x - point.x) > dx || Math.abs(y - point.y) > dy,
      };
  }
  return undefined;
}

// Use the existing force engine on copies. Its seeded initialization plus the
// stable ordering of the network keep identical refreshes stationary. Never
// run a simulation in the background or restart it to highlight a selection.
export function layoutMessageMap(
  { nodes, links }: Network,
  boardWidth = MAP_WIDTH
): Map<string, MapPoint> {
  const points = new Map<string, MapPoint>();
  if (nodes.length === 0) return points;

  const peak = Math.max(...nodes.map(volume));
  const bodies: Body[] = nodes.map((node) => ({
    id: node.id,
    radius: MIN_RADIUS + (MAX_RADIUS - MIN_RADIUS) * Math.sqrt(volume(node) / peak),
  }));
  const edges = links.map((link) => ({
    source: link.from,
    target: link.to,
    count: link.count,
  }));
  const simulation = forceSimulation<Body>(bodies).stop();
  const positions = simulation.nodes();
  if (nodes.length > 2) {
    simulation
      .force(
        "contacts",
        forceLink<Body, (typeof edges)[number]>(edges)
          .id((d) => d.id)
          .distance((d) => 150 / Math.sqrt(1 + Math.log(d.count)))
      )
      .force("spacing", forceCollide<Body>((d) => d.radius + 18).iterations(2))
      .force("repel", forceManyBody().strength(-430))
      .force("across", forceX().strength(0.06))
      .force("down", forceY().strength(0.13))
      .tick(80);
  }
  const xs = positions.map((d) => d.x ?? 0);
  const ys = positions.map((d) => d.y ?? 0);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  const scaleX = (boardWidth - GUTTER * 2) / Math.max(1, Math.max(...xs) - left);
  const scaleY = (MAP_HEIGHT - GUTTER * 2) / Math.max(1, Math.max(...ys) - top);
  // The simulation reserves 18 units of spacing around each circle. On a
  // compressed board use some of that space for the circles themselves.
  const shrink = Math.min(1, Math.min(scaleX, scaleY) * 1.3);

  for (const [index, body] of bodies.entries()) {
    const paired = bodies.length <= 2;
    points.set(body.id, {
      x: paired
        ? (boardWidth * (index + 1)) / (bodies.length + 1)
        : GUTTER + ((body.x ?? 0) - left) * scaleX,
      y: paired ? MAP_HEIGHT / 2 : GUTTER + ((body.y ?? 0) - top) * scaleY,
      radius: body.radius * shrink,
    });
  }
  // Give busy conversations first choice. The searchable list always retains
  // the complete names, including those with no room for an on-map label.
  for (const [rank, node] of nodes.slice(0, MAX_LABELS).entries()) {
    const point = points.get(node.id);
    if (point)
      point.label = placeLabel(
        node.name,
        point,
        points.values(),
        boardWidth,
        rank < (boardWidth === COMPACT_WIDTH ? 4 : 8),
        volume(node)
      );
  }
  return points;
}
