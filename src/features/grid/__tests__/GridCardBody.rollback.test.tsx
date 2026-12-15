// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  _resetQuiescenceParticipantsForTests,
  collectQuiescenceParticipantRecovery,
  flushQuiescenceParticipants,
} from "@/application/lifecycle/quiescenceParticipants";
import {
  _resetGridBeatMutationQueueForTests,
  isGridBeatPending,
} from "@/features/editor/beat/gridBeatMutationQueue";
import { buildUnplacedBeatPreview } from "@/features/editor/beat/unplacedBeatPreview";
import { useUnplacedBeatsStore } from "@/features/editor/beat/unplacedBeatsStore";
import * as api from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { GridCardBody } from "../GridCardBody";

// 書く直前の DB の読み（loadBeatOperationTarget）は、この試験の置き場と同じ列を返す模型にする（外部の書換えは無い）。
vi.mock("@/features/editor/beat/loadBeatOperationTarget", () => ({
  loadBeatOperationTarget: async (sceneId: string) => ({
    status: "loaded",
    projectId: "p",
    version: 1,
    content: "",
    beats: useUnplacedBeatsStore.getState().getBeats(sceneId),
    placedBeatIds: new Set<string>(),
    expectedTarget: { liveSceneFileBacked: false, sceneIncarnationId: "inc" },
  }),
}));

const store = useUnplacedBeatsStore.getState();
const beat = (id: string, text: string) => ({
  id,
  beatType: "free" as const,
  pov: null,
  collapsed: false,
  content: [{ type: "text", text }],
});

function Card() {
  const preview = useTreeStore((s) => s.nodePreviews.s1);
  return (
    <GridCardBody
      nodeId="s1"
      synopsis={null}
      unplacedBeatPreview={preview.unplaced}
      unplacedBeatIds={preview.unplacedBeatIds}
      showSynopsis={false}
      showBeats
    />
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  _resetQuiescenceParticipantsForTests();
  _resetGridBeatMutationQueueForTests();
  store.resetForProject();
  useTreeStore.setState(useTreeStore.getInitialState(), true);
});

async function failEditDuringReload() {
  const rows = [beat("b1", "前"), beat("b2", "元")];
  vi.spyOn(api, "loadSceneFull").mockResolvedValue({
    content: "",
    unplacedBeatsDoc: JSON.stringify(rows),
    projectId: "p",
    version: 1,
  });
  const save = vi
    .spyOn(api, "saveSceneBeatsOnly")
    .mockImplementation(async () => {
      store.setBeats("s1", [rows[0]], "load");
      throw new Error("disk full");
    });
  // 中央の表示と同じく、読込み以外の変更でカードの表示を更新する。
  store.subscribe("s1", () => {
    const { unplacedBeatPreview: unplaced, unplacedBeatIds } =
      buildUnplacedBeatPreview(store.getBeats("s1"));
    useTreeStore.getState().setNodePreview("s1", { unplaced, unplacedBeatIds });
  });
  store.setBeats("s1", rows);
  const view = render(<Card />);
  await act(async () => {
    fireEvent.doubleClick(view.getByText("元"));
  });
  const field = view.getByRole("textbox");
  fireEvent.change(field, { target: { value: "Grid" } });
  await act(async () => {
    fireEvent.keyDown(field, { key: "Enter" });
  });

  return { rows, save, view, field };
}

it("失敗した編集欄の表示は置き場に戻さず、欄を閉じた後の変更には付けない", async () => {
  const { rows, view, field } = await failEditDuringReload();
  expect(store.getBeats("s1")).toEqual([rows[0]]);
  expect(view.getByRole("textbox")).toBe(field);
  fireEvent.keyDown(field, { key: "Escape" });
  act(() => store.updateBeat("s1", "b1", beat("b1", "前2")));
  expect(view.getByText("前2")).toBeInTheDocument();
  expect(view.queryByText("元")).toBeNull();
  expect(store.getBeats("s1")).toEqual([beat("b1", "前2")]);
});

it("読込みで同じ番号が戻ったら、その後の表示に保存前の行を補わない", async () => {
  const { rows, view } = await failEditDuringReload();
  act(() => store.setBeats("s1", [rows[0], beat("b2", "読込み")], "load"));
  act(() => store.updateBeat("s1", "b1", beat("b1", "前2")));
  expect(useTreeStore.getState().nodePreviews.s1).toMatchObject({
    unplaced: '["前2","読込み"]',
    unplacedBeatIds: ["b1", "b2"],
  });
  fireEvent.keyDown(view.getByRole("textbox"), { key: "Escape" });
  expect(view.getByText("読込み")).toBeInTheDocument();
});

it.each(["直後", "中央で別の行を直した後"])(
  "読込みで末尾が消えて保存に失敗しても、%sに Esc で下書きを取り消せる",
  async (when) => {
    const { save, view, field } = await failEditDuringReload();
    expect(save).toHaveBeenCalledOnce();
    expect(isGridBeatPending("s1")).toBe(true);
    if (when === "中央で別の行を直した後") {
      act(() => store.updateBeat("s1", "b1", beat("b1", "前2")));
      expect(view.getByText("前2")).toBeInTheDocument();
    }
    expect(view.queryByRole("textbox")).toBe(field);
    expect(field).toHaveValue("Grid");
    fireEvent.keyDown(field, { key: "Escape" });
    expect(view.queryByRole("textbox")).toBeNull();
    expect(view.getByText("元")).toBeInTheDocument();
    await expect(flushQuiescenceParticipants()).resolves.toBeUndefined();
    expect(isGridBeatPending("s1")).toBe(false);
    expect(collectQuiescenceParticipantRecovery()).toEqual([]);
    expect(save).toHaveBeenCalledOnce();
  },
);
