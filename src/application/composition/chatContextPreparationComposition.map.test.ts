import { beforeEach, describe, expect, it, vi } from "vitest";
import { computeParentFrameBboxes } from "@/features/map/correlationBoard";
import { loadMapBoardMarkdown } from "./chatContextPreparationComposition";

const board = vi.hoisted(() => ({
  frames: vi.fn(),
  positions: vi.fn(),
  edges: vi.fn(),
}));
vi.mock("@/features/map/mapApi", async (original) => ({
  ...(await original()),
  getMapBoard: async () => ({ projectId: "p", title: "図" }),
  listFrames: board.frames,
  listNodePositions: board.positions,
  listUserEdges: board.edges,
  listStickies: async () => [
    { id: "a", title: "外", body: "{}" },
    { id: "b", title: "内", body: "{}" },
  ],
  listAiBranches: async () => [],
}));

const selection = {
  projectId: "p",
  enabled: true,
  boardId: "board",
  activeBoardId: null,
  treeNodes: [],
  excludedAutoIds: new Set<string>(),
  effectiveIndexEntries: [],
};
const sticky = { id: "s", nodeRefType: "sticky", stickyId: "a", x: 240, y: 0 };

describe("地図の文脈の組み立て", () => {
  beforeEach(() => {
    board.edges.mockResolvedValue([]);
    board.frames.mockResolvedValue([]);
  });

  it.each(["親組", "新組"])(
    "相関図の直親が閉じたとき、子の中心を含む各枠を既定の題にする（現在名: %s）",
    async (name) => {
      const parent = { id: "p", name, parentId: "g", aliases: null };
      const children = ["c", "d"].map((id) => ({
        id,
        name: id,
        parentId: "p",
        aliases: null,
      }));
      const [rect] = computeParentFrameBboxes(
        children,
        new Map([
          ["codex:c", { x: 0, y: 0 }],
          ["codex:d", { x: 400, y: 0 }],
        ]),
        new Map([["p", "親組"]]),
      );
      board.frames.mockResolvedValue([
        { ...rect, id: "outer", zIndex: -1 },
        {
          id: "inner",
          title: "小枠",
          x: 80,
          y: 24,
          width: 100,
          height: 100,
          zIndex: 1,
        },
      ]);
      board.positions.mockResolvedValue([
        sticky,
        { ...sticky, id: "t", stickyId: "b", x: 0 },
        { id: "child", nodeRefType: "codex", codexEntryId: "c", x: 0, y: 0 },
        { id: "other", nodeRefType: "codex", codexEntryId: "d", x: 800, y: 0 },
      ]);
      const input = {
        ...selection,
        effectiveIndexEntries: [
          { id: "g", name: "祖", parentId: null, aliases: null },
          parent,
          ...children,
        ],
      };
      for (const eligible of [children, [children[1]]]) {
        const closed = await loadMapBoardMarkdown(eligible, input);
        expect(closed).toContain(
          "## Frame: Frame\n- **外** (Sticky)\n\n## Frame: Frame\n- **内** (Sticky)",
        );
      }
      const open = await loadMapBoardMarkdown([parent, ...children], input);
      expect(open).toContain(
        "## Frame: 親組\n- **外** (Sticky)\n\n## Frame: 小枠\n- **内** (Sticky)",
      );
    },
  );

  it("場面・ノートの線は地図で参照できる両端の題だけで組み立てる", async () => {
    const treeNodes = [
      { id: "s1", title: "場面", contextMode: null },
      { id: "n1", title: "記録" },
      { id: "n2", title: "赤", contextMode: "hidden" },
      { id: "n3", title: "青", contextMode: "suppress" },
      { id: "n4", title: "白", contextMode: "unknown" },
      { id: "n5", title: "黒", contextMode: "always" },
      { id: "s2", title: "灰", contextMode: "hidden" },
      { id: "s3", title: "紫", contextMode: "mentioned" },
    ];
    board.positions.mockResolvedValue([
      sticky,
      ...treeNodes.map(({ id }) => ({
        id,
        nodeRefType: id.startsWith("s") ? "scene" : "note",
        treeNodeId: id,
      })),
    ]);
    board.edges.mockResolvedValue(
      treeNodes.map(({ id }) => ({
        fromPositionId: id,
        toPositionId: sticky.id,
        direction: "forward",
        forwardLabel: "関連",
      })),
    );
    const map = await loadMapBoardMarkdown([], {
      ...selection,
      treeNodes,
      excludedAutoIds: new Set(["n5", "s3"]),
    });
    expect(map?.split("## Edges\n")[1]).toBe(
      '- [Scene] "場面" → [Sticky] "外": 関連\n- [Note] "記録" → [Sticky] "外": 関連\n\n</map>',
    );
  });
});
