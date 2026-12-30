// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import i18next, { changeUiLanguage } from "@/lib/i18n";
import * as api from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { registerDeleteConfirmGate } from "@/features/tree/deleteConfirmGate";
import { useExternalRootStore } from "../externalRootStore";
import MissingScenesNotice from "./MissingScenesNotice";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/features/editor/stickies/editorStickyApi", () => ({
  listEditorStickies: vi.fn().mockResolvedValue([]),
}));
const trash = vi.hoisted(() => ({ enabled: true }));
vi.mock("@/features/settings/useSettingControl", () => ({
  useSettingBoolean: (key: string) => ({
    value: key === "trashBin.enabled" && trash.enabled,
  }),
}));
const projectId = "default-project";
function scene(id: string) {
  return {
    id,
    projectId,
    title: `題${id}`,
    nodeType: "scene",
    parentId: "folder",
    sourceUri: `external-root://r/dir/${id}.md`,
    sourceMtime: "old",
    archivedAt: "2026-01-01",
  } as api.TreeNode;
}
let rows: api.TreeNode[];
const reload = vi.fn();

beforeEach(async () => {
  vi.clearAllMocks();
  await changeUiLanguage("ja");
  trash.enabled = true;
  rows = [scene("a"), scene("b"), scene("c")];
  vi.spyOn(api, "listArchivedScenes").mockImplementation(async () =>
    rows.filter((row) => row.archivedAt),
  );
  vi.spyOn(api, "getNode").mockImplementation(async (id) =>
    rows.find((row) => row.id === id),
  );
  vi.spyOn(api, "updateNode").mockImplementation(async (id, patch) => {
    const row = rows.find((n) => n.id === id)!;
    Object.assign(row, patch);
    return row;
  });
  useExternalRootStore.setState({
    isInitialized: true,
    roots: [{ id: "r", path: "dir", label: "dir" }],
  });
  useTreeStore.setState({
    projectId,
    hydratedProjectId: projectId,
    hydratedWorkspaceOpenRevision: null,
    nodes: [
      {
        ...scene("root"),
        parentId: null,
        archivedAt: null,
        sortOrder: "a1",
        nodeType: "folder",
      },
    ],
    reloadTreeOrThrow: reload,
  });
});
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await changeUiLanguage("ja");
});

const view = async () =>
  fireEvent.click(await screen.findByText("シーンを見る"));
const keep = "アプリの中に残す";
const message =
  "外部フォルダでファイルが見つからなくなったシーンが 3 件あります。";

it("同期前は保管行を読まない", () => {
  useExternalRootStore.setState({ isInitialized: false });
  render(<MissingScenesNotice />);
  expect(api.listArchivedScenes).not.toHaveBeenCalled();
});

it("起動後の同期で保管した場面も知らせる", async () => {
  const file = { ...scene("x"), archivedAt: null, nodeType: "scene" as const };
  rows = [file];
  useTreeStore.setState({ nodes: [file] });
  render(<MissingScenesNotice />);
  await waitFor(() => expect(api.listArchivedScenes).toHaveBeenCalledOnce());
  rows = [scene("x")];
  act(() => useTreeStore.setState({ nodes: [] }));
  await screen.findByText("シーンを見る");
});

it("同期で表示された場面は知らせの件数に含めない", async () => {
  render(<MissingScenesNotice />);
  await screen.findByText(message);
  rows[0] = { ...rows[0]!, archivedAt: null };
  act(() =>
    useTreeStore.setState({ nodes: [{ ...rows[0]!, nodeType: "scene" }] }),
  );
  await screen.findByText(
    "外部フォルダでファイルが見つからなくなったシーンが 2 件あります。",
  );
});

it("対象がなければ表示しない", async () => {
  rows = [
    { ...scene("x"), sourceUri: "local" },
    { ...scene("y"), sourceUri: "external-root://r/.mount" },
  ];
  render(<MissingScenesNotice />);
  await waitFor(() =>
    expect(api.listArchivedScenes).toHaveBeenCalledWith(projectId),
  );
  expect(screen.queryByText("シーンを見る")).toBeNull();
});

it("知らせから全件を一覧順に作品直下の末尾へ置く", async () => {
  render(<MissingScenesNotice />);
  await screen.findByText(message);
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByText(keep));
  await waitFor(() =>
    expect(toast.success).toHaveBeenCalledWith(
      "3 件のシーンをアプリの中に残しました。",
    ),
  );
  expect(rows).toMatchObject(
    ["a2", "a3", "a4"].map((sortOrder) => ({
      archivedAt: null,
      sourceUri: null,
      sourceMtime: null,
      parentId: null,
      sortOrder,
    })),
  );
  expect(reload).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(message)).toBeNull();
});

it("途中で書けなければ済んだ件数を伝え、残りから再開できる", async () => {
  const update = vi.mocked(api.updateNode);
  update
    .mockImplementationOnce(update.getMockImplementation()!)
    .mockRejectedValueOnce(new Error());
  render(<MissingScenesNotice />);
  fireEvent.click(await screen.findByText(keep));
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith("エラーが発生しました"),
  );
  expect(toast.success).toHaveBeenCalledWith(
    "1 件のシーンをアプリの中に残しました。",
  );
  expect(reload).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledTimes(2);
  await view();
  await screen.findByText("題b");
  expect(screen.queryByText("題a")).toBeNull();
  expect(screen.getByText("題c")).toBeTruthy();
  fireEvent.click(screen.getByText("閉じる"));
  fireEvent.click(await screen.findByText(keep));
  await waitFor(() =>
    expect(update.mock.calls.map(([id]) => id)).toEqual(["a", "b", "b", "c"]),
  );
});

it("一覧の題と相対位置を表示し、選んだ行だけを残す", async () => {
  render(<MissingScenesNotice />);
  await view();
  const dialog = await screen.findByRole("dialog", {
    name: "見つからなくなったシーン",
  });
  expect(dialog).toHaveTextContent(
    "要らないシーンはここで削除できます。削除したシーンはゴミ箱に入ります。",
  );
  const row = within(screen.getByText("題b").closest("li")!);
  expect(row.getByText("dir/b.md")).toBeTruthy();
  expect(row.getByText("削除")).toBeTruthy();
  fireEvent.click(row.getByText(keep));
  await waitFor(() => expect(screen.queryByText("題b")).toBeNull());
  expect(rows.map((n) => n.archivedAt)).toEqual([
    "2026-01-01",
    null,
    "2026-01-01",
  ]);
  fireEvent.click(screen.getByText("閉じる"));
  fireEvent.click(await screen.findByLabelText("知らせを閉じる"));
  expect(screen.queryByText("シーンを見る")).toBeNull();
});

it("ゴミ箱を使わない設定と空の一覧を表示する", async () => {
  trash.enabled = false;
  rows = [scene("a")];
  render(<MissingScenesNotice />);
  await view();
  const list = await screen.findByRole("dialog");
  expect(list).toHaveTextContent(
    "要らないシーンはここで削除できます。ゴミ箱を使わない設定のため、削除したシーンはゴミ箱に入りません。",
  );
  fireEvent.click(within(list).getByText(keep));
  await screen.findByText("見つからなくなったシーンはありません。");
});

it("削除の中断は何もせず、書けない場合だけエラーを伝える", async () => {
  const gate = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  registerDeleteConfirmGate(gate);
  const snapshot = vi
    .spyOn(api, "loadTreeNodeRestoreSnapshot")
    .mockResolvedValue({
      content: "{}",
      sourceUri: rows[0]!.sourceUri,
      sourceMtime: null,
      restoreState: {},
    });
  const remove = vi.spyOn(api, "deleteNode").mockRejectedValue(new Error());
  render(<MissingScenesNotice />);
  await view();
  const button = (await screen.findAllByText("削除"))[0]!;
  fireEvent.click(button);
  await waitFor(() => expect(button).toBeEnabled());
  expect(snapshot).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith("エラーが発生しました"),
  );
  expect(remove).toHaveBeenCalledTimes(1);
  expect(screen.getByText("題a")).toBeTruthy();
});

it("一覧を閉じた後の取り消しで保管中の件数を読み直す", async () => {
  rows = [scene("a")];
  useGlobalHistoryStore.getState().clear();
  registerDeleteConfirmGate(async () => true);
  vi.spyOn(api, "loadTreeNodeRestoreSnapshot").mockResolvedValue({
    content: "{}",
    sourceUri: rows[0]!.sourceUri,
    sourceMtime: null,
    restoreState: {},
  });
  vi.spyOn(api, "deleteNode").mockImplementation(async () => {
    rows = [];
    return {
      changeEventUid: "event",
      maintenanceTransactionId: "tx",
      undoJournalId: "journal",
      deletedIds: ["a"],
    };
  });
  vi.spyOn(api, "findNodeIdBySourceUri").mockResolvedValue(null);
  vi.spyOn(api, "createNode").mockImplementation(async () => {
    rows = [scene("a")];
    return rows[0]!;
  });
  render(<MissingScenesNotice />);
  await view();
  fireEvent.click(await screen.findByText("削除"));
  await screen.findByText("見つからなくなったシーンはありません。");
  fireEvent.click(screen.getByText("閉じる"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await act(() => useGlobalHistoryStore.getState().undo());
  const notice =
    "外部フォルダでファイルが見つからなくなったシーンが 1 件あります。";
  await screen.findByText(notice);
  await act(() => useGlobalHistoryStore.getState().redo());
  await waitFor(() => expect(screen.queryByText(notice)).toBeNull());
  expect(api.deleteNode).toHaveBeenCalledTimes(2);
  await act(() => useGlobalHistoryStore.getState().undo());
  await screen.findByText(notice);
  expect(api.createNode).toHaveBeenCalledTimes(2);
  expect(api.createNode).toHaveBeenLastCalledWith(
    expect.objectContaining({ sourceUri: scene("a").sourceUri }),
    expect.anything(),
  );
  expect(useTreeStore.getState().nodes.map((row) => row.id)).toEqual(["root"]);
});

it("削除の確認中に同期で表示された場面には操作しない", async () => {
  registerDeleteConfirmGate(async () => {
    rows[0] = { ...rows[0]!, archivedAt: null };
    return true;
  });
  const remove = vi.spyOn(api, "deleteNode").mockResolvedValue(undefined);
  render(<MissingScenesNotice />);
  await view();
  fireEvent.click((await screen.findAllByText("削除"))[0]!);
  await waitFor(() => expect(screen.queryByText("題a")).toBeNull());
  expect(remove).not.toHaveBeenCalled();
});

it("英語の件数・見出し・操作・案内を表示する", async () => {
  await changeUiLanguage("en");
  rows = [scene("a")];
  render(<MissingScenesNotice />);
  await screen.findByText(
    "1 scene from external folders can no longer be found.",
  );
  expect(screen.getByLabelText("Dismiss notice")).toBeTruthy();
  fireEvent.click(screen.getByText("View scenes"));
  const list = await screen.findByRole("dialog", { name: "Missing scenes" });
  expect(list).toHaveTextContent(
    "You can delete scenes you don't need here. Deleted scenes go to the Trash.",
  );
  expect(within(list).getByText("Delete")).toBeTruthy();
  fireEvent.click(within(list).getByText("Keep in app"));
  await screen.findByText("There are no missing scenes.");
  expect(toast.success).toHaveBeenCalledWith("Kept 1 scene in the app.");
  fireEvent.click(screen.getByText("Close"));
  expect(i18next.t("externalMount.missingScenes.notice", { count: 3 })).toBe(
    "3 scenes from external folders can no longer be found.",
  );
  expect(i18next.t("externalMount.missingScenes.kept", { count: 3 })).toBe(
    "Kept 3 scenes in the app.",
  );
  expect(i18next.t("externalMount.missingScenes.noTrash")).toBe(
    "You can delete scenes you don't need here. The trash is turned off, so deleted scenes will not go to the trash.",
  );
  expect(
    i18next.t("externalMount.missingScenes.returnedOne", { title: "X" }),
  ).toBe(
    'The missing scene "X" is back with the text from the file. The previous text is in Revision History.',
  );
});
