// @vitest-environment happy-dom
import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { DEFAULT_SHOW } from "../types";
import { useMapEdges } from "./useMapEdges";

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
