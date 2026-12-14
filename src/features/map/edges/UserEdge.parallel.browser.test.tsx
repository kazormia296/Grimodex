import "@xyflow/react/dist/style.css";
import { ReactFlow } from "@xyflow/react";
import { render, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { buildMapEdgesFromData } from "../boardToReactFlow";
import { DEFAULT_SHOW, type MapNodePositionRecord } from "../types";
import { bezierAt } from "./labelGeometry";
import { UserEdge } from "./UserEdge";

async function renderEdges(count: number, vertical: boolean) {
  const positions: MapNodePositionRecord[] = ["a", "b"].map((id, i) => ({
    id,
    boardId: "board",
    nodeRefType: "scene",
    treeNodeId: id,
    codexEntryId: null,
    snippetId: null,
    stickyId: null,
    aiBranchId: null,
    x: vertical ? 240 : 30 + i * 460,
    y: vertical ? 30 + i * 310 : 180,
    pinned: 0,
    zIndex: 0,
    createdAt: "",
    updatedAt: "",
  }));
  const nodes = positions.map(({ id, x, y }) => ({
    id: `scene:${id}`,
    position: { x, y },
    style: { width: 80, height: 40 },
    data: { label: id },
  }));
  const userEdges = Array.from({ length: count }, (_, i) => ({
    id: String(i),
    fromPositionId: i === 0 ? "b" : "a",
    toPositionId: i === 0 ? "a" : "b",
    forwardLabel: `L${i}`,
    style: "solid",
    color: "blue",
    direction: "none",
  }));
  const edges = buildMapEdgesFromData({
    positions,
    userEdges,
    treeNodes: [],
    codexEntries: [],
    snippetEntries: [],
    phasesByEntry: {},
    show: DEFAULT_SHOW,
  });
  const { container, getByText } = render(
    <div style={{ width: 600, height: 420 }}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        edgeTypes={{ user: UserEdge }}
        defaultViewport={{ x: 0, y: 0, zoom: 1 }}
      />
    </div>,
  );
  return waitFor(() => {
    const paths = Array.from(
      container.querySelectorAll<SVGPathElement>(".react-flow__edge-path"),
    );
    expect(paths).toHaveLength(count);
    for (const path of paths)
      expect(path.getTotalLength()).toBeGreaterThan(200);
    const labels = userEdges.map(({ forwardLabel }) =>
      getByText(forwardLabel).getBoundingClientRect(),
    );
    for (const box of labels) expect(box.width).toBeGreaterThan(0);
    return { paths, labels };
  });
}

// 弧長の 1/4 ではなく、実際の SVG の制御点から t=0.25 を求める。
function screenPoint(path: SVGPathElement, t: number) {
  const d = path.getAttribute("d")!;
  expect(d).toMatch(/^M[^C]+C/);
  const coords = d
    .slice(1)
    .split(/[, C]+/)
    .map(Number);
  const pt = (i: number) => ({ x: coords[i], y: coords[i + 1] });
  const { x, y } = bezierAt(pt(0), pt(2), pt(4), pt(6), t);
  return new DOMPoint(x, y).matrixTransform(path.getScreenCTM()!);
}

it.each([
  { count: 3, vertical: false },
  { count: 2, vertical: false },
  { count: 3, vertical: true },
])(
  "逆向きを含む $count 本を分ける (縦: $vertical)",
  async ({ count, vertical }) => {
    const { paths, labels } = await renderEdges(count, vertical);
    const centers = paths.map((path) => screenPoint(path, 0.5));
    for (let i = 0; i < count; i++) {
      for (let j = 0; j < i; j++) {
        const a = centers[i];
        const b = centers[j];
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(20);
        if (!vertical) {
          const [u, v] = [labels[i], labels[j]];
          expect(
            u.right <= v.left ||
              v.right <= u.left ||
              u.bottom <= v.top ||
              v.bottom <= u.top,
          ).toBe(true);
        }
      }
    }
    if (!vertical && count === 3) {
      for (const path of paths) {
        const { x, y } = screenPoint(path, 0.25);
        const hit = document.elementFromPoint(x, y);
        expect(hit?.closest(".react-flow__edge")).toBe(
          path.closest(".react-flow__edge"),
        );
      }
    }
  },
);
