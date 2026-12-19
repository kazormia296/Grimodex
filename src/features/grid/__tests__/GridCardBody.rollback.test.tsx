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
import { discardCloseDrafts } from "@/application/bootstrap/closeUnload";
import {
  flushStrictQuiescence,
  StrictQuiescenceError,
} from "@/application/lifecycle/quiescenceCoordinator";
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
const quiet = async () => {};
const quietDeps = {
  awaitAiExecutions: quiet,
  flushAutoSaves: quiet,
  flushParticipants: flushQuiescenceParticipants,
  flushExternalWriteBacks: quiet,
  awaitEditorWrites: quiet,
  awaitScopedMutations: quiet,
  awaitSceneWrites: quiet,
  hasUnresolvedEditorChanges: () => false,
  flushTimelapse: quiet,
  awaitIpcActualTasks: quiet,
};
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

it.each(["直後", "中央で別の行を直した後"])(
  "読込みで末尾が消えて保存に失敗したら、%s、欄は閉じ、読込みの列のまま残る",
  async (when) => {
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
      useTreeStore
        .getState()
        .setNodePreview("s1", { unplaced, unplacedBeatIds });
    });
    store.setBeats("s1", rows);
    const view = render(<Card />);
    await act(async () => {
      fireEvent.doubleClick(view.getByText("元"));
    });
    fireEvent.change(view.getByRole("textbox"), { target: { value: "Grid" } });
    await act(async () => {
      fireEvent.keyDown(view.getByRole("textbox"), { key: "Enter" });
    });
    expect(save).toHaveBeenCalledOnce();
    expect(isGridBeatPending("s1")).toBe(true);
    if (when === "中央で別の行を直した後") {
      act(() => store.updateBeat("s1", "b1", beat("b1", "前2")));
      expect(view.getByText("前2")).toBeInTheDocument();
    }
    expect(view.queryByRole("textbox")).toBeNull();
    expect(view.queryByText("元")).toBeNull();
    fireEvent.keyDown(view.container, { key: "Escape" });
    if (when === "中央で別の行を直した後") {
      expect(store.getBeats("s1")).toEqual([beat("b1", "前2")]);
      expect(view.getByText("前2")).toBeInTheDocument();
    } else {
      expect(store.getBeats("s1")).toEqual([rows[0]]);
    }
    const expectedList =
      when === "中央で別の行を直した後" ? [beat("b1", "前2")] : [rows[0]];
    // 終了処理は、消えた行の下書きを回復の写しに残し、失敗として知らせる。
    await expect(flushQuiescenceParticipants()).rejects.toThrow(
      "One or more lifecycle participants failed to flush",
    );
    const failed = await flushStrictQuiescence(quietDeps).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failed).toBeInstanceOf(StrictQuiescenceError);
    expect(collectQuiescenceParticipantRecovery()).toEqual([
      { kind: "grid-beat", sceneId: "s1", beatId: "b2", text: "Grid" },
    ]);
    expect(store.getBeats("s1")).toEqual(expectedList);
    expect(save).toHaveBeenCalledOnce();
    // 利用者が破棄を選ぶと、登録と写しが外れ、次の終了処理は通る。外の変更の列は残る。
    discardCloseDrafts();
    await expect(flushStrictQuiescence(quietDeps)).resolves.toBeUndefined();
    expect(isGridBeatPending("s1")).toBe(false);
    expect(collectQuiescenceParticipantRecovery()).toEqual([]);
    expect(store.getBeats("s1")).toEqual(expectedList);
    expect(save).toHaveBeenCalledOnce();
  },
);
