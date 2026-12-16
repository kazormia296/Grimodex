// @vitest-environment happy-dom
// 消えた行の下書き（W10a-1 (B)）の逃げ道と、戻った行の扱いを固定する。
// 閉じ失敗の画面の書出しと破棄、作品切替えの知らせの書出し・破棄・再試行、戻った行の照合を確かめる。
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { discardCloseDrafts } from "@/application/bootstrap/closeUnload";
import { classifyCloseFailure } from "@/application/lifecycle/closeFailureClassification";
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
import {
  _resetSwitchBlockedNoticeForTests,
  notifySwitchFailure,
} from "@/application/lifecycle/switchBlockedNotice";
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
import { GridCardBody } from "../GridCardBody";

// 書く直前の DB の列。null なら置き場と同じ。外の窓の変更は、ここに入れて表す。
let dbBeats: ReturnType<typeof beat>[] | null = null;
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
const textOf = (row: { content: { text: string }[] }) =>
  row.content.map((node) => node.text).join("");
const rows0 = () => [beat("b1", "前"), beat("b2", "元")];
const draftCopy = (text: string) => ({
  kind: "grid-beat",
  sceneId: "s1",
  beatId: "b2",
  text,
});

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

/**
 * 行 b2 の欄を開き、「Grid」に直した未保存の状態まで作る。
 * 開いた時の列を基点として記録する（読込みが行う記録と同じ）。保存は成功する模型。
 */
async function openDirtyField(rows: ReturnType<typeof rows0>) {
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
  const field = view.getByRole("textbox");
  fireEvent.change(field, { target: { value: "Grid" } });
  return { view, field, save };
}

/** 厳格な終了処理の失敗（StrictQuiescenceError）を返す。成功なら null。 */
async function strictFailure(): Promise<unknown> {
  return flushStrictQuiescence(quietDeps).then(
    () => null,
    (error: unknown) => error,
  );
}

/** 失敗の内側の理由（参加者ごとの文）。 */
function innerReasons(error: unknown): string[] {
  return (error as StrictQuiescenceError).failures.flatMap((failure) =>
    ((failure.error as AggregateError).errors ?? []).map(
      (inner: unknown) => (inner as Error).message,
    ),
  );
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
  _resetSwitchBlockedNoticeForTests();
  clearAllUnplacedBeatBases();
  store.resetForProject();
  useTreeStore.setState(useTreeStore.getInitialState(), true);
});

// 読込みだけでは表示が読み直されないので、欄は開いたまま残る（表示は次の通知か、書込みの戻しで読み直される）。
// 終了処理は失敗として知らせ、破棄で欄が閉じ、次の終了処理は通る。
it("読込みだけで編集中の行が消えると、欄は開いたまま、終了処理は失敗し、破棄で閉じて通る", async () => {
  const rows = rows0();
  const { view, field, save } = await openDirtyField(rows);
  store.setBeats("s1", [rows[0]], "load");
  expect(view.queryByRole("textbox")).toBe(field);
  const failed = await strictFailure();
  expect(failed).toBeInstanceOf(StrictQuiescenceError);
  expect(innerReasons(failed)).toEqual([
    "Grid Beat edit target is unavailable: b2",
  ]);
  expect(collectQuiescenceParticipantRecovery()).toEqual([draftCopy("Grid")]);
  expect(store.getBeats("s1")).toEqual([rows[0]]);
  expect(save).not.toHaveBeenCalled();
  act(() => {
    discardCloseDrafts();
  });
  expect(view.queryByRole("textbox")).toBeNull();
  await expect(flushStrictQuiescence(quietDeps)).resolves.toBeUndefined();
  expect(collectQuiescenceParticipantRecovery()).toEqual([]);
  expect(store.getBeats("s1")).toEqual([rows[0]]);
  expect(save).not.toHaveBeenCalled();
});

// 通知で行が消えると表示が読み直され、欄が外れる。その後も終了処理は失敗し、破棄で通る。
it("通知で行が消えて欄が外れても、終了処理は失敗し、破棄で通る", async () => {
  const rows = rows0();
  const { view, save } = await openDirtyField(rows);
  act(() => {
    store.removeBeat("s1", "b2");
  });
  expect(view.queryByRole("textbox")).toBeNull();
  const failed = await strictFailure();
  expect(failed).toBeInstanceOf(StrictQuiescenceError);
  expect(collectQuiescenceParticipantRecovery()).toEqual([draftCopy("Grid")]);
  act(() => {
    discardCloseDrafts();
  });
  await expect(flushStrictQuiescence(quietDeps)).resolves.toBeUndefined();
  expect(collectQuiescenceParticipantRecovery()).toEqual([]);
  expect(save).not.toHaveBeenCalled();
});

// 書出し（閉じ失敗の画面）：消えた行の入力中の文が書出しの中身に入る。
it("閉じ失敗の画面の書出しには、消えた行の入力中の文が入る", async () => {
  const rows = rows0();
  await openDirtyField(rows);
  store.setBeats("s1", [rows[0]], "load");
  const failed = await strictFailure();
  expect(failed).toBeInstanceOf(StrictQuiescenceError);
  const path = await exportRecoveryDrafts(classifyCloseFailure(failed));
  expect(path).toBe("/tmp/recovery.json");
  const [, , contents] = vi.mocked(saveTextFile).mock.calls.at(-1)!;
  const body = JSON.parse(contents as string) as {
    participants: unknown[];
    failures: { stage: string }[];
  };
  expect(body.participants).toEqual([draftCopy("Grid")]);
  expect(body.failures.map((item) => item.stage)).toEqual(["participants"]);
});

// 作品切替えの知らせ：操作は「書き出し → 破棄 → 切替えのやり直し」の 1 つだけ。
it("作品切替えの知らせは、書き出してから破棄し、切替えをやり直す", async () => {
  const rows = rows0();
  await openDirtyField(rows);
  store.setBeats("s1", [rows[0]], "load");
  const failed = await strictFailure();
  const shown = vi.spyOn(toast, "error").mockImplementation(() => "");
  const retry = vi.fn(() => flushStrictQuiescence(quietDeps));
  notifySwitchFailure(failed, "切替えられません", retry);
  const options = shown.mock.calls.at(-1)?.[1] as unknown as {
    action: { onClick: () => void };
  };
  options.action.onClick();
  await vi.waitFor(() => expect(retry).toHaveBeenCalledOnce());
  const [, , contents] = vi.mocked(saveTextFile).mock.calls.at(-1)!;
  expect(
    (JSON.parse(contents as string) as { participants: unknown[] })
      .participants,
  ).toEqual([draftCopy("Grid")]);
  await expect(retry.mock.results[0]!.value).resolves.toBeUndefined();
  expect(collectQuiescenceParticipantRecovery()).toEqual([]);
  expect(store.getBeats("s1")).toEqual([rows[0]]);
});

// 作品切替えの知らせは、書き出しを取り消すと破棄も再試行もしない。下書きは残る。
it("作品切替えの知らせは、書き出しを取り消すと破棄も再試行もせず、下書きは残る", async () => {
  const rows = rows0();
  await openDirtyField(rows);
  store.setBeats("s1", [rows[0]], "load");
  const failed = await strictFailure();
  const shown = vi.spyOn(toast, "error").mockImplementation(() => "");
  const retry = vi.fn(() => flushStrictQuiescence(quietDeps));
  vi.mocked(saveTextFile).mockResolvedValueOnce(null as unknown as string);
  notifySwitchFailure(failed, "切替えられません", retry);
  const options = shown.mock.calls.at(-1)?.[1] as unknown as {
    action: { onClick: () => void };
  };
  options.action.onClick();
  await vi.waitFor(() => expect(saveTextFile).toHaveBeenCalledOnce());
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(retry).not.toHaveBeenCalled();
  expect(collectQuiescenceParticipantRecovery()).toEqual([draftCopy("Grid")]);
  expect(await strictFailure()).toBeInstanceOf(StrictQuiescenceError);
});

// 再試行：対象の行が無いので同じく失敗する。下書きを外せるのは破棄だけ。
it("再試行は対象が無いので同じく失敗し、下書きを外せるのは破棄だけ", async () => {
  const rows = rows0();
  await openDirtyField(rows);
  store.setBeats("s1", [rows[0]], "load");
  expect(await strictFailure()).toBeInstanceOf(StrictQuiescenceError);
  expect(await strictFailure()).toBeInstanceOf(StrictQuiescenceError);
  expect(collectQuiescenceParticipantRecovery()).toEqual([draftCopy("Grid")]);
  act(() => {
    discardCloseDrafts();
  });
  await expect(flushStrictQuiescence(quietDeps)).resolves.toBeUndefined();
  expect(collectQuiescenceParticipantRecovery()).toEqual([]);
});

// 戻った行（内容が土台と同じ）：厳格な終了処理で下書きが保存される。
it("同じ番号の行が内容も同じで戻ると、厳格な終了処理で下書きが保存される", async () => {
  const rows = rows0();
  const { save } = await openDirtyField(rows);
  store.setBeats("s1", [rows[0]], "load");
  store.setBeats("s1", rows, "load");
  await expect(flushStrictQuiescence(quietDeps)).resolves.toBeUndefined();
  expect(save).toHaveBeenCalledOnce();
  const [sceneId, args] = save.mock.calls[0]!;
  expect(sceneId).toBe("s1");
  expect(args).toMatchObject({
    baseVersion: 1,
    expectedTarget: { liveSceneFileBacked: false, sceneIncarnationId: "inc" },
  });
  const saved = JSON.parse(args.unplacedBeatsDoc) as ReturnType<typeof beat>[];
  expect(saved.map((row) => row.id)).toEqual(["b1", "b2"]);
  expect(textOf(saved[1]!)).toBe("Grid");
  expect(collectQuiescenceParticipantRecovery()).toEqual([]);
});

// 戻った行（内容が変わって戻った）：読込みが基点を新しい列にするので、開いた時の内容と DB の行が違い、changed で拒まれる。外の変更を上書きしない。破棄で通る。
it("同じ番号の行が内容を変えて戻ったら、開いた時の内容と違うので changed で拒まれ、外の変更を上書きしない（破棄で通る）", async () => {
  const rows = rows0();
  const { save } = await openDirtyField(rows);
  const changed = [rows[0], beat("b2", "別窓")];
  dbBeats = changed;
  store.setBeats("s1", [rows[0]], "load");
  store.setBeats("s1", changed, "load");
  recordUnplacedBeatBasis("s1", 1, beatDocOf(changed));
  const failed = await strictFailure();
  expect(failed).toBeInstanceOf(StrictQuiescenceError);
  expect(innerReasons(failed)).toEqual([
    "Grid Beat write is rejected: changed",
  ]);
  expect(save).not.toHaveBeenCalled();
  expect(store.getBeats("s1")).toEqual(changed);
  expect(collectQuiescenceParticipantRecovery()).toEqual([draftCopy("Grid")]);
  act(() => {
    discardCloseDrafts();
  });
  await expect(flushStrictQuiescence(quietDeps)).resolves.toBeUndefined();
  expect(save).not.toHaveBeenCalled();
  expect(store.getBeats("s1")).toEqual(changed);
});

// 背景の書込み（カードが外れる時）も、読込みの基点で同じ照合を受け、changed で拒まれて外の変更を上書きしない。
it("内容を変えて戻った行のカードが外れる時の背景の書込みも、拒まれて上書きしない", async () => {
  const rows = rows0();
  const { view, save } = await openDirtyField(rows);
  const changed = [rows[0], beat("b2", "別窓")];
  dbBeats = changed;
  store.setBeats("s1", changed, "load");
  recordUnplacedBeatBasis("s1", 1, beatDocOf(changed));
  await act(async () => {
    view.unmount();
  });
  const failed = await strictFailure();
  expect(failed).toBeInstanceOf(StrictQuiescenceError);
  expect(innerReasons(failed)).toEqual([
    "Grid Beat write is rejected: changed",
  ]);
  expect(save).not.toHaveBeenCalled();
  expect(store.getBeats("s1")).toEqual(changed);
  expect(collectQuiescenceParticipantRecovery()).toEqual([draftCopy("Grid")]);
  act(() => {
    discardCloseDrafts();
  });
  await expect(flushStrictQuiescence(quietDeps)).resolves.toBeUndefined();
  expect(save).not.toHaveBeenCalled();
});

// 読込みの途中の一時的な不在（同じ同期内に消えて戻る）：欄が残り、blur で保存できる。
it("読込みの途中の一時的な不在（同じ同期内に消えて戻る）では、欄が残り、blur で保存できる", async () => {
  const rows = rows0();
  const { view, field, save } = await openDirtyField(rows);
  store.setBeats("s1", [], "load");
  store.setBeats("s1", rows, "load");
  expect(view.queryByRole("textbox")).toBe(field);
  await act(async () => {
    fireEvent.blur(field);
  });
  expect(save).toHaveBeenCalledOnce();
  expect(view.queryByRole("textbox")).toBeNull();
  await expect(flushStrictQuiescence(quietDeps)).resolves.toBeUndefined();
  expect(collectQuiescenceParticipantRecovery()).toEqual([]);
});
