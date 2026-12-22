// @vitest-environment happy-dom
// 閉じた後に失敗した Grid の下書きを、静止点・欄が外れる時の書込み・回収・書き出しで扱う規則を固定する。
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { discardCloseDrafts } from "@/application/bootstrap/closeUnload";
import { exportRecoveryDrafts } from "@/application/lifecycle/exportRecoveryDrafts";
import {
  flushStrictQuiescence,
  StrictQuiescenceError,
} from "@/application/lifecycle/quiescenceCoordinator";
import {
  _resetQuiescenceParticipantsForTests,
  collectQuiescenceParticipantRecovery,
  flushQuiescenceParticipants,
} from "@/application/lifecycle/quiescenceParticipants";
import { _resetGridBeatMutationQueueForTests } from "@/features/editor/beat/gridBeatMutationQueue";
import { buildUnplacedBeatPreview } from "@/features/editor/beat/unplacedBeatPreview";
import {
  beatDocOf,
  clearAllUnplacedBeatBases,
  recordUnplacedBeatBasis,
} from "@/features/editor/beat/unplacedBeatBasis";
import { useUnplacedBeatsStore } from "@/features/editor/beat/unplacedBeatsStore";
import * as api from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { saveTextFile } from "@/lib/exportFile";
import { GridCardBody } from "./GridCardBody";

// 書く直前の DB の列。null なら置き場と同じ。置き場だけを変えた時（中央の操作）は、ここに開いた時の列を入れて表す。
let dbBeats: unknown[] | null = null;
vi.mock("@/features/editor/beat/loadBeatOperationTarget", () => ({
  loadBeatOperationTarget: async (sceneId: string) => ({
    status: "loaded",
    projectId: "p",
    version: 1,
    content: "",
    beats: dbBeats ?? useUnplacedBeatsStore.getState().getBeats(sceneId),
    placedBeatIds: new Set<string>(),
    expectedTarget: { liveSceneFileBacked: false, sceneIncarnationId: "inc" },
  }),
}));
vi.mock("@/lib/exportFile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/exportFile")>()),
  saveTextFile: vi.fn(async () => "/tmp/recovery.json"),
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
const rows0 = () => [beat("b1", "前"), beat("b2", "元")];
const draftCopy = (text: string) => ({
  kind: "grid-beat",
  sceneId: "s1",
  beatId: "b2",
  text,
});
const deletionCopy = () => ({ ...draftCopy(""), deletion: true });

let unsubscribe: (() => void) | undefined;

function refreshPreview() {
  const { unplacedBeatPreview: unplaced, unplacedBeatIds } =
    buildUnplacedBeatPreview(store.getBeats("s1"));
  useTreeStore.getState().setNodePreview("s1", { unplaced, unplacedBeatIds });
}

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

/** 保存の呼び出しを置き換えるための最小の形（spy の mockImplementationOnce だけを使う）。 */
type SaveSpy = { mockImplementationOnce(fn: () => Promise<never>): unknown };

/** 欄を開く。下書きはまだ変えない（開いた時の列を基点として記録する）。 */
async function openField(rows: ReturnType<typeof rows0>) {
  vi.spyOn(api, "loadSceneFull").mockResolvedValue({
    content: "",
    unplacedBeatsDoc: JSON.stringify(rows),
    projectId: "p",
    version: 1,
  } as never);
  const save = vi
    .spyOn(api, "saveSceneBeatsOnly")
    .mockResolvedValue({ version: 2 } as never);
  unsubscribe = store.subscribe("s1", refreshPreview);
  store.setBeats("s1", rows);
  recordUnplacedBeatBasis("s1", 1, beatDocOf(rows));
  const view = render(<Card />);
  await act(async () => {
    fireEvent.doubleClick(view.getByText("元"));
  });
  return { view, field: view.getByRole("textbox"), save };
}
type Opened = Awaited<ReturnType<typeof openField>>;

/** 欄を開いて「Grid」に直した未保存の状態まで作る。 */
async function openDirtyField(rows: ReturnType<typeof rows0>) {
  const opened = await openField(rows);
  fireEvent.change(opened.field, { target: { value: "Grid" } });
  return opened;
}

/** 次の保存を、呼び手が決めるまで保留する。返す関数で、その保存を失敗させる。 */
function holdNextSave(save: SaveSpy) {
  let fail: (error: Error) => void = () => {};
  const held = new Promise<never>((_resolve, reject) => {
    fail = (error) => reject(error);
  });
  save.mockImplementationOnce(() => held);
  return (error: Error) => fail(error);
}

/** 保存の結果が参加者の状態へ届くまで待つ。 */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/**
 * Enter で保存に出し、保存を待たせたまま、もう一つ前の番号の行を外す。
 * 欄はその時点で閉じ、そのあとに保存を失敗させる。
 */
async function enterThenCloseAndFail(opened: Opened): Promise<void> {
  const fail = holdNextSave(opened.save);
  await act(async () => {
    fireEvent.keyDown(opened.field, { key: "Enter" });
  });
  await vi.waitFor(() => expect(opened.save).toHaveBeenCalledOnce());
  // 中央の操作は置き場だけを変え、DB の列は開いた時の列のまま（保存はまだ書けていない）。
  dbBeats = rows0();
  act(() => {
    store.removeBeat("s1", "b1");
  });
  await act(async () => {
    fail(new Error("save rejected"));
  });
  await settle();
  expect(opened.view.queryByRole("textbox")).toBeNull();
}

/** 閉じた後に失敗した文の下書き（「Grid」）を作る。 */
async function closeFailedText(): Promise<Opened> {
  const opened = await openDirtyField(rows0());
  await enterThenCloseAndFail(opened);
  return opened;
}

/** 閉じた後に失敗した削除（空の文）を作る。保存の失敗は一度だけ注入する。 */
async function closeFailedDeletion(): Promise<Opened> {
  const opened = await openField(rows0());
  fireEvent.change(opened.field, { target: { value: "" } });
  opened.save.mockRejectedValueOnce(new Error("save rejected"));
  await act(async () => {
    fireEvent.keyDown(opened.field, { key: "Enter" });
  });
  await settle();
  expect(opened.view.queryByRole("textbox")).toBeNull();
  return opened;
}

/** 同じビートをもう一度開き、開いた欄の textbox を返す。 */
async function reopenBeat(opened: Opened) {
  await act(async () => {
    fireEvent.doubleClick(opened.view.getByText("元"));
  });
  return opened.view.getByRole("textbox");
}

/** 厳格な終了処理の失敗（StrictQuiescenceError）を返す。成功なら null。 */
async function strictFailure(): Promise<unknown> {
  return flushStrictQuiescence(quietDeps).then(
    () => null,
    (error: unknown) => error,
  );
}

/** 回収の画面で選び終えた後に、静止点が通ることを確かめる。 */
async function discardAndPass() {
  act(() => {
    discardCloseDrafts();
  });
  await expect(flushStrictQuiescence(quietDeps)).resolves.toBeUndefined();
  expect(collectQuiescenceParticipantRecovery()).toEqual([]);
}

/** 直前の書き出しの、回収の項目（participants）。 */
function exportedParticipants(): unknown[] {
  const [, , contents] = vi.mocked(saveTextFile).mock.calls.at(-1)!;
  return (JSON.parse(contents as string) as { participants: unknown[] })
    .participants;
}

beforeEach(() => {
  vi.mocked(saveTextFile).mockReset();
  vi.mocked(saveTextFile).mockResolvedValue("/tmp/recovery.json");
});

afterEach(() => {
  cleanup();
  unsubscribe?.();
  unsubscribe = undefined;
  dbBeats = null;
  vi.restoreAllMocks();
  _resetQuiescenceParticipantsForTests();
  _resetGridBeatMutationQueueForTests();
  clearAllUnplacedBeatBases();
  store.resetForProject();
  useTreeStore.setState(useTreeStore.getInitialState(), true);
});

// この試験は、欄が閉じる条件として、末尾の行のインスタンスが外れることに頼る（位置のキーのため）。
it("閉じた後に失敗した下書きは、静止点で書かれず、回収の対象になる", async () => {
  const opened = await closeFailedText();
  const failed = await strictFailure();
  expect(opened.save).toHaveBeenCalledOnce();
  expect(failed).toBeInstanceOf(StrictQuiescenceError);
  expect(collectQuiescenceParticipantRecovery()).toEqual([draftCopy("Grid")]);
  await discardAndPass();
  expect(opened.save).toHaveBeenCalledOnce();
});

it("閉じた後に失敗した下書きは、欄が外れる時の背景の書込みでも書かれない", async () => {
  const opened = await openDirtyField(rows0());
  opened.save.mockRejectedValueOnce(new Error("save rejected"));
  await act(async () => {
    fireEvent.blur(opened.field);
  });
  await settle();
  expect(opened.view.queryByRole("textbox")).toBe(opened.field);
  expect(opened.save).toHaveBeenCalledOnce();
  act(() => {
    opened.view.unmount();
  });
  await settle();
  expect(opened.save).toHaveBeenCalledOnce();
  const failed = await strictFailure();
  expect(opened.save).toHaveBeenCalledOnce();
  expect(failed).toBeInstanceOf(StrictQuiescenceError);
  expect(collectQuiescenceParticipantRecovery()).toEqual([draftCopy("Grid")]);
  await discardAndPass();
  expect(opened.save).toHaveBeenCalledOnce();
});

it("回収の画面で選び終えると、静止点は通り、文は書かれない", async () => {
  const opened = await openDirtyField(rows0());
  opened.save.mockRejectedValue(new Error("save rejected"));
  await act(async () => {
    fireEvent.blur(opened.field);
  });
  await settle();
  expect(await strictFailure()).toBeInstanceOf(StrictQuiescenceError);
  const writes = opened.save.mock.calls.length;
  expect(collectQuiescenceParticipantRecovery()).toEqual([draftCopy("Grid")]);
  await discardAndPass();
  expect(opened.save.mock.calls.length).toBe(writes);
});

it("回収の対象の下書きを書き出すと、書き出しに文が入り、文は書かれない", async () => {
  const opened = await closeFailedText();
  expect(await exportRecoveryDrafts([])).toBe("/tmp/recovery.json");
  expect(exportedParticipants()).toEqual([draftCopy("Grid")]);
  const failed = await strictFailure();
  expect(opened.save).toHaveBeenCalledOnce();
  expect(failed).toBeInstanceOf(StrictQuiescenceError);
  await discardAndPass();
});

it("閉じた後に失敗した下書きは、同じビートを開き直して保存に成功した後も、回収の対象になる", async () => {
  const opened = await closeFailedText();
  const reopened = await reopenBeat(opened);
  // 文を変えずに保存する（成功した保存が、閉じた下書きの行を書き換えないように）。
  await act(async () => {
    fireEvent.blur(reopened);
  });
  await settle();
  expect(opened.view.queryByRole("textbox")).toBeNull();
  const failed = await strictFailure();
  expect(opened.save).toHaveBeenCalledOnce();
  expect(failed).toBeInstanceOf(StrictQuiescenceError);
  expect(collectQuiescenceParticipantRecovery()).toEqual([draftCopy("Grid")]);
  await discardAndPass();
  expect(opened.save).toHaveBeenCalledOnce();
});

it("開き直して Esc しても、閉じた後に失敗した下書きは回収の対象になり、文は書かれない", async () => {
  const opened = await closeFailedText();
  const reopened = await reopenBeat(opened);
  act(() => {
    fireEvent.keyDown(reopened, { key: "Escape" });
  });
  expect(opened.view.queryByRole("textbox")).toBeNull();
  const failed = await strictFailure();
  expect(opened.save).toHaveBeenCalledOnce();
  expect(failed).toBeInstanceOf(StrictQuiescenceError);
  expect(collectQuiescenceParticipantRecovery()).toEqual([draftCopy("Grid")]);
  await discardAndPass();
  expect(opened.save).toHaveBeenCalledOnce();
});

it("閉じた後に失敗した削除（空の文）は、静止点で書かれず、回収の対象になる", async () => {
  const opened = await closeFailedDeletion();
  const failed = await strictFailure();
  expect(opened.save).toHaveBeenCalledOnce();
  expect(failed).toBeInstanceOf(StrictQuiescenceError);
  expect(collectQuiescenceParticipantRecovery()).toEqual([deletionCopy()]);
  expect(store.getBeats("s1").map((row) => row.id)).toEqual(["b1", "b2"]);
  await discardAndPass();
  expect(opened.save).toHaveBeenCalledOnce();
});

it("閉じた後に失敗した削除の下書きは、書き出しに削除の印が付く", async () => {
  const opened = await closeFailedDeletion();
  expect(await exportRecoveryDrafts([])).toBe("/tmp/recovery.json");
  expect(exportedParticipants()).toEqual([deletionCopy()]);
  expect(opened.save).toHaveBeenCalledOnce();
});

it("文の下書きは、書き出しに削除の印が付かない", async () => {
  const opened = await closeFailedText();
  expect(await exportRecoveryDrafts([])).toBe("/tmp/recovery.json");
  const [item] = exportedParticipants() as Record<string, unknown>[];
  expect(item).toEqual(draftCopy("Grid"));
  expect(item).not.toHaveProperty("deletion");
  expect(opened.save).toHaveBeenCalledOnce();
});

it("欄を開き直して入力すると、前の欄の保存の失敗の印は引き継がれず、入力は背景の書込みで保存される", async () => {
  const opened = await openDirtyField(rows0());
  opened.save.mockRejectedValueOnce(new Error("save rejected"));
  await act(async () => {
    fireEvent.blur(opened.field);
  });
  await settle();
  expect(opened.view.queryByRole("textbox")).toBe(opened.field);
  act(() => {
    fireEvent.keyDown(opened.field, { key: "Escape" });
  });
  expect(opened.view.queryByRole("textbox")).toBeNull();
  const again = await reopenBeat(opened);
  fireEvent.change(again, { target: { value: "Again" } });
  act(() => {
    opened.view.unmount();
  });
  await settle();
  expect(opened.save).toHaveBeenCalledTimes(2);
  const [, payload] = opened.save.mock.calls.at(-1)!;
  expect(payload.unplacedBeatsDoc).toContain("Again");
  expect(collectQuiescenceParticipantRecovery()).toEqual([]);
});

it("保留中の保存が成功すると、欄が外れても静止点は通り、回収は空になる", async () => {
  const opened = await openDirtyField(rows0());
  opened.save.mockRejectedValueOnce(new Error("save rejected"));
  await act(async () => {
    fireEvent.blur(opened.field);
  });
  await settle();
  expect(opened.view.queryByRole("textbox")).toBe(opened.field);
  fireEvent.change(opened.field, { target: { value: "Grid2" } });
  let succeedHeld = () => {};
  const held = new Promise<never>((resolve) => {
    succeedHeld = () => resolve({ version: 2 } as never);
  });
  opened.save.mockImplementationOnce(() => held);
  await act(async () => {
    fireEvent.keyDown(opened.field, { key: "Enter" });
  });
  await vi.waitFor(() => expect(opened.save).toHaveBeenCalledTimes(2));
  act(() => {
    opened.view.unmount();
  });
  await settle();
  expect(opened.save).toHaveBeenCalledTimes(2);
  await act(async () => {
    succeedHeld();
  });
  await settle();
  await expect(flushStrictQuiescence(quietDeps)).resolves.toBeUndefined();
  expect(collectQuiescenceParticipantRecovery()).toEqual([]);
});

it("空白だけの文は削除と同じに扱われ、失敗した下書きの書き出しに削除の印が付く", async () => {
  const opened = await openField(rows0());
  fireEvent.change(opened.field, { target: { value: "  " } });
  opened.save.mockRejectedValueOnce(new Error("save rejected"));
  await act(async () => {
    fireEvent.keyDown(opened.field, { key: "Enter" });
  });
  await settle();
  const blank = { ...draftCopy("  "), deletion: true };
  expect(collectQuiescenceParticipantRecovery()).toEqual([blank]);
  expect(await exportRecoveryDrafts([])).toBe("/tmp/recovery.json");
  expect(exportedParticipants()).toEqual([blank]);
});
