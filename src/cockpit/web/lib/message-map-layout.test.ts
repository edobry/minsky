import { beforeEach, afterEach, describe, expect, test } from "bun:test";
import { layoutMessageMap, COMPACT_WIDTH, MAP_HEIGHT, MAP_WIDTH } from "./message-map-layout";
import type { ConversationTraffic, TrafficLink } from "./message-network";

import { startFakeClock, stopFakeClock } from "../test-utils/fake-clock";

// The force engine starts a frame timer on construction, even when immediately stopped.
beforeEach(startFakeClock);
afterEach(stopFakeClock);

function wheel(count: number) {
  const nodes: ConversationTraffic[] = [];
  const links: TrafficLink[] = [];
  for (let i = 1; i <= count; i++) {
    const id = String(i);
    const contacts = i === 1 ? count - 1 : 1;
    nodes.push({ id, name: `Conversation ${id}`, sent: contacts, received: contacts, contacts });
    if (i > 1) {
      const receipt = {
        count: 1,
        senders: { session: 1, agent: 0, unknown: 0, uncertainAgent: 0 },
      };
      links.push({ from: "1", to: id, ...receipt }, { from: id, to: "1", ...receipt });
    }
  }
  return { nodes, links };
}

describe("layoutMessageMap", () => {
  test("leaves the strongest hub largest and keeps labels and nodes inside the board", () => {
    const network = wheel(18);
    const points = layoutMessageMap(network);

    expect(points.size).toBe(network.nodes.length);
    const hub = points.get("1");
    const spoke = points.get("2");
    if (!hub || !spoke) throw new Error("Missing hub or spoke");
    expect(hub.radius).toBeGreaterThan(spoke.radius);
    expect(hub.label?.text).toBe("Conversation 1");
    for (const point of points.values()) {
      expect(point.x - point.radius).toBeGreaterThanOrEqual(0);
      expect(point.y - point.radius).toBeGreaterThanOrEqual(0);
      expect(point.x + point.radius).toBeLessThanOrEqual(MAP_WIDTH);
      expect(point.y + point.radius).toBeLessThanOrEqual(MAP_HEIGHT);
      if (point.label) {
        expect(point.label.x - point.label.width / 2).toBeGreaterThanOrEqual(0);
        expect(point.label.x + point.label.width / 2).toBeLessThanOrEqual(MAP_WIDTH);
      }
    }
  });

  test("replaying a refresh produces the same layout without changing the graph", () => {
    const network = wheel(9);
    const first = layoutMessageMap(network);
    expect(layoutMessageMap(network)).toEqual(first);
    expect(network).toEqual(wheel(9));
  });

  test("keeps readable labels within a narrow board and out of the zoom controls", () => {
    const network = wheel(18);
    const points = layoutMessageMap(network, COMPACT_WIDTH);
    const labels = [...points.values()].flatMap((node) => (node.label ? [node.label] : []));

    expect(points.get("1")?.label?.text).toBe("Conversation 1");
    for (const label of labels) {
      const right = label.x + label.width / 2;
      expect(label.x - label.width / 2).toBeGreaterThanOrEqual(0);
      expect(right).toBeLessThanOrEqual(COMPACT_WIDTH);
      expect(right <= COMPACT_WIDTH - 60 || label.y >= 160).toBe(true);
    }
  });

  test("keeps distinct workers from appearing under the same truncated label", () => {
    const network = wheel(2);
    for (const node of network.nodes) node.name = `Implementation worker · ${node.id}`;

    const points = layoutMessageMap(network, COMPACT_WIDTH);
    const labels = Array.from(points.values(), (p) => p.label?.text);
    expect(labels).toHaveLength(2);
    expect(labels[0]).toEndWith("1");
    expect(labels[1]).toEndWith("2");
  });

  test("distinguishes a single contact from an empty or dense network", () => {
    expect(layoutMessageMap(wheel(0)).size).toBe(0);
    const pair = layoutMessageMap(wheel(2));
    const a = pair.get("1");
    const b = pair.get("2");
    if (!a || !b) throw new Error("Missing end of the pair");
    expect(a.x).toBeLessThan(b.x);
    const dense = layoutMessageMap(wheel(160));
    expect(dense.size).toBe(160);
    const labels = [...dense.values()].flatMap((node) => (node.label ? [node.label] : []));
    expect(labels.length).toBeGreaterThan(0);
    for (const [i, label] of labels.entries()) {
      for (const other of labels.slice(i + 1)) {
        const gap = Math.abs(label.x - other.x) - (label.width + other.width) / 2;
        expect(gap >= 0 || Math.abs(label.y - other.y) >= 16).toBe(true);
      }
    }
  });
});

describe("labelling dense history", () => {
  test("keeps the busiest conversations labelled, including counts when the circles shrink", () => {
    const network = wheel(136);
    for (const [i, node] of network.nodes.entries()) {
      node.name = `Codex · ${String(i).padStart(6, "0")}`;
      if (i < 8) {
        node.sent += 128 - i * 10;
        node.received += 128 - i * 10;
      }
    }
    for (const width of [MAP_WIDTH, COMPACT_WIDTH]) {
      const map = layoutMessageMap(network, width);
      const leaders = network.nodes.slice(0, width === MAP_WIDTH ? 6 : 3);
      for (const node of leaders) {
        const point = map.get(node.id);
        if (!point?.label) throw new Error("Busy conversation lost its label");
        expect(point.label.text).toContain(node.name);
        if (point.radius < 22) {
          expect(point.label.countInLabel).toBe(true);
          expect(point.label.text).toContain(`(${node.sent + node.received})`);
        } else {
          expect(point.label.countInLabel).toBe(false);
        }
      }
      const labels = [...map.values()].flatMap((p) => (p.label ? [p.label] : []));
      for (const point of map.values()) {
        const label = point.label;
        if (!label) continue;
        const dx = point.radius + label.width / 2 + 5;
        const dy = point.radius + 20 / 2 + 5;
        const displaced = Math.abs(label.x - point.x) > dx || Math.abs(label.y - point.y) > dy;
        if (displaced) expect(label.leader).toBe(true);
      }
      for (const [i, label] of labels.entries()) {
        expect(label.x - label.width / 2).toBeGreaterThanOrEqual(0);
        expect(label.x + label.width / 2).toBeLessThanOrEqual(width);
        expect(label.x + label.width / 2 <= width - 60 || label.y >= 160).toBe(true);
        for (const other of labels.slice(i + 1)) {
          const gap = Math.abs(label.x - other.x) - (label.width + other.width) / 2;
          expect(gap >= 0 || Math.abs(label.y - other.y) >= 20).toBe(true);
        }
      }
    }
  });
});
