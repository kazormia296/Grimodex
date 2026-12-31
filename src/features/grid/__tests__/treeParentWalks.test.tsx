// @vitest-environment happy-dom
import { render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { computeBreadcrumbPath } from "@/features/editor/Breadcrumb";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { GridColumn } from "../GridColumn";
import { GridContainerSelector } from "../GridContainerSelector";
import { useGridStore } from "../gridStore";

vi.mock("../GridVirtualList", () => ({
  GridVirtualList: ({
    items,
    renderItem,
  }: {
    items: unknown[];
    renderItem: (item: unknown) => React.ReactNode;
  }) => items.map(renderItem),
}));

// 同期ループはテストのタイムアウトでは止まらないので、読取りに上限を置く。
function boundedRead<T>(value: T) {
  let reads = 0;
  return () => {
    if (++reads > 100) {
      reads = 0;
      throw new Error("親のたどりが終了しません");
    }
    return value;
  };
}

function folder(id: string, parentId: string | null): TreeNodeData {
  const readParent = boundedRead(parentId);
  return {
    id,
    get parentId() {
      return readParent();
    },
    projectId: "p",
    nodeType: "folder",
    title: id,
    sortOrder: "a0",
    synopsis: null,
    intent: null,
    status: null,
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
    createdAt: "",
    updatedAt: "",
  };
}

function cycle() {
  return { a: folder("a", "b"), b: folder("b", "a") };
}

afterEach(() => {
  useTreeStore.setState(useTreeStore.getInitialState(), true);
});

it("Breadcrumb は循環する親を一度ずつシーンの前に並べる", () => {
  const scene: TreeNodeData = { ...folder("scene", "a"), nodeType: "scene" };
  const path = computeBreadcrumbPath("scene", { ...cycle(), scene });
  expect(path.map((node) => node.id)).toEqual(["b", "a", "scene"]);
});

it("GridContainerSelector は循環しても選択中のフォルダを末尾に一度だけ表示する", () => {
  useTreeStore.setState({ nodes: Object.values(cycle()) });
  const { container } = render(
    <GridContainerSelector containerId="a" projectId="p" onSelect={vi.fn()} />,
  );
  expect(container.textContent).toBe("ba");
});

it("revealInTree は循環しても近い親から展開し、指定した項目を選択する", () => {
  const note: TreeNodeData = { ...folder("note", "a"), nodeType: "note" };
  useTreeStore.setState({
    nodes: [folder("target", "note"), note, ...Object.values(cycle())],
    expandedIds: ["other"],
  });
  useTreeStore.getState().revealInTree("target");
  expect(useTreeStore.getState()).toMatchObject({
    expandedIds: ["other", "a", "b"],
    pendingRevealId: "target",
    selectedIds: ["target"],
  });
});

it("revealInTree は循環の中の項目から始めても、起点自身を展開しない", () => {
  useTreeStore.setState({ nodes: Object.values(cycle()), expandedIds: [] });
  useTreeStore.getState().revealInTree("a");
  expect(useTreeStore.getState()).toMatchObject({
    expandedIds: ["b"],
    pendingRevealId: "a",
    selectedIds: ["a"],
  });
});

it("revealInTree は循環しない親の鎖を近い順に展開する", () => {
  useTreeStore.setState({
    nodes: [
      folder("target", "p2"),
      folder("p2", "p1"),
      folder("p1", "top"),
      folder("top", null),
    ],
    expandedIds: ["other"],
  });
  useTreeStore.getState().revealInTree("target");
  expect(useTreeStore.getState().expandedIds).toEqual([
    "other",
    "p2",
    "p1",
    "top",
  ]);
});

it("GridColumn は列の外で循環する親からは移動量を引き継がない", () => {
  // 親の対応表を作った後、ループ内で読み取るのは列の ID。
  const column = folder("column", null);
  Object.defineProperty(column, "id", { get: boundedRead(column.id) });
  const nodes = [
    ...Object.values(cycle()),
    folder("x", "column"),
    folder("y", "x"),
  ];
  const { container } = render(
    <GridColumn
      folder={column}
      descendants={nodes.map((node) => ({ node, depth: 1 }))}
      display={{ ...useGridStore.getState().display, showLabelBar: false }}
      visibility={new Map()}
      axisLockOffsets={new Map([["x", 42]])}
    />,
  );
  const offset = (id: string) =>
    container.querySelector<HTMLElement>(`[data-grid-folder-id="${id}"]`)?.style
      .transform;
  expect(offset("a")).toBe("");
  expect(offset("b")).toBe("");
  expect(offset("y")).toBe("translateY(42px)");
});
