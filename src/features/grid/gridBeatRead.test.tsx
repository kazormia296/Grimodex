// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSceneFull } from "@/features/tree/api";
import { useProjectStore } from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { useUnplacedBeatsStore } from "@/features/editor/beat/unplacedBeatsStore";
import { isGridBeatPending } from "@/features/editor/beat/gridBeatMutationQueue";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import en from "@/locales/en.json";
import ja from "@/locales/ja.json";
import { GridSceneCard } from "./GridSceneCard";

vi.mock("@/features/tree/api", async (original) => ({
  ...(await original<typeof import("@/features/tree/api")>()),
  loadSceneFull: vi.fn(),
}));

it("Grid の AI 所有中の案内は承認済みの日英 2 文", () => {
  expect
    .soft(ja.inlineAi)
    .toHaveProperty(
      "gridBeatLocked",
      "この場面の AI 編集が終わってから、もう一度ビートを編集してください。",
    );
  expect(en.inlineAi).toHaveProperty(
    "gridBeatLocked",
    "Finish AI editing in this scene, then try editing the beat again.",
  );
});

const workspace = { path: "/grid.gdx", openRevision: 1 };
const row = {
  projectId: "project",
  content: "{}",
  unplacedBeatsDoc: JSON.stringify([
    { id: "b", content: [{ type: "text", text: "old" }] },
  ]),
  version: 1,
};
function card(id: string) {
  return (
    <GridSceneCard
      scene={makeNodeData({ id, projectId: row.projectId })}
      display={{
        showSynopsis: false,
        showBeats: true,
        showCodex: false,
        showStatusLabel: false,
        showLabelBar: false,
        showForeshadow: false,
        compactCards: false,
      }}
    />
  );
}

beforeEach(() => {
  setCurrentWorkspaceIdentity(workspace);
  const preview = { placed: null, unplaced: '["old"]', unplacedBeatIds: ["b"] };
  useTreeStore.setState({ nodePreviews: { a: preview, b: preview } });
  vi.mocked(loadSceneFull).mockReset().mockResolvedValue(row);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setCurrentWorkspaceIdentity(null);
  useUnplacedBeatsStore.getState().resetForProject();
});

describe.each(["追加", "編集"])("Grid %s の読込", (mode) => {
  const exits = [
    "成功",
    "失敗",
    "離脱",
    "場面交替",
    "workspace 往復",
    "project 往復",
  ];
  it.each(exits)(
    "%sで監視を外し、二重開始と交替前の結果による再表示を防ぐ",
    async (exit) => {
      const view = render(card("a"));
      const open = () =>
        mode === "追加"
          ? fireEvent.click(view.container.querySelector("ol + div button")!)
          : fireEvent.doubleClick(view.getByText("old"));
      const field = () => view.container.querySelector("textarea");
      const subscribe = useInlineAiStore.subscribe;
      const active = new Set<() => void>();
      vi.spyOn(useInlineAiStore, "subscribe").mockImplementation((listener) => {
        const stop = subscribe(listener);
        active.add(stop);
        return () => {
          active.delete(stop);
          stop();
        };
      });
      let release!: () => void;
      vi.mocked(loadSceneFull).mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        if (exit === "失敗") throw new Error("read failed");
        return row;
      });
      open();
      open();
      // 追加は開く前の一覧の読み直しを待ってから読込みを始める。二重に開いても読込みは 1 回だけ。
      await waitFor(() => expect(loadSceneFull).toHaveBeenCalled());
      expect(loadSceneFull).toHaveBeenCalledOnce();
      expect(isGridBeatPending("a")).toBe(false);
      if (exit === "離脱") view.unmount();
      if (exit === "場面交替") view.rerender(card("b"));
      if (exit === "workspace 往復") {
        act(() => {
          setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 });
          setCurrentWorkspaceIdentity(workspace);
        });
      }
      if (exit === "project 往復") {
        const { currentProjectId } = useProjectStore.getState();
        act(() => {
          useProjectStore.setState({ currentProjectId: "other" });
          useProjectStore.setState({ currentProjectId });
        });
      }
      if (exit !== "成功" && exit !== "失敗") expect(active.size).toBe(0);
      await act(async () => release());
      expect(active.size).toBe(0);
      expect(!!field()).toBe(exit === "成功");
      if (exit !== "離脱" && exit !== "成功") {
        await act(async () => {
          open();
        });
        expect(field()?.value).toBe(mode === "追加" ? "" : "old");
        expect(active.size).toBe(0);
      }
    },
  );
});
