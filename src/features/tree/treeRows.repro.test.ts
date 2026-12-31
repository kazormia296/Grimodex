// @vitest-environment happy-dom
import { toast } from "sonner";
import { describe, expect, it, vi } from "vitest";
import {
  collectSceneContext,
  createSceneContextSourceDeps,
} from "@/features/chat/context/sources/sceneContextSource";
import { createSceneTurnContextRequest } from "@/features/chat/context/turnContextRequest";
import {
  getAncestorFolders,
  useTreeStore,
  type TreeNodeData,
} from "./treeStore";
import { renderHook } from "@testing-library/react";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { getTreeIndex } from "./treeIndex";
import { useScenesDerivedData } from "./useScenesDerivedData";

const scene: TreeNodeData = {
  id: "s",
  projectId: "p",
  parentId: "a",
  nodeType: "scene",
  title: "場面",
  sortOrder: "a0",
  synopsis: null,
  intent: null,
  status: null,
  storyTimeOrder: null,
  storyTimeLabel: null,
  povCharacterId: null,
  locationId: null,
  charCount: 0,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

function tree(parent: string | null) {
  let reads = 0;
  // 循環しても試験自身は同期ループを続けない。返す親 ID は毎回同じ。
  const folder: TreeNodeData = {
    ...scene,
    id: "a",
    nodeType: "folder",
    title: "章",
    synopsis: " 章の概要 ",
    get parentId() {
      if (++reads > 100) throw new Error("同じ親を100回超参照");
      return parent;
    },
  };
  const nodes = [scene, folder];
  if (parent === "b") {
    nodes.push({
      ...folder,
      id: "b",
      parentId: "a",
      title: "部",
      synopsis: "部の概要",
    });
  }
  return nodes;
}

describe("作品ツリーの読取り", () => {
  const cases = [
    { parent: null, cyclic: false },
    { parent: "missing", cyclic: false },
    { parent: "a", cyclic: true },
    { parent: "b", cyclic: true },
  ];

  it.each(cases)(
    "タブからツリーに移動できる: 章の親 $parent",
    ({ parent, cyclic }) => {
      const initial = useTreeStore.getState();
      const failure = vi.spyOn(toast, "error").mockReturnValue("error");
      try {
        const nodes = tree(parent);
        useTreeStore.setState({ nodes, expandedIds: [] });
        useTreeStore.getState().revealInTree(scene.id);
        expect(useTreeStore.getState()).toMatchObject({
          pendingRevealId: scene.id,
          selectedIds: [scene.id],
          expandedIds: parent === "b" ? ["a", "b"] : ["a"],
        });
        expect(nodes[1].parentId).toBe(parent);
        expect(failure).toHaveBeenCalledTimes(cyclic ? 1 : 0);
      } finally {
        failure.mockRestore();
        useTreeStore.setState(initial, true);
      }
    },
  );

  it.each(cases)(
    "会話の準備が終了する: 章の親 $parent",
    async ({ parent, cyclic }) => {
      const request = createSceneTurnContextRequest({
        requestId: "request",
        purpose: "live",
        projectId: "p",
        sessionId: null,
        sceneId: scene.id,
        mode: "chat",
        route: null,
        budget: { contextWindow: 16_384, deliveryMode: "plain" },
        messages: [],
        outgoingUserMessage: "質問",
        mentionedSceneIds: [],
        mentionedCodexIds: [],
        inputPinnedEntryIds: [],
        excludedAutoEntryIds: [],
        sessionStableCodexIds: [],
        includeBodies: true,
        map: { enabled: false, boardId: null, activeBoardId: null },
        activeTab: null,
        settings: {
          injectBeats: false,
          chronicleEnabled: false,
          semanticRecallEnabled: false,
          episodicRecallEnabled: false,
          hybridRecallEnabled: false,
          semanticRerankerMode: "off",
          customChatInstruction: "",
        },
        trackRecallPromote: false,
        sourceSnapshot: {
          scene: { id: scene.id, title: scene.title, content: "本文" },
          project: { title: "作品", language: "ja" },
          prefetchedCodexEntries: [],
        },
      });
      const deps = createSceneContextSourceDeps({
        listTreeNodes: () => tree(parent),
      });
      const result = await collectSceneContext(request, deps);
      expect(result.promptInput).toBeDefined();
      expect(result.promptInput.chapterOutlines).toEqual([
        ...(parent === "b" ? [{ title: "部", outline: "部の概要" }] : []),
        { title: "章", outline: "章の概要" },
      ]);
      expect(result.diagnostics).toEqual(
        cyclic
          ? [
              expect.objectContaining({
                severity: "warning",
                code: "OPTIONAL_SCENE_CONTEXT_UNAVAILABLE",
              }),
            ]
          : [],
      );
    },
  );
});

describe("親の輪の打ち切り", () => {
  it("起点が輪の中にある時、祖先は輪の中の親だけを返す", () => {
    const folder = (id: string, parentId: string): TreeNodeData => ({
      ...scene,
      id,
      parentId,
      nodeType: "folder",
    });
    const ancestors = getAncestorFolders(
      [folder("a", "b"), folder("b", "a")],
      "a",
    );
    expect(ancestors.map((n) => n.id)).toEqual(["b"]);
  });
});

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
