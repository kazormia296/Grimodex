// @vitest-environment happy-dom
import { renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { pendingEdgeLabelEdits } from "../mapApi";
import { DEFAULT_SHOW } from "../types";
import { requestEdgeLabelEdit, useMapEdges } from "./useMapEdges";

afterEach(() => pendingEdgeLabelEdits.clear());

it("メニューを開いた線や端点が表示から消えたら、選んでも指示を残さない", () => {
  const edges = [{ id: "user:1", source: "a", target: "b", type: "user" }];
  const nodes = [{ id: "a" }, { id: "b" }];
  requestEdgeLabelEdit(edges, nodes, "1", "forwardLabel");
  expect(pendingEdgeLabelEdits.has("1")).toBe(true);
  requestEdgeLabelEdit([], nodes, "1", "backwardLabel");
  expect(pendingEdgeLabelEdits.size).toBe(0);
  requestEdgeLabelEdit(edges, nodes.slice(1), "1", "forwardLabel");
  expect(pendingEdgeLabelEdits.size).toBe(0);
});

it("選び直すと、別の線の指示を消して新しい指示だけを置く", () => {
  const nodes = [{ id: "a" }, { id: "b" }];
  const edges = ["1", "2"].map((id) => ({
    id: `user:${id}`,
    source: "a",
    target: "b",
    type: "user",
  }));
  requestEdgeLabelEdit(edges, nodes, "1", "forwardLabel");
  requestEdgeLabelEdit(edges, nodes, "2", "forwardLabel");
  expect([...pendingEdgeLabelEdits.keys()]).toEqual(["2"]);
});

it("名前の保存用の欄を追加しても各線の組の印と bend を引き継ぐ", () => {
  const { result } = renderHook(() =>
    useMapEdges({
      positions: ["a", "b"].map((id) => ({
        id,
        boardId: "board",
        nodeRefType: "scene",
        treeNodeId: id,
        codexEntryId: null,
        snippetId: null,
        stickyId: null,
        aiBranchId: null,
        x: 0,
        y: 0,
        pinned: 0,
        zIndex: 0,
        createdAt: "",
        updatedAt: "",
      })),
      userEdges: ["1", "2"].map((id) => ({
        id,
        fromPositionId: "a",
        toPositionId: "b",
        style: "solid",
        color: "blue",
        direction: "none",
      })),
      treeNodes: [],
      codexEntries: [],
      snippetEntries: [],
      phasesByEntry: {},
      show: DEFAULT_SHOW,
      onUserEdgeLabelSave: vi.fn(),
    }),
  );
  expect(result.current.map((edge) => edge.data)).toMatchObject([
    { inParallelGroup: true, bend: -16, onLabelSave: expect.any(Function) },
    { inParallelGroup: true, bend: 16, onLabelSave: expect.any(Function) },
  ]);
});
