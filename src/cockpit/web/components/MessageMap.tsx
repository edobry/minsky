import { useEffect, useId, useMemo, useRef, useState } from "react";
import { PanZoomSVG } from "./PanZoomSVG";
import {
  layoutMessageMap,
  COMPACT_WIDTH,
  MAP_HEIGHT,
  MAP_WIDTH,
  type MapPoint,
} from "../lib/message-map-layout";
import { type ConversationTraffic, type MessageNetwork, volume } from "../lib/message-network";

const INBOUND = "oklch(var(--signal-cyan))";
const OUTBOUND = "oklch(var(--warn-amber))";
const EVEN = "oklch(var(--vsm-s4))";
const SUBTLE = "oklch(var(--muted-foreground))";
const PAPER = "oklch(var(--card))";
const INK = "oklch(var(--foreground))";

export function conversationColor(node: ConversationTraffic) {
  if (node.received === node.sent) return EVEN;
  return node.received > node.sent ? INBOUND : OUTBOUND;
}

// Curve to the right of the directed segment. Reversing it yields a separate
// arc. Trim the last leg to the target's circumference so the arrow is visible.
function arc(from: MapPoint, to: MapPoint): string {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy) || 1;
  const bend = Math.min(0.13, 44 / length);
  const cx = (from.x + to.x) / 2 - dy * bend;
  const cy = (from.y + to.y) / 2 + dx * bend;
  const offset = (to.radius + 3) / (Math.hypot(to.x - cx, to.y - cy) || 1);
  const x = to.x - (to.x - cx) * offset;
  const y = to.y - (to.y - cy) * offset;
  return `M ${from.x} ${from.y} Q ${cx} ${cy} ${x} ${y}`;
}

interface MessageMapProps {
  network: MessageNetwork;
  selected: string | undefined;
  contact: string | undefined;
  onSelect: (id: string) => void;
}

function LegendItem({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="size-2 rounded-full" style={{ backgroundColor: color }} />
      {label}
    </span>
  );
}

export function MessageMap({ network, selected, contact, onSelect }: MessageMapProps) {
  const id = useId();
  const [hover, setHover] = useState<string>();
  const frame = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(MAP_WIDTH);
  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width > 0) {
        // Keep the labels legible when the navigation rail leaves a narrow chart.
        setWidth(entry.contentRect.width < MAP_WIDTH * 0.65 ? COMPACT_WIDTH : MAP_WIDTH);
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const points = useMemo(() => layoutMessageMap(network, width), [network, width]);
  const active = selected ?? (hover && points.has(hover) ? hover : undefined);
  const neighbors = new Set<string>();
  const colors = { sent: OUTBOUND, received: INBOUND, idle: SUBTLE };

  const paths = network.links.map(({ from, to, count }) => {
    const related =
      (from === active || to === active) && (!contact || from === contact || to === contact);
    if (related) {
      neighbors.add(from);
      neighbors.add(to);
    }
    const kind = related ? (from === active ? "sent" : "received") : "idle";
    const width = 0.75 + Math.log2(count) * 0.85;
    return (
      <path
        key={JSON.stringify([from, to])}
        d={arc(points.get(from)!, points.get(to)!)}
        fill="none"
        stroke={colors[kind]}
        strokeWidth={related ? width + 1 : width}
        opacity={related ? 0.98 : active ? 0.09 : 0.5}
        markerEnd={`url(#${id}-${kind})`}
      />
    );
  });

  return (
    <div className="min-w-0">
      <div
        ref={frame}
        className="relative flex overflow-hidden"
        style={{ aspectRatio: `${width}/${MAP_HEIGHT}` }}
      >
        <PanZoomSVG
          key={width}
          boardWidth={width}
          boardHeight={MAP_HEIGHT}
          ariaLabel="Communication network"
        >
          <defs>
            {Object.entries(colors).map(([kind, fill]) => (
              <marker
                key={kind}
                id={`${id}-${kind}`}
                markerUnits="userSpaceOnUse"
                markerWidth="9"
                markerHeight="9"
                refX="8"
                refY="4.5"
                orient="auto"
              >
                <path d="M0 0 L9 4.5 L0 9 Z" fill={fill} />
              </marker>
            ))}
          </defs>
          <g pointerEvents="none">{paths}</g>
          {network.nodes.map((node) => {
            const { x, y, radius, label } = points.get(node.id)!;
            const color = conversationColor(node);
            const highlighted = node.id === active || node.id === contact;
            const dim = !!active && !highlighted && !neighbors.has(node.id);
            return (
              <g
                key={node.id}
                className="cursor-pointer"
                opacity={dim ? 0.27 : 1}
                onPointerDown={(e) => e.stopPropagation()}
                onPointerEnter={(e) => {
                  if (e.pointerType === "mouse") setHover(node.id);
                }}
                onPointerLeave={() => setHover(undefined)}
                onClick={() => onSelect(node.id)}
              >
                <title>
                  {node.name} · {node.sent} sent · {node.received} received
                </title>
                {label?.leader && (
                  <line
                    x1={x}
                    y1={y}
                    x2={label.x}
                    y2={label.y}
                    stroke={SUBTLE}
                    strokeDasharray="3 4"
                  />
                )}
                {highlighted && (
                  <circle
                    cx={x}
                    cy={y}
                    r={radius + 5}
                    fill="none"
                    stroke={INK}
                    strokeWidth="1.75"
                  />
                )}
                <circle
                  cx={x}
                  cy={y}
                  r={radius}
                  data-conversation={node.id}
                  fill={color}
                  stroke={PAPER}
                  strokeWidth="1.75"
                />
                {radius >= 15 && !label?.countInLabel && (
                  <text
                    x={x}
                    y={y}
                    textAnchor="middle"
                    dominantBaseline="central"
                    pointerEvents="none"
                    fontSize={radius >= 25 ? 18 : 13}
                    fontWeight={700}
                    fill="oklch(0.14 0 0)"
                  >
                    {volume(node)}
                  </text>
                )}
                {label && (
                  <text
                    x={label.x}
                    y={label.y}
                    textAnchor="middle"
                    dominantBaseline="central"
                    fontSize="16"
                    fontWeight={highlighted ? 650 : 500}
                    fill={INK}
                    stroke={PAPER}
                    strokeWidth="5"
                    strokeLinejoin="round"
                    paintOrder="stroke"
                  >
                    {label.text}
                  </text>
                )}
              </g>
            );
          })}
        </PanZoomSVG>
      </div>
      <div className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-foreground">
          <LegendItem color={OUTBOUND} label="More sent" />
          <LegendItem color={INBOUND} label="More received" />
          <LegendItem color={EVEN} label="Equal" />
        </div>
        <p className="mt-1">
          Larger circles show busier conversations. Thicker arrows show more messages received in
          that direction. Select a circle to highlight outgoing (amber) and incoming (cyan) arrows.
        </p>
      </div>
    </div>
  );
}
