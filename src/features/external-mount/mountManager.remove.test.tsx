// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { db } from "@/db/client";
import { editorStickies, treeNodes } from "@/db/schema";
import * as treeApi from "@/features/tree/api";
import {
  loadEditorStickies,
  useEditorStickyStore,
} from "@/features/editor/stickies/editorStickyStore";
import { generateExport } from "@/features/export/exportEngine";
import { loadContentMap } from "@/features/export/exportDataService";
import { DEFAULT_EXPORT_SETTINGS } from "@/features/export/types";
import { Editor } from "@tiptap/core";
import { getFileBackedEditorExtensions } from "./fileBackedEditorExtensions";
import * as settings from "@/features/settings/api";
import { registerDeleteConfirmGate } from "@/features/tree/deleteConfirmGate";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { cmpKeys } from "@/features/tree/fractionalIndex";
import {
  hasPendingOrFailedAutoSaveForDocument,
  useAutoSave,
} from "@/hooks/useAutoSave";
import i18next, { ensureLocale } from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import * as mountApi from "./api";
import { MountListDialog } from "./components/MountListDialog";
import { rememberDiskContent } from "./diskContentBaseline";
import { useExternalRootStore } from "./externalRootStore";
import { markdownToPmJson } from "./markdownBridge";
import {
  _resetMountAuthorityForTests,
  addExternalMount,
  handleFileEvent,
  initializeExternalMounts,
  loadRootsFromSettings,
  removeExternalMount,
  resolveReloadConflict,
  saveRootsToSettings,
} from "./mountManager";
import { buildMountFolderUri, buildSourceUri } from "./sourceUri";
import {
  _resetWriteBackTimers,
  hasPendingWriteBack,
  scheduleWriteBack,
} from "./writeBack";

vi.mock("./api", () => ({
  registerMount: vi.fn(),
  unregisterMount: vi.fn(),
  writeExternalFile: vi.fn(),
  readExternalFile: vi.fn(),
  getExternalFileMtime: vi.fn(),
  scanMount: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleSceneIndex: vi.fn(),
}));

const { getNode, listNodes, saveSceneContent } = treeApi;
const projectId = "default-project";
const root = { id: "root", path: "/mounted", label: "原稿" };
const file = {
  relPath: "01-first.md",
  content: "本文\n",
  mtime: "2026-05-24T12:00:00.000Z",
  contentHash: "hash",
};
const uri = buildSourceUri(root.id, file.relPath);
const pm = (text: string) => JSON.stringify(markdownToPmJson(text));
const unsaved = i18next.t("externalMount.toast.unsavedScenes");
let sceneId: string;

beforeEach(async () => {
  publishCurrentProjectId(projectId);
  await db.delete(treeNodes);
  await saveRootsToSettings([root]);
  vi.mocked(mountApi.readExternalFile).mockResolvedValue(file.content);
  vi.mocked(mountApi.getExternalFileMtime).mockResolvedValue(file.mtime);
  vi.mocked(mountApi.registerMount).mockResolvedValue({
    files: [file],
    dirs: [],
  });
  await initializeExternalMounts();
  sceneId = (await listNodes(projectId)).find((n) => n.sourceUri === uri)!.id;
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  _resetWriteBackTimers();
  _resetMountAuthorityForTests();
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
});

it("起動後に解除すると章・本文・ビート・付箋を保ち、保管した場面も一覧に並ぶ", async () => {
  const folder = (await listNodes(projectId)).find(
    (n) => n.sourceUri === buildMountFolderUri(root.id),
  )!;
  const beats = JSON.stringify([{ id: "b", text: "ビート" }]);
  await saveSceneContent(sceneId, {
    content: pm(file.content),
    unplacedBeatsDoc: beats,
  });
  await db.insert(editorStickies).values({
    id: "sticky",
    projectId,
    treeNodeId: sceneId,
    documentKey: `tree:file:${sceneId}`,
    body: pm("付箋"),
  });
  const otherUri = buildSourceUri("root-other", file.relPath);
  await db.insert(treeNodes).values([
    {
      id: "archived",
      projectId,
      nodeType: "scene",
      parentId: folder.id,
      title: "保管",
      sortOrder: "a1",
      sourceUri: buildSourceUri(root.id, "02.md"),
      archivedAt: file.mtime,
      content: pm("保管した本文"),
    },
    {
      id: "other",
      projectId,
      nodeType: "scene",
      title: "別",
      sortOrder: "a2",
      sourceUri: otherUri,
    },
  ]);
  const patch = vi.spyOn(treeApi, "updateNode");
  const saveSetting = vi.spyOn(settings, "setProjectSetting");
  await removeExternalMount(root.id);

  expect(patch).toHaveBeenCalledExactlyOnceWith(folder.id, {
    sourceUri: null,
    sourceMtime: null,
    archivedAt: null,
  });
  expect(saveSetting).not.toHaveBeenCalled();
  expect(mountApi.unregisterMount).toHaveBeenCalledExactlyOnceWith(root.id);
  expect(mountApi.writeExternalFile).not.toHaveBeenCalled();
  expect(await loadRootsFromSettings()).toEqual([]);
  expect(useExternalRootStore.getState().roots).toEqual([]);
  expect(await getNode(folder.id)).toMatchObject({
    nodeType: "folder",
    title: root.label,
    sourceUri: null,
  });
  expect(await getNode(sceneId)).toMatchObject({
    parentId: folder.id,
    content: pm(file.content),
    unplacedBeatsDoc: beats,
    sourceUri: null,
    sourceMtime: null,
  });
  expect(await db.select().from(editorStickies)).toMatchObject([
    {
      id: "sticky",
      treeNodeId: sceneId,
      documentKey: `tree:database:${sceneId}`,
      body: pm("付箋"),
    },
  ]);
  expect(await getNode("archived")).toMatchObject({
    archivedAt: null,
    sourceUri: null,
    content: pm("保管した本文"),
  });
  expect(useTreeStore.getState().nodes.map((n) => n.id)).toContain("archived");
  expect((await getNode("other"))?.sourceUri).toBe(otherUri);
  expect(toast.success).toHaveBeenCalledWith(
    i18next.t("externalMount.toast.removed"),
  );
  await handleFileEvent({
    rootId: root.id,
    relPath: file.relPath,
    kind: "changed",
  });
  expect(mountApi.readExternalFile).not.toHaveBeenCalled();
});

it("読み込み済みの付箋は解除後の本文にまとめて並ぶ", async () => {
  const fileKey = { kind: "tree", storage: "file", id: sceneId } as const;
  const dbKey = { ...fileKey, storage: "database" } as const;
  const store = useEditorStickyStore.getState;
  for (const key of [dbKey, fileKey]) {
    await loadEditorStickies(projectId, key);
    await store().create(projectId, key, {
      body: pm(key.storage),
      inlineOffset: 10,
      blockOffset: 20,
    });
  }
  await removeExternalMount(root.id);
  expect(store().getForDocument(projectId, fileKey)).toEqual([]);
  expect(
    store()
      .getForDocument(projectId, dbKey)
      .map((s) => s.body)
      .sort(),
  ).toEqual([pm("database"), pm("file")]);
});

it("解除後は同名の大小文字違いも表示順に並び、間に移動できる", async () => {
  const parentId = (await getNode(sceneId))!.parentId!;
  await db.insert(treeNodes).values(
    ["01-First.md", "03.md"].map((name) => ({
      id: name,
      projectId,
      parentId,
      nodeType: "scene" as const,
      title: name,
      sortOrder: name.toLowerCase(),
      sourceUri: buildSourceUri(root.id, name),
    })),
  );
  await removeExternalMount(root.id);
  const order = async () =>
    (await listNodes(projectId, parentId))
      .sort((a, b) => cmpKeys(a.sortOrder, b.sortOrder))
      .map((n) => n.id);
  expect(await order()).toEqual([sceneId, "01-First.md", "03.md"]);
  await useTreeStore.getState().moveNode("03.md", parentId, sceneId);
  expect(await order()).toEqual([sceneId, "03.md", "01-First.md"]);
});

async function startOffline() {
  vi.mocked(mountApi.registerMount).mockRejectedValueOnce(new Error("offline"));
  await initializeExternalMounts();
  expect(useExternalRootStore.getState().missingRoots).toEqual([root]);
  vi.clearAllMocks();
}

it("起動時に不在だったフォルダも保存済みなら解除する", async () => {
  await startOffline();
  await removeExternalMount(root.id);
  expect(useExternalRootStore.getState().missingRoots).toEqual([]);
  expect(await loadRootsFromSettings()).toEqual([]);
  expect(await getNode(sceneId)).toMatchObject({
    sourceUri: null,
    content: pm(file.content),
  });
  expect(mountApi.writeExternalFile).not.toHaveBeenCalled();
  expect(toast.success).toHaveBeenCalledWith(
    i18next.t("externalMount.toast.removed"),
  );
});

it.each([
  ["予約中", false],
  ["失敗の後", true],
])(
  "見つからないフォルダの書き出し待ち（%s）は、本文を DB に残して解除し、ファイルへ書き出さない",
  async (_label, attempted) => {
    await startOffline();
    vi.useFakeTimers();
    const content = pm("編集した本文");
    await saveSceneContent(sceneId, { content });
    scheduleWriteBack(sceneId, uri, content);
    if (attempted) {
      rememberDiskContent(sceneId, uri, file.content);
      vi.mocked(mountApi.writeExternalFile).mockRejectedValueOnce(
        new Error("unknown external root"),
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mountApi.writeExternalFile).toHaveBeenCalledOnce();
      vi.mocked(mountApi.writeExternalFile).mockClear();
    }

    await removeExternalMount(root.id);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(mountApi.writeExternalFile).not.toHaveBeenCalled();
    expect(hasPendingWriteBack(sceneId)).toBe(false);
    expect(await loadRootsFromSettings()).toEqual([]);
    expect(await getNode(sceneId)).toMatchObject({ sourceUri: null, content });
    expect(toast.success).toHaveBeenCalledWith(
      i18next.t("externalMount.toast.removed"),
    );
    const saved = await treeApi.loadSceneContent(sceneId);
    const editor = new Editor({
      extensions: getFileBackedEditorExtensions(),
      content: JSON.parse(saved),
    });
    try {
      editor.commands.selectAll();
      const { from, to } = editor.state.selection;
      expect(editor.state.doc.textBetween(from, to)).toBe("編集した本文");
    } finally {
      editor.destroy();
    }
    expect(
      generateExport({
        nodes: useTreeStore.getState().nodes,
        checkedIds: new Set([sceneId]),
        contentMap: await loadContentMap(),
        settings: DEFAULT_EXPORT_SETTINGS,
      }),
    ).toContain("編集した本文");
  },
);

it("見つからないフォルダは、未保存の編集を DB に保存してから解除する", async () => {
  await startOffline();
  vi.useFakeTimers();
  const content = pm("保存を待つ本文");
  scheduleEditorSave(async () => {
    await saveSceneContent(sceneId, { content });
    scheduleWriteBack(sceneId, uri, content);
  });
  await removeExternalMount(root.id);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await treeApi.loadSceneContent(sceneId)).toBe(content);
  expect((await getNode(sceneId))?.sourceUri).toBeNull();
  expect(await loadRootsFromSettings()).toEqual([]);
  expect(mountApi.writeExternalFile).not.toHaveBeenCalled();
  expect(hasPendingWriteBack(sceneId)).toBe(false);
});

it("見つからないフォルダの未保存の編集を DB に保存できない時は、解除せず下書きを残す", async () => {
  await startOffline();
  const editor = scheduleEditorSave(async () => {
    throw new Error("busy");
  });
  try {
    await removeExternalMount(root.id);
    await expectStillMounted();
    expect(
      hasPendingOrFailedAutoSaveForDocument({
        kind: "tree",
        id: sceneId,
        storage: "file",
      }),
    ).toBe(true);
    expect(mountApi.writeExternalFile).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(unsaved);
  } finally {
    editor.cancel();
  }
});

it("見つからないフォルダの DB への保存が待ち時間を過ぎた時は解除しない", async () => {
  await startOffline();
  vi.useFakeTimers();
  let finish!: () => void;
  scheduleEditorSave(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const removing = removeExternalMount(root.id);
  await vi.advanceTimersByTimeAsync(10_001);
  await removing;
  expect(toast.error).toHaveBeenCalledWith(unsaved);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  await expectStillMounted();
});

it("見つからないフォルダの解除の書込みを断られた時は、書き出し待ちを残す", async () => {
  await startOffline();
  vi.useFakeTimers();
  scheduleWriteBack(sceneId, uri, pm("編集した本文"));
  vi.spyOn(treeApi, "updateNode").mockRejectedValueOnce(new Error("busy"));
  await expect(removeExternalMount(root.id)).rejects.toThrow("busy");
  expect(hasPendingWriteBack(sceneId)).toBe(true);
  await expectStillMounted(1);
});

it("監視を再開した時の走査で新しい場面と本文を照合する", async () => {
  vi.spyOn(treeApi, "updateNode").mockRejectedValueOnce(new Error("busy"));
  const changed = { ...file, content: "編集後\n" };
  vi.mocked(mountApi.registerMount).mockResolvedValueOnce({
    files: [changed, { ...file, relPath: "new.md" }],
    dirs: [],
  });
  vi.mocked(mountApi.readExternalFile).mockResolvedValueOnce(changed.content);
  await expect(removeExternalMount(root.id)).rejects.toThrow("busy");
  expect(await treeApi.loadSceneContent(sceneId)).toBe(pm(changed.content));
  expect(useTreeStore.getState().nodes.map((n) => n.sourceUri)).toContain(
    buildSourceUri(root.id, "new.md"),
  );
});

it("解除の書込みを断られた時は設定から監視を再開し、再度解除できる", async () => {
  const before = await listNodes(projectId);
  useExternalRootStore.setState({ roots: [{ ...root, path: "/old" }] });
  const patch = vi
    .spyOn(treeApi, "updateNode")
    .mockRejectedValueOnce(new Error("busy"));
  await expect(removeExternalMount(root.id)).rejects.toThrow("busy");
  expect(patch).toHaveBeenCalledOnce();
  expect(await loadRootsFromSettings()).toEqual([root]);
  expect(useExternalRootStore.getState().roots).toEqual([root]);
  expect(mountApi.registerMount).toHaveBeenCalledExactlyOnceWith(
    root.id,
    root.path,
    root.label,
  );
  expect(useExternalRootStore.getState().missingRoots).toEqual([]);
  expect(toast.success).not.toHaveBeenCalled();
  for (const { id, sourceUri, sourceMtime, archivedAt } of before) {
    expect(await getNode(id)).toMatchObject({
      sourceUri,
      sourceMtime,
      archivedAt,
    });
  }
  await removeExternalMount(root.id);
  expect(await loadRootsFromSettings()).toEqual([]);
});

it("監視停止の応答を受け取れない時も設定から監視を再開する", async () => {
  vi.mocked(mountApi.unregisterMount).mockRejectedValueOnce(
    new Error("response"),
  );
  const patch = vi.spyOn(treeApi, "updateNode");
  await expect(removeExternalMount(root.id)).rejects.toThrow("response");
  expect(patch).not.toHaveBeenCalled();
  expect(mountApi.registerMount).toHaveBeenCalledExactlyOnceWith(
    root.id,
    root.path,
    root.label,
  );
  expect((await getNode(sceneId))?.sourceUri).toBe(uri);
});

it("再登録できない時は設定を保ち、利用できない登録として示す", async () => {
  vi.spyOn(treeApi, "updateNode").mockRejectedValueOnce(new Error("busy"));
  vi.mocked(mountApi.registerMount).mockRejectedValueOnce(new Error("offline"));
  await expect(removeExternalMount(root.id)).rejects.toThrow(
    "Mount recovery failed",
  );
  expect(await loadRootsFromSettings()).toEqual([root]);
  expect(useExternalRootStore.getState().missingRoots).toEqual([root]);
  expect((await getNode(sceneId))?.sourceUri).toBe(uri);
});

it("一覧の再読込の前に確定した設定を記録する", async () => {
  const record = vi.spyOn(settings, "recordProjectSettingChange");
  const reload = vi
    .spyOn(useTreeStore.getState(), "reloadTreeOrThrow")
    .mockRejectedValueOnce(new Error("reload"));
  await expect(removeExternalMount(root.id)).rejects.toThrow("reload");
  expect(record).toHaveBeenCalledExactlyOnceWith(
    projectId,
    "external.roots",
    "[]",
  );
  expect(record).toHaveBeenCalledBefore(reload);
  expect(mountApi.registerMount).not.toHaveBeenCalled();
});

it("取引が確定した後に応答を受け取れない時は監視を再開しない", async () => {
  const record = vi.spyOn(settings, "recordProjectSettingChange");
  const update = treeApi.updateNode;
  vi.spyOn(treeApi, "updateNode").mockImplementationOnce(async (...args) => {
    await update(...args);
    throw new Error("response");
  });
  await expect(removeExternalMount(root.id)).rejects.toThrow("response");
  expect(mountApi.registerMount).not.toHaveBeenCalled();
  expect(record).toHaveBeenCalledExactlyOnceWith(
    projectId,
    "external.roots",
    "[]",
  );
  expect(await loadRootsFromSettings()).toEqual([]);
  expect(useExternalRootStore.getState().roots).toEqual([]);
  expect((await getNode(sceneId))?.sourceUri).toBeNull();
  expect(toast.success).not.toHaveBeenCalled();
});

it("章も場面も残っていない時は監視を止めて登録だけを外す", async () => {
  await db.delete(treeNodes);
  const patch = vi.spyOn(treeApi, "updateNode");
  const saveSetting = vi.spyOn(settings, "setProjectSetting");
  // 変更の記録は設定の書込みが行うので、重ねて記録しない。
  const record = vi.spyOn(settings, "recordProjectSettingChange");
  await removeExternalMount(root.id);
  expect(mountApi.unregisterMount).toHaveBeenCalledExactlyOnceWith(root.id);
  expect(patch).not.toHaveBeenCalled();
  expect(await loadRootsFromSettings()).toEqual([]);
  expect(useExternalRootStore.getState().roots).toEqual([]);
  expect(saveSetting).toHaveBeenCalledExactlyOnceWith(
    projectId,
    "external.roots",
    "[]",
  );
  expect(record).not.toHaveBeenCalled();
  expect(toast.success).toHaveBeenCalledWith(
    i18next.t("externalMount.toast.removed"),
  );
});

it("行がない時の登録の削除に失敗したら監視を再開する", async () => {
  await db.delete(treeNodes);
  vi.spyOn(settings, "setProjectSetting").mockRejectedValueOnce(
    new Error("busy"),
  );
  await expect(removeExternalMount(root.id)).rejects.toThrow("busy");
  expect(mountApi.registerMount).toHaveBeenCalledExactlyOnceWith(
    root.id,
    root.path,
    root.label,
  );
  expect(await loadRootsFromSettings()).toEqual([root]);
  expect(toast.success).not.toHaveBeenCalled();
});

it("章の鍵が同じ親の別の項目と同じ時は別の鍵にする", async () => {
  const marker = (await listNodes(projectId)).find(
    (n) => n.sourceUri === buildMountFolderUri(root.id),
  )!;
  await db.insert(treeNodes).values({
    id: "beside",
    projectId,
    nodeType: "folder",
    title: "隣",
    sortOrder: marker.sortOrder,
  });
  await removeExternalMount(root.id);
  const beside = (await getNode("beside"))!;
  const detached = (await getNode(marker.id))!;
  expect(beside.sortOrder).toBe(marker.sortOrder);
  expect(detached.sortOrder).not.toBe(marker.sortOrder);
});

async function mountFolderNode() {
  return (await listNodes(projectId)).find(
    (n) => n.sourceUri === buildMountFolderUri(root.id),
  )!;
}

/** 結び付いた場面を別の章の中ほどへ移してから、印の章を消した状態にする。 */
async function moveSceneAndDeleteMountFolder() {
  const folder = await mountFolderNode();
  await db.insert(treeNodes).values([
    {
      id: "dest",
      projectId,
      nodeType: "folder",
      title: "移した先",
      sortOrder: "a5",
    },
    ...[
      ["before", "a1"],
      ["after", "a3"],
    ].map(([id, sortOrder]) => ({
      id,
      projectId,
      parentId: "dest",
      nodeType: "scene" as const,
      title: id,
      sortOrder,
    })),
  ]);
  // 通知の記録がそろうように、移動と削除は画面と同じ書込みを使う。
  await treeApi.updateNode(sceneId, { parentId: "dest", sortOrder: "a2" });
  await treeApi.deleteNode(folder.id, projectId);
  await useTreeStore.getState().loadTree(projectId);
}

const allIds = async () =>
  (await treeApi.listAllNodes(projectId)).map((n) => n.id).sort();
const movedTree = () => ["after", "before", "dest", sceneId].sort();
const orderInDest = async () =>
  (await listNodes(projectId, "dest"))
    .sort((a, b) => cmpKeys(a.sortOrder, b.sortOrder))
    .map((n) => n.id);

it.each([
  ["監視中", false],
  ["起動時に見つからない", true],
])(
  "印の章がなく場面を別の章へ移した後も解除でき、章は増えない（%s）",
  async (_label, offline) => {
    if (offline) await startOffline();
    await moveSceneAndDeleteMountFolder();
    await removeExternalMount(root.id);

    expect(await allIds()).toEqual(movedTree());
    expect(
      useTreeStore
        .getState()
        .nodes.map((n) => n.id)
        .sort(),
    ).toEqual(movedTree());
    expect(await orderInDest()).toEqual(["before", sceneId, "after"]);
    expect(await getNode(sceneId)).toMatchObject({
      nodeType: "scene",
      parentId: "dest",
      content: pm(file.content),
      sourceUri: null,
      sourceMtime: null,
      archivedAt: null,
    });
    expect(await loadRootsFromSettings()).toEqual([]);
    expect(useExternalRootStore.getState().roots).toEqual([]);
    expect(useExternalRootStore.getState().missingRoots).toEqual([]);
    expect(toast.success).toHaveBeenCalledWith(
      i18next.t("externalMount.toast.removed"),
    );
  },
);

it("印の章がなく章を用意できない時は、行と登録をそのままにする", async () => {
  await startOffline();
  await moveSceneAndDeleteMountFolder();
  vi.spyOn(treeApi, "createNode").mockRejectedValueOnce(new Error("busy"));
  await expect(removeExternalMount(root.id)).rejects.toThrow("busy");
  expect(await allIds()).toEqual(movedTree());
  await expectStillMounted(1);
});

it("章を用意した応答を受け取れない時も章は残らない", async () => {
  await startOffline();
  await moveSceneAndDeleteMountFolder();
  const create = treeApi.createNode;
  vi.spyOn(treeApi, "createNode").mockImplementationOnce(async (...args) => {
    await create(...args);
    throw new Error("response");
  });
  await expect(removeExternalMount(root.id)).rejects.toThrow("response");
  expect(await allIds()).toEqual(movedTree());
  await expectStillMounted(1);
});

it("印の章がない解除の書込みを断られても、用意した章は残らない", async () => {
  await startOffline();
  await moveSceneAndDeleteMountFolder();
  vi.spyOn(treeApi, "updateNode").mockRejectedValueOnce(new Error("busy"));
  await expect(removeExternalMount(root.id)).rejects.toThrow("busy");
  expect(await allIds()).toEqual(movedTree());
  await expectStillMounted(1);
  expect(await orderInDest()).toEqual(["before", sceneId, "after"]);

  await removeExternalMount(root.id);
  expect(await allIds()).toEqual(movedTree());
  expect(await loadRootsFromSettings()).toEqual([]);
});

it("監視中に解除の書込みを断られた時は、用意した章を消してから監視を再開する", async () => {
  await moveSceneAndDeleteMountFolder();
  const created = vi.spyOn(treeApi, "createNode");
  vi.spyOn(treeApi, "updateNode").mockRejectedValueOnce(new Error("busy"));
  await expect(removeExternalMount(root.id)).rejects.toThrow("busy");
  const [temporary, restored] = created.mock.calls.map(([data]) => data.id);
  expect(await getNode(temporary)).toBeFalsy();
  // 再開した走査は、今までどおり印の章を作って結び付いた場面をそこへ戻す。
  expect((await mountFolderNode()).id).toBe(restored);
  expect((await getNode(sceneId))?.parentId).toBe(restored);
  expect(await loadRootsFromSettings()).toEqual([root]);
});

it("確定の応答を受け取れない時も、用意した章は残らない", async () => {
  await moveSceneAndDeleteMountFolder();
  const update = treeApi.updateNode;
  vi.spyOn(treeApi, "updateNode").mockImplementationOnce(async (...args) => {
    await update(...args);
    throw new Error("response");
  });
  await expect(removeExternalMount(root.id)).rejects.toThrow("response");
  expect(await allIds()).toEqual(movedTree());
  expect((await getNode(sceneId))?.parentId).toBe("dest");
  expect(await loadRootsFromSettings()).toEqual([]);
  expect(mountApi.registerMount).not.toHaveBeenCalled();
});

it("用意した章に項目が入った時は、章ごと消さない", async () => {
  await startOffline();
  await moveSceneAndDeleteMountFolder();
  vi.spyOn(treeApi, "updateNode").mockImplementationOnce(async (id) => {
    await db.insert(treeNodes).values({
      id: "inside",
      projectId,
      parentId: id,
      nodeType: "scene",
      title: "中",
      sortOrder: "a0",
    });
    throw new Error("busy");
  });
  await expect(removeExternalMount(root.id)).rejects.toThrow("busy");
  const inside = await getNode("inside");
  expect(inside?.parentId).toBe((await mountFolderNode()).id);
});

it("用意した章が残ったままもう一度解除しても、章は二重にできない", async () => {
  await startOffline();
  await moveSceneAndDeleteMountFolder();
  vi.spyOn(treeApi, "updateNode").mockRejectedValueOnce(new Error("busy"));
  vi.spyOn(treeApi, "deleteNode").mockRejectedValueOnce(new Error("locked"));
  await expect(removeExternalMount(root.id)).rejects.toThrow("locked");
  const left = await mountFolderNode();
  const withLeft = [...movedTree(), left.id].sort();
  expect(await allIds()).toEqual(withLeft);

  const created = vi.spyOn(treeApi, "createNode");
  await removeExternalMount(root.id);
  // 残った章をそのまま印の章として使い、解除の後は普通の章になる。
  expect(created).not.toHaveBeenCalled();
  expect(await allIds()).toEqual(withLeft);
  expect(await getNode(left.id)).toMatchObject({ sourceUri: null });
  expect((await getNode(sceneId))?.parentId).toBe("dest");
  expect(await loadRootsFromSettings()).toEqual([]);
});

it("印の章がない時も、書き出せない下書きがあれば章を作らず解除しない", async () => {
  await moveSceneAndDeleteMountFolder();
  vi.mocked(mountApi.writeExternalFile).mockRejectedValueOnce(
    new Error("read only"),
  );
  scheduleWriteBack(sceneId, uri, pm("編集中"));
  const created = vi.spyOn(treeApi, "createNode");
  await removeExternalMount(root.id);
  expect(created).not.toHaveBeenCalled();
  expect(await allIds()).toEqual(movedTree());
  await expectStillMounted();
  expect(toast.error).toHaveBeenCalledWith(unsaved);
});

it("解除の後に消した印の章を取り消しで戻しても、つながりは戻らない", async () => {
  registerDeleteConfirmGate(async () => true);
  useGlobalHistoryStore.getState().clear();
  await useTreeStore.getState().loadTree(projectId);
  const folder = await mountFolderNode();
  await db.insert(treeNodes).values({
    id: "dest",
    projectId,
    nodeType: "folder",
    title: "移した先",
    sortOrder: "a5",
  });
  await useTreeStore.getState().loadTree(projectId);
  await useTreeStore.getState().moveNode(sceneId, "dest", null);
  expect(await useTreeStore.getState().deleteNode(folder.id)).toBe(true);
  expect(await getNode(folder.id)).toBeFalsy();

  await removeExternalMount(root.id);
  await useGlobalHistoryStore.getState().undo();
  const undone = await getNode(folder.id);
  expect(undone).toMatchObject({ title: root.label, sourceUri: null });
  expect(
    (await treeApi.listAllNodes(projectId)).filter((n) => n.sourceUri),
  ).toEqual([]);
  expect(await loadRootsFromSettings()).toEqual([]);
  expect(useExternalRootStore.getState().roots).toEqual([]);
});

it("同じフォルダをつなぎ直すと別の場面ができ、切り離した場面はそのまま", async () => {
  await removeExternalMount(root.id);
  const detached = await getNode(sceneId);
  vi.mocked(mountApi.registerMount).mockResolvedValueOnce({
    files: [{ ...file, content: "新しい本文\n" }],
    dirs: [],
  });
  await addExternalMount(root.path, root.label);
  const [next] = useExternalRootStore.getState().roots;
  const scenes = (await listNodes(projectId)).filter(
    (n) => n.nodeType === "scene",
  );
  expect(scenes).toHaveLength(2);
  const linked = scenes.find(
    (n) => n.sourceUri === buildSourceUri(next.id, file.relPath),
  )!;
  expect(linked.id).not.toBe(sceneId);
  expect((await getNode(linked.id))?.content).toBe(pm("新しい本文\n"));
  expect(detached?.sourceUri).toBeNull();
  expect(await getNode(sceneId)).toEqual(detached);
});

function scheduleEditorSave(save: () => Promise<void>) {
  const hook = renderHook(() =>
    useAutoSave(save, 60_000, {
      documentKey: () => ({ kind: "tree", id: sceneId, storage: "file" }),
    }),
  );
  act(() => {
    expect(hook.result.current.schedule()).toBe(true);
  });
  return hook.result.current;
}

it("対象の自動保存から生じた書き出しを監視中に終える", async () => {
  vi.useFakeTimers();
  scheduleWriteBack("outside", buildSourceUri("other", "a.md"), pm("別"));
  scheduleEditorSave(async () => scheduleWriteBack(sceneId, uri, pm("編集中")));
  await removeExternalMount(root.id);
  expect(mountApi.writeExternalFile).toHaveBeenCalledExactlyOnceWith(
    root.id,
    file.relPath,
    "編集中\n",
    file.content,
  );
  expect(mountApi.writeExternalFile).toHaveBeenCalledBefore(
    vi.mocked(mountApi.unregisterMount),
  );
  expect(hasPendingWriteBack("outside")).toBe(true);
  expect(hasPendingWriteBack(sceneId)).toBe(false);
});

it("保存の間に監視から加わった場面も一緒に切り離す", async () => {
  const added = { ...file, relPath: "new.md" };
  vi.mocked(mountApi.scanMount).mockResolvedValueOnce({
    files: [file, added],
    dirs: [],
  });
  scheduleEditorSave(() =>
    handleFileEvent({ rootId: root.id, relPath: added.relPath, kind: "added" }),
  );
  await removeExternalMount(root.id);
  const scenes = (await listNodes(projectId)).filter(
    (n) => n.nodeType === "scene",
  );
  expect(scenes).toHaveLength(2);
  expect(scenes.every((scene) => scene.sourceUri === null)).toBe(true);
});

// 接続できないフォルダは、解除の書込みの前に監視の解除を試す。
async function expectStillMounted(unregisterAttempts = 0) {
  expect(mountApi.unregisterMount).toHaveBeenCalledTimes(unregisterAttempts);
  expect(await loadRootsFromSettings(projectId)).toEqual([root]);
  expect(useExternalRootStore.getState().roots).toEqual([root]);
  expect((await getNode(sceneId))?.sourceUri).toBe(uri);
  expect(toast.success).not.toHaveBeenCalled();
}

it("書き出せない本文は登録と下書きを保って知らせる", async () => {
  vi.mocked(mountApi.writeExternalFile).mockRejectedValueOnce(
    new Error("read only"),
  );
  scheduleWriteBack(sceneId, uri, pm("編集中"));
  await removeExternalMount(root.id);
  await expectStillMounted();
  expect(hasPendingWriteBack(sceneId)).toBe(true);
  expect(toast.error).toHaveBeenCalledWith(unsaved);
});

it("自動保存ができない時も監視を続けて知らせる", async () => {
  const editor = scheduleEditorSave(async () => {
    throw new Error("busy");
  });
  try {
    await removeExternalMount(root.id);
    await expectStillMounted();
    expect(toast.error).toHaveBeenCalledWith(unsaved);
  } finally {
    editor.cancel();
  }
});

function enqueueConflict() {
  useExternalRootStore.getState().enqueueConflict({
    sceneId,
    rootId: root.id,
    relPath: file.relPath,
    incomingContent: "外",
    incomingMtime: file.mtime,
  });
}

it("保存中に届いた外部変更を確かめてから書き出しを判断する", async () => {
  vi.useFakeTimers();
  let finish!: (text: string) => void;
  vi.mocked(mountApi.readExternalFile).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  vi.mocked(mountApi.getExternalFileMtime).mockResolvedValueOnce(file.mtime);
  scheduleEditorSave(async () => {
    scheduleWriteBack(sceneId, uri, pm("編集中"));
    void handleFileEvent({
      rootId: root.id,
      relPath: file.relPath,
      kind: "changed",
    });
  });
  const removing = removeExternalMount(root.id);
  await vi.advanceTimersByTimeAsync(0);
  finish("外");
  await removing;
  expect(mountApi.writeExternalFile).not.toHaveBeenCalled();
  await expectStillMounted();
  expect(toast.error).toHaveBeenCalledWith(unsaved);
});

it("監視から届いた変更を読めない時は書き出しを急がず知らせる", async () => {
  vi.useFakeTimers();
  const busy = new Error("busy");
  vi.mocked(mountApi.readExternalFile).mockRejectedValueOnce(busy);
  const onError = vi.fn();
  scheduleEditorSave(async () => {
    scheduleWriteBack(sceneId, uri, pm("編集中"));
    await handleFileEvent({
      rootId: root.id,
      relPath: file.relPath,
      kind: "changed",
    }).catch(onError);
  });
  await removeExternalMount(root.id);
  expect(onError).toHaveBeenCalledWith(busy);
  await expectStillMounted();
  expect(mountApi.writeExternalFile).not.toHaveBeenCalled();
  expect(hasPendingWriteBack(sceneId)).toBe(true);
  expect(toast.error).toHaveBeenCalledWith(unsaved);
});

it("競合で残すと決めた本文の読み込み中も監視を続ける", async () => {
  enqueueConflict();
  let finish!: (text: string) => void;
  vi.spyOn(treeApi, "loadSceneContent").mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const resolving = resolveReloadConflict("keep-local");
  await removeExternalMount(root.id);
  finish(pm("編集中"));
  await resolving;
  await expectStillMounted();
  expect(hasPendingWriteBack(sceneId)).toBe(true);
  expect(toast.error).toHaveBeenCalledWith(unsaved);
});

it("競合に答えるまでは書き出さずに知らせる", async () => {
  enqueueConflict();
  await removeExternalMount(root.id);
  await expectStillMounted();
  expect(mountApi.writeExternalFile).not.toHaveBeenCalled();
  expect(useExternalRootStore.getState().conflicts).toHaveLength(1);
  expect(toast.error).toHaveBeenCalledWith(unsaved);
});

it("待ち時間を過ぎた自動保存が完了しても監視を続ける", async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const save = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  scheduleEditorSave(save);
  const removing = expect(
    removeExternalMount(root.id),
  ).resolves.toBeUndefined();
  await vi.advanceTimersByTimeAsync(10_001);
  await removing;
  expect(save).toHaveBeenCalledOnce();
  expect(toast.error).toHaveBeenCalled();
  finish();
  await vi.advanceTimersByTimeAsync(0);
  await expectStillMounted();
});

it("自動保存中に作品が替われば監視を続ける", async () => {
  scheduleEditorSave(async () => publishCurrentProjectId("next"));
  await expect(removeExternalMount(root.id)).rejects.toThrow();
  await expectStillMounted();
});

it("監視の応答時に作業場が替われば設定と行をそのままにする", async () => {
  vi.mocked(mountApi.unregisterMount).mockImplementationOnce(async () => {
    setCurrentWorkspaceIdentity({ path: "/other", openRevision: 2 });
  });
  await expect(removeExternalMount(root.id)).rejects.toThrow();
  expect(await loadRootsFromSettings(projectId)).toEqual([root]);
  expect((await getNode(sceneId))?.sourceUri).toBe(uri);
  expect(toast.success).not.toHaveBeenCalled();
});

async function openRemoveConfirm() {
  render(<MountListDialog open onClose={vi.fn()} />);
  fireEvent.click(
    screen.getByRole("button", { name: i18next.t("externalMount.remove") }),
  );
  const action = screen.getByRole("button", {
    name: i18next.t("externalMount.removeConfirmAction"),
  });
  await waitFor(() => expect(action).toBeEnabled());
  return action;
}

const confirmBody = i18next.t("externalMount.removeConfirmBody", {
  label: "原稿",
});
const archivedNote =
  "アーカイブされていたシーン（ファイルが外で削除された物など）も、一覧に出ます。";

it("確認画面は残るシーンを案内し、監視の解除ができない時も知らせる", async () => {
  vi.mocked(mountApi.unregisterMount).mockRejectedValueOnce(new Error("busy"));
  const action = await openRemoveConfirm();
  expect(screen.getByText(confirmBody)).toBeTruthy();
  expect(screen.queryByText(archivedNote)).toBeNull();
  fireEvent.click(action);
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith(i18next.t("common.error")),
  );
  expect(toast.success).not.toHaveBeenCalled();
});

it("保管したシーンがある時は、一覧に出ることも案内する", async () => {
  await db.insert(treeNodes).values({
    id: "archived",
    projectId,
    nodeType: "scene",
    title: "保管",
    sortOrder: "a1",
    sourceUri: buildSourceUri(root.id, "02.md"),
    archivedAt: file.mtime,
  });
  await openRemoveConfirm();
  expect(screen.getByText(confirmBody)).toBeTruthy();
  expect(screen.getByText(archivedNote)).toBeTruthy();
});

it("接続できないフォルダの確認画面は、書き出さないことを案内する", async () => {
  await startOffline();
  await openRemoveConfirm();
  expect(
    screen.getByText(
      i18next.t("externalMount.removeConfirmBodyUnreachable", {
        label: "原稿",
      }),
    ),
  ).toBeTruthy();
});

it("接続できないフォルダも監視の解除を試し、失敗しても解除する", async () => {
  await startOffline();
  vi.mocked(mountApi.unregisterMount).mockRejectedValueOnce(new Error("busy"));
  await removeExternalMount(root.id);
  expect(mountApi.unregisterMount).toHaveBeenCalledExactlyOnceWith(root.id);
  expect(await loadRootsFromSettings()).toEqual([]);
  expect((await getNode(sceneId))?.sourceUri).toBeNull();
  expect(toast.success).toHaveBeenCalledWith(
    i18next.t("externalMount.toast.removed"),
  );
});

it("英語でも残るシーンと書き出し待ちを案内する", async () => {
  await ensureLocale("en");
  const t = i18next.getFixedT("en");
  expect(t("externalMount.removeConfirmBody", { label: "Draft" })).toBe(
    'Disconnect "Draft". Its scenes stay in the app as ordinary scenes, detached from the folder. Edits not yet written are saved to their files first. Disconnecting does not delete any file.',
  );
  expect(
    t("externalMount.removeConfirmBodyUnreachable", { label: "Draft" }),
  ).toBe(
    "Disconnect \"Draft\". Its scenes stay in the app as ordinary scenes, detached from the folder. The folder can't be reached, so its files won't be updated before disconnecting. The text stays in the app, but the files may be out of date. Disconnecting does not delete any file.",
  );
  expect(t("externalMount.removeConfirmArchived")).toBe(
    "Archived scenes (such as those whose files were deleted) will also appear in the list.",
  );
  expect(t("externalMount.toast.unsavedScenes")).toBe(
    "Some scenes could not finish saving to their files, so the folder was not disconnected. If a file conflict is waiting, resolve it, then try again.",
  );
});
