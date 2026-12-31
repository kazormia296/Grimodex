// @vitest-environment happy-dom
import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { getTreeIndex } from "./treeIndex";
import type { TreeNodeData } from "./treeStore";
import { useScenesDerivedData } from "./useScenesDerivedData";

function scenes(count: number, parentId: string | null) {
  const scene = makeNodeData({ id: "s", parentId });
  return Array.from({ length: count }, (_, i) => ({ ...scene, id: `s${i}` }));
}

function renderRows(nodes: TreeNodeData[], expandedIds: string[]) {
  const { result } = renderHook(() =>
    useScenesDerivedData({
      nodes,
      sortMode: "manual",
      charCounts: {},
      expandedIds,
      filterQuery: "",
      statusFilter: null,
      labelFilter: [],
      nodeLabels: {},
      threadFilter: [],
      nodeThreadIds: {},
    }),
  );
  return result.current;
}

describe("作品ツリーの読取り", () => {
  it.each([1_000, 140_000])(
    "部の中に %i 場面の章があっても一覧を作れる",
    (count) => {
      const nodes = scenes(count, "chapter");
      nodes.push(
        makeNodeData({ id: "chapter", nodeType: "folder", parentId: "part" }),
        makeNodeData({ id: "part", nodeType: "folder" }),
      );
      const index = getTreeIndex(nodes);
      expect(index.descendantSceneCount.get("part")).toBe(count);
      expect(index.subtreeSceneIds.get("part")).toHaveLength(count);
      expect(index.leafDescendantIds.get("part")).toHaveLength(count);

      const { childMap, flatRows } = renderRows(nodes, ["part", "chapter"]);
      expect(childMap.chapter).toHaveLength(count);
      expect(flatRows).toHaveLength(count + 2);
      expect(flatRows.at(-1)).toMatchObject({
        node: { id: `s${count - 1}` },
        depth: 2,
      });
    },
  );

  it("直下に14万場面があっても一覧を作れる", () => {
    const { childMap, flatRows } = renderRows(scenes(140_000, null), []);
    expect(childMap.root).toHaveLength(140_000);
    expect(flatRows).toHaveLength(140_000);
  });
});
