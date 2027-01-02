import { expect, it, vi } from "vitest";
import { createReadExecutors } from "@/../electron/shared/readDomain/core/readExecutors";
import { useTreeStore } from "@/features/tree/treeStore";
import { executeTool } from "./toolExecutors";

const h = vi.hoisted(() => ({ visible: vi.fn(), rows: vi.fn() }));
vi.mock("@/../electron/shared/readDomain/core/readExecutors", { spy: true });
vi.mock("@/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => [
          {
            id: "snippet",
            title: "題",
            tagsCache: null,
            content:
              '<p>文<span data-type="mention" data-id="h">@旧名</span></p>',
          },
        ],
      }),
    }),
  },
}));
vi.mock("@/features/codex/context/codexHiddenFromAi", () => ({
  visibleCodexForAi: h.visible,
}));
vi.mock("./chronicleToolCache", async (original) => ({
  ...(await original<typeof import("./chronicleToolCache")>()),
  getSharedCodexNameRows: h.rows,
}));

it("道具の名前は呼出し時の場面で絞り、名前取得の失敗時は空", async () => {
  const port =
    vi.mocked(createReadExecutors).mock.calls[0]![0].visibleCodexNames!;
  const ids = ["v", "h", "missing"];
  h.visible.mockResolvedValue({ ids: ["v", "missing"] });
  h.rows.mockResolvedValueOnce([
    { id: "v", name: "今の名" },
    { id: "h", name: "秘名" },
  ]);
  useTreeStore.setState({ activeSceneId: "s" });
  expect(await port("p", ids)).toEqual(new Map([["v", "今の名"]]));
  expect(h.visible).toHaveBeenCalledWith(ids, { projectId: "p", sceneId: "s" });
  expect(h.rows).toHaveBeenCalledWith("p");
  h.rows.mockResolvedValueOnce([]);
  useTreeStore.setState({ activeSceneId: "" });
  expect(await port("p", ids)).toEqual(new Map());
  expect(h.visible).toHaveBeenLastCalledWith(ids, {
    projectId: "p",
    sceneId: null,
  });
  h.rows.mockRejectedValueOnce(new Error("DB"));
  expect(await port("p", ids)).toEqual(new Map());
});

it.each(["A", null])(
  "表示中の B でだけ見える名前を起点 %s の検索結果に含めない",
  async (currentSceneId) => {
    useTreeStore.setState({ projectId: "p", activeSceneId: "B" });
    h.rows.mockResolvedValue([{ id: "h", name: "秘名" }]);
    h.visible.mockImplementation(async (_, { sceneId }) => ({
      ids: sceneId === "B" ? ["h"] : [],
    }));
    const search = (scene: string | null) =>
      executeTool("search_snippets", "c", { query: "文" }, undefined, {
        currentSceneId: scene,
      });
    const result = await search(currentSceneId);
    expect(result.content).toMatchObject([{ id: "snippet", preview: "文" }]);
    expect(h.visible).toHaveBeenLastCalledWith(["h"], {
      projectId: "p",
      sceneId: currentSceneId,
    });
    expect(JSON.stringify((await search("B")).content)).toContain("@秘名");
  },
);
