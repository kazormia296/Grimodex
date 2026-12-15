import "@xyflow/react/dist/style.css";
import { ReactFlow } from "@xyflow/react";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { afterEach, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import { buildMapEdgesFromData } from "../boardToReactFlow";
import { requestEdgeLabelEdit, useMapEdges } from "../hooks/useMapEdges";
import { pendingEdgeLabelEdits } from "../mapApi";
import { DEFAULT_SHOW, type MapNodePositionRecord } from "../types";
import { bezierAt } from "./labelGeometry";
import { UserEdge } from "./UserEdge";

const layouts = {
  横: { x: 30, y: 180, dx: 460, dy: 0 },
  縦: { x: 240, y: 30, dx: 0, dy: 310 },
  短い横: { x: 30, y: 180, dx: 240, dy: 0 }, // 節点の幅 80px を除くと 160px
  斜め: { x: 30, y: 30, dx: 300, dy: 300 },
};
const edgeTypes = { user: UserEdge };

afterEach(() => pendingEdgeLabelEdits.clear());

function edgeFixture(
  ids: number[],
  layout: keyof typeof layouts | { dx: number; dy: number },
  named: boolean,
) {
  const { x, y, dx, dy } =
    typeof layout === "string"
      ? layouts[layout]
      : { x: 140, y: 130, ...layout };
  const style =
    typeof layout === "string"
      ? { width: 80, height: 40 }
      : { width: 160, height: 80 };
  const positions: MapNodePositionRecord[] = ["a", "b"].map((id, i) => ({
    id,
    boardId: "board",
    nodeRefType: "scene",
    treeNodeId: id,
    codexEntryId: null,
    snippetId: null,
    stickyId: null,
    aiBranchId: null,
    x: x + i * dx,
    y: y + i * dy,
    pinned: 0,
    zIndex: 0,
    createdAt: "",
    updatedAt: "",
  }));
  const nodes = positions.map(({ id, x, y }) => ({
    id: `scene:${id}`,
    position: { x, y },
    style,
    data: { label: id },
  }));
  const userEdges = ids.map((id) => ({
    id: String(id),
    fromPositionId: id === 0 ? "b" : "a",
    toPositionId: id === 0 ? "a" : "b",
    forwardLabel: named ? `L${id}` : null,
    style: "solid",
    color: "blue",
    direction: "none",
  }));
  const input = {
    positions,
    treeNodes: [],
    codexEntries: [],
    snippetEntries: [],
    phasesByEntry: {},
    show: DEFAULT_SHOW,
  };
  return { nodes, userEdges, input };
}

async function renderEdges(
  ids: number[],
  layout: keyof typeof layouts,
  named = true,
) {
  const { nodes, userEdges, input } = edgeFixture(ids, layout, named);
  const edges = buildMapEdgesFromData({ ...input, userEdges });
  const board = (rows = edges) => (
    <div style={{ width: 600, height: 420 }}>
      <ReactFlow
        nodes={nodes}
        edges={rows}
        edgeTypes={edgeTypes}
        defaultViewport={{ x: 0, y: 0, zoom: 1 }}
      />
    </div>
  );
  const view = render(board());
  const { container, getByText } = view;
  return waitFor(() => {
    const paths = Array.from(
      container.querySelectorAll<SVGPathElement>(".react-flow__edge-path"),
    );
    expect(paths).toHaveLength(ids.length);
    for (const path of paths) {
      if (layout === "短い横") {
        const start = path.getPointAtLength(0);
        const end = path.getPointAtLength(path.getTotalLength());
        expect(Math.abs(end.x - start.x)).toBeCloseTo(160);
      } else expect(path.getTotalLength()).toBeGreaterThan(200);
    }
    const names = named ? ids.map((id) => getByText(`L${id}`)) : [];
    const labels = names.map((name) => name.getBoundingClientRect());
    for (const box of labels) expect(box.width).toBeGreaterThan(0);
    const layer = container.querySelector(".react-flow__edgelabel-renderer")!;
    return { paths, labels, names, layer, edges, board, view };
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

function expectSeparate(u: DOMRect, v: DOMRect) {
  expect(
    u.right <= v.left ||
      v.right <= u.left ||
      u.bottom <= v.top ||
      v.bottom <= u.top,
  ).toBe(true);
}

for (const layout of ["横", "縦", "短い横"] as const) {
  it.each([2, 3])(
    `${layout}: 名前のない %i 本はホバー前後とも各線を直接押せる`,
    async (count) => {
      const ids = [0, 1, 2].slice(0, count);
      const { paths, layer, view } = await renderEdges(ids, layout, false);
      const board = view.container.firstElementChild!;
      const { left, top } = board.getBoundingClientRect();
      for (const path of paths) {
        for (const t of [0.25, 0.5]) {
          const { x, y } = screenPoint(path, t);
          const check = () => {
            expect(layer.childElementCount).toBe(0);
            const hit = document.elementFromPoint(x, y);
            expect(hit?.closest(".react-flow__edge")).toBe(
              path.closest(".react-flow__edge"),
            );
          };
          check();
          await userEvent.hover(board, {
            position: { x: x - left, y: y - top },
          });
          check();
        }
      }
    },
  );
}

it("斜めの表だけの 3 本は入力順が id 順と違っても各名前の中心を押せる", async () => {
  const { names, labels, layer } = await renderEdges([2, 0, 1], "斜め");
  expect(layer.childElementCount).toBe(3);
  for (const [i, box] of labels.entries()) {
    const hit = document.elementFromPoint(
      box.left + box.width / 2,
      box.top + box.height / 2,
    );
    expect(hit).toBe(names[i]);
  }
});

it.each(["backwardLabel", "forwardLabel"] as const)(
  "空の中央の線で %s の編集指示が消えても入力を保ち、空で閉じると何も残さない",
  async (field) => {
    const { view, board, edges, layer } = await renderEdges(
      [0, 1, 2],
      "横",
      false,
    );
    const editRequest = { field };
    pendingEdgeLabelEdits.set("1", editRequest);
    try {
      const editing = edges.map((edge) =>
        edge.id === "user:1"
          ? { ...edge, data: { ...edge.data, editRequest } }
          : edge,
      );
      view.rerender(board(editing));
      const input = await view.findByRole("textbox");
      expect(pendingEdgeLabelEdits.has("1")).toBe(false);
      fireEvent.change(input, { target: { value: "仮" } });
      view.rerender(board());
      expect(view.getByRole("textbox")).toBe(input);
      expect(input).toHaveValue("仮");
      fireEvent.change(input, { target: { value: "" } });
      fireEvent.keyDown(input, {
        key: field === "forwardLabel" ? "Enter" : "Escape",
      });
      await waitFor(() => expect(layer.childElementCount).toBe(0));
    } finally {
      pendingEdgeLabelEdits.delete("1");
    }
  },
);

async function renderEditBoard(
  count: number,
  fixture = edgeFixture([1, 2], "横", false),
) {
  const { nodes, userEdges: rows, input } = fixture;
  const contextIds: string[] = [];
  function Board() {
    const [userEdges, setUserEdges] = useState(rows.slice(0, count));
    const edges = useMapEdges({ ...input, userEdges });
    const onEditLabel = (field: "forwardLabel" | "backwardLabel") => {
      const id = contextIds.at(-1)?.slice("user:".length) ?? "1";
      if (requestEdgeLabelEdit(edges, nodes, id, field)) {
        setUserEdges((prev) => [...prev]);
      }
    };
    return (
      <div style={{ width: 600, height: 420 }}>
        <button onClick={() => onEditLabel("forwardLabel")}>表</button>
        <button onClick={() => onEditLabel("backwardLabel")}>裏</button>
        <button onClick={() => setUserEdges(rows)}>追加</button>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          edgeTypes={edgeTypes}
          onEdgeContextMenu={(event, edge) => {
            event.preventDefault();
            contextIds.push(edge.id);
          }}
        />
      </div>
    );
  }
  const view = render(
    <StrictMode>
      <Board />
    </StrictMode>,
  );
  const paths = () =>
    view.container.querySelectorAll<SVGPathElement>(".react-flow__edge-path");
  await waitFor(() => expect(paths()).toHaveLength(count));
  const board = view.container.firstElementChild!;
  async function rightClick(path: SVGPathElement) {
    const { left, top } = board.getBoundingClientRect();
    const { x, y } = clickablePoint(path);
    const before = contextIds.length;
    await userEvent.click(board, {
      button: "right",
      position: { x: x - left, y: y - top },
    });
    expect(contextIds.slice(before)).toEqual([path.id]);
    const layer = board.querySelector(".react-flow__edgelabel-renderer")!;
    expect(layer.childElementCount).toBe(0);
  }
  return { ...view, paths, rightClick };
}

it.each(["表", "裏"])(
  "分けた線の%sを Esc・空の Enter 後に続けて開ける",
  async (side) => {
    const view = await renderEditBoard(2);
    for (const key of ["Escape", "Enter", "Escape"]) {
      fireEvent.click(view.getByText(side));
      const input = await view.findByRole("textbox");
      expect(input).toHaveFocus();
      expect(pendingEdgeLabelEdits.size).toBe(0);
      fireEvent.keyDown(input, { key });
      await waitFor(() => expect(view.queryByRole("textbox")).toBeNull());
    }
  },
);

it("無名の単独線で裏を選んでも、2 本目の追加時に編集を始めない", async () => {
  const view = await renderEditBoard(1);
  fireEvent.click(view.getByText("裏"));
  expect(view.queryByRole("textbox")).toBeNull();
  expect.soft(pendingEdgeLabelEdits.size).toBe(0);
  fireEvent.click(view.getByText("追加"));
  await waitFor(() => expect(view.paths()).toHaveLength(2));
  expect(view.queryByRole("textbox")).toBeNull();
});

it("表に名前のある単独線は裏の入力欄が開く", async () => {
  const view = await renderEditBoard(1, edgeFixture([1, 2], "横", true));
  fireEvent.click(view.getByText("裏"));
  expect(await view.findByRole("textbox")).toHaveValue("");
  expect(view.getByText("L1")).toBeVisible();
  expect(pendingEdgeLabelEdits.size).toBe(0);
});

// 弧長を 1px ずつ調べ、連続して 8px 押せる区間の中央を使う。
function clickablePoint(path: SVGPathElement) {
  const edge = path.closest(".react-flow__edge")!;
  const matrix = path.getScreenCTM()!;
  const point = (s: number) => path.getPointAtLength(s).matrixTransform(matrix);
  const length = path.getTotalLength();
  let hits = 0;
  for (let s = 0; s <= length; s++) {
    const { x, y } = point(s);
    const hit = document.elementFromPoint(x, y)?.closest(".react-flow__edge");
    hits = hit === edge ? hits + 1 : 0;
    if (hits === 9) return point(s - 4);
  }
  throw new Error(`${path.id}: 連続して押せる区間なし (長さ ${length})`);
}

for (const [direction, ids] of [
  ["同方向", [1, 2, 3]],
  ["逆方向を含む", [0, 1, 2]],
] as const) {
  it.each([
    { dx: 160, dy: 0, count: 2 },
    { dx: 160, dy: 0, count: 3 },
    { dx: 0, dy: 80, count: 2 },
    { dx: 0, dy: 80, count: 3 },
    { dx: 160, dy: 32, count: 2 },
    { dx: 160, dy: 32, count: 3 },
    { dx: 164, dy: 0, count: 3 },
  ])(
    `${direction}: $count 本をそれぞれ右クリックできる ($dx, $dy)`,
    async ({ dx, dy, count }) => {
      const fixture = edgeFixture(ids.slice(0, count), { dx, dy }, false);
      const view = await renderEditBoard(count, fixture);
      for (const path of view.paths()) await view.rightClick(path);
    },
  );
}

it.each(["表", "裏"])(
  "接した節点の間で右クリックした線の%sを画面内で編集できる",
  async (side) => {
    const fixture = edgeFixture([0, 1, 2], { dx: 160, dy: 0 }, false);
    const view = await renderEditBoard(3, fixture);
    await view.rightClick(view.paths()[2]);
    fireEvent.click(view.getByText(side));
    const input = await view.findByRole("textbox");
    expect(input).toHaveFocus();
    const box = input.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(window.innerWidth);
    expect(box.bottom).toBeLessThanOrEqual(window.innerHeight);
  },
);

it.each([
  {
    gap: 48,
    ids: [0, 1, 2],
    paths: [
      "M348,170 C324,127.33333333333334 324,127.33333333333334 300,170",
      "M300,170 C324,170 324,170 348,170",
      "M300,170 C324,212.66666666666666 324,212.66666666666666 348,170",
    ],
  },
  {
    gap: 24,
    ids: [0, 1, 2],
    paths: [
      "M324,170 C312,127.33333333333334 312,127.33333333333334 300,170",
      "M300,170 C312,170 312,170 324,170",
      "M300,170 C312,212.66666666666666 312,212.66666666666666 324,170",
    ],
  },
  { gap: 48, ids: [1], paths: ["M300,170 C324,170 324,170 348,170"] },
  { gap: 0, ids: [1], paths: ["M300,170 C300,170 300,170 300,170"] },
])(
  "隙間 $gap px の線 $ids は節点の辺を端点に保つ",
  async ({ gap, ids, paths }) => {
    const fixture = edgeFixture(ids, { dx: 160 + gap, dy: 0 }, false);
    const view = await renderEditBoard(ids.length, fixture);
    expect(Array.from(view.paths(), (p) => p.getAttribute("d"))).toEqual(paths);
  },
);

it("節点の中心が一致しても各線の座標に NaN が出ない", async () => {
  const fixture = edgeFixture([0, 1, 2], { dx: 0, dy: 0 }, false);
  const view = await renderEditBoard(3, fixture);
  for (const path of view.paths()) {
    expect(path.getAttribute("d")).not.toContain("NaN");
  }
});

it("単独の線は中央に乗せると＋ラベルが出る", async () => {
  const { paths, view, layer } = await renderEdges([1], "横", false);
  const { x, y } = screenPoint(paths[0], 0.5);
  const hit = document.elementFromPoint(x, y)!;
  expect(layer.contains(hit)).toBe(true);
  expect(layer.querySelector("button")).toBeNull();
  await act(() => userEvent.hover(hit));
  expect(await view.findByRole("button", { name: "＋ラベル" })).toBeVisible();
});

it.each([
  { count: 3, layout: "横" },
  { count: 2, layout: "横" },
  { count: 3, layout: "縦" },
  { count: 2, layout: "縦" },
] as const)(
  "逆向きを含む $count 本を分ける ($layout)",
  async ({ count, layout }) => {
    const ids = [0, 1, 2].slice(0, count);
    const { paths, labels, edges, layer } = await renderEdges(ids, layout);
    expect(layer.childElementCount).toBe(count);
    expect(edges.map((e) => e.data?.bend)).toEqual(
      count === 2 ? [16, 16] : [32, undefined, 32],
    );
    const centers = paths.map((path) => screenPoint(path, 0.5));
    for (let i = 0; i < count; i++) {
      for (let j = 0; j < i; j++) {
        const a = centers[i];
        const b = centers[j];
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(20);
        expectSeparate(labels[i], labels[j]);
      }
    }
    if (layout === "横" && count === 3) {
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
