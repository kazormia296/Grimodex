import { render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { star } from "./chatFigure.fixture";
import { ChatFigureView } from "./ChatFigureView";

const name = "長い名前".repeat(20);

function diagram(size: number, pairs: number[][]) {
  const figure = star(size);
  const edges = pairs.map(([from, to], i) => ({
    from: figure.nodes[from].key,
    to: figure.nodes[to].key,
    direction: "forward" as const,
    label: `${i}番のとても長い関係の名前`,
  }));
  const { container } = render(
    <ChatFigureView
      figure={{ ...figure, edges }}
      entries={new Map([["entry-0", { name, color: "#123456" }]])}
      registered={edges.map((_, i) => i % 2 === 0)}
      onOpenEntry={vi.fn()}
    />,
  );
  return container;
}

function center(rect: DOMRect) {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

const complete = (size: number) =>
  Array.from({ length: size }, (_, i) =>
    Array.from({ length: i }, (_, j) => [j, i]),
  ).flat();

const spokes = Array.from({ length: 39 }, (_, i) => [0, i + 1]);
const dense = complete(11);
const reverse = (pairs: number[][]) => pairs.map(([a, b]) => [b, a]);

it.each([
  { size: 1, pairs: [] },
  { size: 2, pairs: complete(2) },
  { size: 3, pairs: complete(3) },
  { size: 3, pairs: [...complete(3), ...reverse(complete(3))] },
  {
    size: 2,
    pairs: Array.from({ length: 60 }, (_, i) => [i % 2, 1 - (i % 2)]),
  },
  { size: 11, pairs: [...dense, ...reverse(dense.slice(0, 5))] },
  { size: 40, pairs: [...spokes, ...reverse(spokes.slice(0, 21))] },
])(
  "$size 項目・$pairs.length 本の箱、関係名、線の実寸と向き",
  ({ size, pairs }) => {
    const container = diagram(size, pairs);
    const svg = container.querySelector("svg")!;
    const transform = svg.getScreenCTM()!;
    const bounds = svg.getBoundingClientRect();
    const boxes = Array.from(svg.querySelectorAll("rect"), (box) =>
      box.getBoundingClientRect(),
    );
    const texts = Array.from(svg.querySelectorAll("text"), (text) =>
      text.getBoundingClientRect(),
    );
    const lines = svg.querySelectorAll<SVGPathElement>("path[stroke]");
    expect(boxes).toHaveLength(size);
    expect(lines).toHaveLength(pairs.length);
    expect(texts).toHaveLength(pairs.length);
    const items = [...boxes, ...texts];
    for (const [i, box] of items.entries()) {
      expect(box.width).toBeGreaterThan(0);
      expect(box.left).toBeGreaterThan(bounds.left);
      expect(box.right).toBeLessThan(bounds.right);
      expect(box.top).toBeGreaterThan(bounds.top);
      expect(box.bottom).toBeLessThan(bounds.bottom);
      expect(
        items
          .slice(i + 1)
          .every(
            (other) =>
              box.right < other.left ||
              other.right < box.left ||
              box.bottom < other.top ||
              other.bottom < box.top,
          ),
      ).toBe(true);
    }
    for (const [i, [from, to]] of pairs.entries()) {
      const line = lines[i];
      const length = line.getTotalLength();
      const label = center(texts[i]);
      const a = center(boxes[from]);
      const b = center(boxes[to]);
      const point = (distance: number) =>
        line.getPointAtLength(distance).matrixTransform(transform);
      const start = point(0);
      const end = point(length);
      expect(
        Math.max(Math.abs(start.x - a.x) / 75, Math.abs(start.y - a.y) / 22),
      ).toBeCloseTo(1);
      expect(
        Math.max(Math.abs(end.x - b.x) / 75, Math.abs(end.y - b.y) / 22),
      ).toBeCloseTo(1);
      expect(line.getAttribute("stroke-dasharray")).toBe(
        i % 2 === 0 ? null : "6 4",
      );
      if (pairs.length <= 3) {
        const projection =
          ((label.x - a.x) * (b.x - a.x) + (label.y - a.y) * (b.y - a.y)) /
          ((b.x - a.x) ** 2 + (b.y - a.y) ** 2);
        expect(projection).toBeGreaterThan(0);
        expect(projection).toBeLessThan(1);
      }
      const obstacles = boxes.filter((_, j) => j !== from && j !== to);
      const parallel = pairs.flatMap(([u, v], j) =>
        i !== j && ((u === from && v === to) || (u === to && v === from))
          ? [center(texts[j])]
          : [],
      );
      let nearest = Infinity;
      // 4px 間隔で測るので、箱はサンプル間の半径分広く判定する。
      for (let d = 0; d < length; d += 4) {
        const { x, y } = point(d);
        nearest = Math.min(nearest, Math.hypot(x - label.x, y - label.y));
        if (
          parallel.some(
            (other) => (x - other.x) ** 2 + (y - other.y) ** 2 <= 24 ** 2,
          )
        )
          throw new Error(`並行する別の線のラベル: ${i}`);
        if (
          obstacles.some(
            (box) =>
              x >= box.left - 2 &&
              x <= box.right + 2 &&
              y >= box.top - 2 &&
              y <= box.bottom + 2,
          )
        )
          throw new Error(`線 ${i}`);
      }
      expect(nearest).toBeLessThanOrEqual(24);
    }
    const label = container.querySelector<HTMLElement>(`[title="${name}"]`)!;
    expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
    expect(getComputedStyle(label).textOverflow).toBe("ellipsis");
    expect(label.getBoundingClientRect().width).toBeLessThan(boxes[0].width);
  },
);
