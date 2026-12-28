import {
  CHAT_FIGURE_LIMITS as limits,
  type ChatFigure,
} from "../../../../electron/shared/chatFigure";
import type { ForceOutput } from "../../map/layouts/forceEngine";

export const BOX_WIDTH = 150;
export const BOX_HEIGHT = 44;
interface Point {
  x: number;
  y: number;
}

interface Layout {
  width: number;
  height: number;
  points: Map<string, Point>;
}

const cache = new Map<string, Layout>();
const pending = new Map<string, Promise<Layout>>();

function fits(value: unknown, max: number): boolean {
  return (
    typeof value === "string" &&
    value.length <= max * 2 &&
    [...value].length <= max
  );
}

export function layoutKey(figure: ChatFigure): string | null {
  if (
    figure?.version !== 1 ||
    figure.kind !== "relation" ||
    !Array.isArray(figure.nodes) ||
    !Array.isArray(figure.edges) ||
    !fits(figure.title, limits.titleChars) ||
    !figure.nodes.length ||
    figure.nodes.length > limits.nodes ||
    figure.edges.length > limits.edges
  )
    return null;

  const keys = new Set<string>();
  for (const node of figure.nodes) {
    if (
      !fits(node?.key, limits.nodeKeyChars) ||
      keys.has(node.key) ||
      !fits(node.name, limits.nodeNameChars) ||
      (node.codexId !== null && typeof node.codexId !== "string")
    )
      return null;
    keys.add(node.key);
  }
  const pairs: string[][] = [];
  for (const edge of figure.edges) {
    if (
      !keys.has(edge?.from) ||
      !keys.has(edge.to) ||
      !fits(edge.label, limits.edgeLabelChars) ||
      (edge.direction !== "forward" && edge.direction !== "none")
    )
      return null;
    if (edge.from !== edge.to) pairs.push([edge.from, edge.to].sort());
  }
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  pairs.sort(([a, b], [c, d]) => compare(a, c) || compare(b, d));
  return JSON.stringify([[...keys].sort(), pairs]);
}

function fitBoxes({ positions }: ForceOutput): Layout {
  const columns = Math.ceil(Math.sqrt(positions.length));
  const rows = Math.ceil(positions.length / columns);
  const gap = 48;
  const width = columns * (BOX_WIDTH + gap);
  const height = rows * (BOX_HEIGHT + gap);
  const xs = positions.map(({ x }) => x);
  const ys = positions.map(({ y }) => y);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  const dx = Math.max(...xs) - left;
  const dy = Math.max(...ys) - top;
  const points = new Map<string, Point>();
  // 上から順に確定し、横幅が重なる箱の下に必要な間隔を確保する。
  let bottom = height;
  for (const point of positions.sort((a, b) => a.y - b.y)) {
    const x =
      width / 2 +
      (dx ? (point.x - left) / dx - 0.5 : 0) * (width - BOX_WIDTH - gap);
    let y =
      height / 2 +
      (dy ? (point.y - top) / dy - 0.5 : 0) * (height - BOX_HEIGHT - gap);
    for (const other of points.values()) {
      if (Math.abs(x - other.x) < BOX_WIDTH + gap) {
        y = Math.max(y, other.y + BOX_HEIGHT + gap);
      }
    }
    points.set(point.id, { x, y });
    bottom = Math.max(bottom, y + (BOX_HEIGHT + gap) / 2);
  }
  return { width, height: bottom, points };
}

async function calculate(key: string): Promise<Layout> {
  const [keys, pairs]: [string[], [string, string][]] = JSON.parse(key);
  const { WorkerForceLayoutEngine } =
    await import("../../map/layouts/forceEngine");
  const result = await new WorkerForceLayoutEngine().run({
    nodes: keys.map((id) => ({ id })),
    links: pairs.map(([source, target]) => ({ source, target, strength: 0.3 })),
    options: { width: 900, height: 560, iterations: 180, randomSeed: 42 },
  });
  const layout = fitBoxes(result);
  for (const key of keys) {
    const point = layout.points.get(key);
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      throw new Error("Invalid layout");
    }
  }
  cache.set(key, layout);
  if (cache.size > 128) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return layout;
}

export function cachedLayout(key: string) {
  return cache.get(key);
}

export function loadLayout(key: string): Promise<Layout> {
  const shared = pending.get(key);
  if (shared) return shared;
  const task = calculate(key).finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}

export function placeLabels(layout: Layout, edges: ChatFigure["edges"]) {
  const items: (Point & { label: string; halfWidth: number })[] = [];
  let { width, height } = layout;
  const boxes = [...layout.points.values()];
  const arrowSize = 16;
  for (const { from, to, label } of edges) {
    if (!label || from === to) continue;
    const a = layout.points.get(from)!;
    const b = layout.points.get(to)!;
    const halfWidth = [...label].length * 8 + 6;
    const x = Math.max(halfWidth, (a.x + b.x) / 2);
    let y = (a.y + b.y) / 2 - 12;
    while (
      boxes.some(
        (box) =>
          Math.abs(x - box.x) < halfWidth + BOX_WIDTH / 2 + arrowSize &&
          Math.abs(y - box.y) < BOX_HEIGHT / 2 + 12 + arrowSize,
      ) ||
      items.some(
        (item) =>
          Math.abs(x - item.x) < halfWidth + item.halfWidth &&
          Math.abs(y - item.y) < 22,
      )
    )
      y += 22;
    items.push({ x, y, label, halfWidth });
    width = Math.max(width, x + halfWidth);
    height = Math.max(height, y + 12);
  }
  return { items, width, height };
}

export function border(from: Point, to: Point): Point {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const scale =
    0.5 / Math.max(Math.abs(dx) / BOX_WIDTH, Math.abs(dy) / BOX_HEIGHT);
  return { x: from.x + dx * scale, y: from.y + dy * scale };
}
