// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { closeHistory } from "@tiptap/pm/history";
import { getTableColumns } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { projects, snippets } from "@/db/schema";
import {
  forgetDiskContents,
  rememberDiskContent,
} from "@/features/external-mount/diskContentBaseline";
import {
  _resetWriteBackTimers,
  hasPendingWriteBack,
} from "@/features/external-mount/writeBack";
import { useProjectStore } from "@/features/project/projectStore";
import { registerDeleteConfirmGate } from "@/features/tree/deleteConfirmGate";
import { SceneEditor } from "@/features/tree/SceneEditor";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import {
  flushAllAutoSaves,
  hasAnyPendingOrFailedAutoSave,
} from "@/hooks/useAutoSave";
import i18n from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { EditorPane } from "./EditorPane";
import { createEditorMutationGate } from "./document/mutationGate";
import { createLoadedEditorBinding } from "./document/types";
import {
  announcePersistedBinding,
  collectEditorRecoveryDrafts,
  saveScene,
} from "./editorSaveRegistry";
import {
  createEditorInstanceId,
  encodeDocumentKey,
} from "./document/documentKey";
import { defaultEditorDocumentServices } from "./document/saveEditorDocument";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import { BeatsHeader } from "./BeatsHeader";
import {
  append,
  doc,
  docText,
  editorIn,
  flush,
  holdWriteResponse,
  installSceneStorage,
} from "./sceneBodyDateSave.testSupport";
import {
  processExternalEventsForTest,
  stopExternalWriteFeed,
} from "@/features/concurrency/externalWriteFeed";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { treeDocumentKey } from "./document/treeDocumentStorage";
import { useEditorSessionStore } from "./editorSessionStore";
import { useSceneContentStore } from "./sceneContentStore";
import { useTabStore } from "./tabStore";

// 場面の読込みと切替の待ち（各 10 秒）が、CI なしの試験の上限 5 秒で切れないようにする。
vi.setConfig({ testTimeout: 60_000 });

vi.mock("@/application/externalWrites/externalWriteProjectors", () => ({
  getExternalWriteProjectors: () => ({}),
}));
vi.mock("@/components/ui/animated-overlay", () => ({
  AnimatedOverlay: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));
vi.mock("@/runtime/workspaceViewportContext", () => ({
  useWorkspaceViewportProfile: () => "wide",
}));
vi.mock("./Toolbar", () => ({ Toolbar: () => null }));
vi.mock("./SceneMetaPanel", () => ({ SceneMetaPanel: () => null }));

const scene = makeNodeData({ id: "scene-a", status: "draft", charCount: 8 });
const { id, projectId } = scene;
const added = " + latest";
const latest = "old body" + added;

// Drizzle は列名でなく SELECT 順に値を読む。
function selectRow(
  table: typeof snippets | typeof projects,
  row: Record<string, unknown>,
) {
  const record = Object.fromEntries(
    Object.entries(getTableColumns(table)).map(([key, column]) => [
      column.name,
      row[key] ?? null,
    ]),
  );
  return { ok: true, value: { rows: [record] } };
}

afterEach(() => {
  stopExternalWriteFeed();
  vi.restoreAllMocks();
  _resetWriteBackTimers();
  forgetDiskContents();
});

async function tabs(target: "database" | "file" | "snippet", fromFile = false) {
  const other = makeNodeData({
    id: "scene-b",
    status: "draft",
    sourceUri: target === "file" ? "external-root://root/b.md" : null,
  });
  const source = fromFile
    ? { ...scene, sourceUri: "external-root://root/a.md" }
    : scene;
  const path = "fixture.gdx";
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity({ path, openRevision: 1 });
  useWorkspaceStore.setState({
    activeWorkspaceId: path,
    activeWorkspacePath: path,
    workspaceOpenRevision: 1,
    workspaceHydrated: true,
    workspaceSwitchInProgress: false,
  });
  useProjectStore.setState({ currentProjectId: projectId });
  seedWritableProject();
  useTabStore.setState(useTabStore.getInitialState());
  useTreeStore.setState({
    projectId,
    activeSceneId: id,
    nodes: [source],
    scenes: [source],
  });
  useSceneContentStore.getState().resetForProject();

  const b = installSceneStorage(other, "[]");
  b.row.content = doc("next body");
  const storage = installSceneStorage(source, "[]");
  const disk = { text: "old body\n" };
  if (source.sourceUri) rememberDiskContent(id, source.sourceUri, disk.text);
  const invoke = vi.fn(
    async (
      command: string,
      args?: Parameters<typeof storage.bridge.invoke>[1] & { content?: string },
    ) => {
      if (args?.params?.includes(other.id)) {
        if (command === "db_execute" && args.sql?.includes('from "snippets"')) {
          return selectRow(snippets, {
            id: other.id,
            projectId,
            content: b.row.content,
            version: 0,
          });
        }
        return b.bridge.invoke(command, args);
      }
      if (command === "external_mount_read_file")
        return { ok: true, value: disk.text };
      if (command === "external_mount_write_file") {
        disk.text = args!.content!;
        return { ok: true, value: null };
      }
      if (command === "db_execute" && args?.sql?.includes('from "projects"')) {
        return selectRow(projects, {
          id: projectId,
          title: "fixture",
          language: "ja",
        });
      }
      // sourceMtime のみの patch は実装どおり baseVersion 省略可。fixture は必須なので補う。
      if (
        command === "tree_node_patch" &&
        args?.payload?.baseVersion === undefined &&
        Object.keys(args?.payload?.patch ?? {}).join() === "sourceMtime"
      ) {
        return storage.bridge.invoke(command, {
          payload: { ...args?.payload, baseVersion: storage.row.version },
        });
      }
      return storage.bridge.invoke(command, args);
    },
  );
  vi.stubGlobal("grimodex", { ...storage.bridge, invoke });
  if (target === "snippet") {
    useTabStore.getState().openSnippetTab(other.id);
  } else {
    useTreeStore.setState({ nodes: [source, other], scenes: [source, other] });
    useTabStore.getState().openPinned(other.id);
  }
  useTabStore.getState().openPinned(id);
  const { container } = render(<SceneEditor />);
  // 最初の読込みと次のタブの読込みは、混んだ機械では既定の 1 秒に収まらない。
  await waitFor(() => expect(editorIn(container).isEditable).toBe(true), {
    timeout: 10_000,
  });
  const editor = editorIn(container);
  expect(editor.getText()).toBe("old body");
  append(editor, added);
  expect(editor.getText()).toBe(latest);
  expect(storage.bodyWrites()).toHaveLength(0);
  const tab = (key: string) =>
    container.querySelector<HTMLElement>(`[data-editor-tab-id="${key}"]`)!;
  const switchTab = () => fireEvent.click(tab(other.id));
  const expectNextBody = () =>
    waitFor(() => expect(editorIn(container).getText()).toBe("next body"), {
      timeout: 10_000,
    });
  const saves = () =>
    storage
      .bodyWrites()
      .map((w) => [w.baseVersion, docText(String(w.contentJson))]);
  return {
    storage,
    disk,
    invoke,
    container,
    editor,
    tab,
    switchTab,
    expectNextBody,
    saves,
  };
}

it.each(["database", "file", "snippet"] as const)(
  "保存待ちで %s タブへ切り替えると元の場面の追記を保存する",
  async (target) => {
    const { storage, container, editor, switchTab, expectNextBody } =
      await tabs(target);
    switchTab();
    await expectNextBody();
    expect(editorIn(container) === editor).toBe(target === "database");
    expect(collectEditorRecoveryDrafts()).toEqual([]);
    expect(storage.bodyWrites()).toHaveLength(1);
    expect(docText(storage.row.content)).toBe(latest);
  },
);

it("版が進んでも読込みを確定したエディタだけが元のタブの保存先を取れる", () => {
  const gate = createEditorMutationGate();
  const source = {};
  const other = {};
  const binding = createLoadedEditorBinding("scene", id);
  gate.commitLoad(binding, source);
  gate.commitSave(gate.captureSave(source)!, { ...binding, loadedVersion: 1 });
  expect(gate.captureSave(source)?.binding.loadedVersion).toBe(1);
  expect(gate.captureSave(other)).toBeNull();
});

it("元の場面で全消ししてから外部タブに切り替えると空の本文を保存する", async () => {
  const { editor, switchTab, expectNextBody, saves } = await tabs("file");
  act(() => {
    editor.commands.clearContent();
  });
  expect(editor.isEmpty).toBe(true);
  switchTab();
  await expectNextBody();
  expect(saves()).toEqual([[0, ""]]);
});

it("自動保存後に外部タブへ切り替えても再保存しない", async () => {
  const { storage, switchTab, expectNextBody } = await tabs("file");
  await waitFor(() => expect(docText(storage.row.content)).toBe(latest), {
    timeout: 4500,
  });
  await waitFor(() => expect(hasAnyPendingOrFailedAutoSave()).toBe(false));
  switchTab();
  await expectNextBody();
  expect(storage.bodyWrites()).toHaveLength(1);
  expect(docText(storage.row.content)).toBe(latest);
});

it("すべて保存して閉じて外部タブを表示するとき、同じ編集は一度だけ保存する", async () => {
  const { storage, tab, expectNextBody, saves } = await tabs("file");
  fireEvent.click(tab(id).querySelector("button")!);
  fireEvent.click(screen.getByText(i18n.t("editor.tab.saveAndClose")));
  await expectNextBody();
  expect.soft(saves()).toEqual([[0, latest]]);
  expect(docText(storage.row.content)).toBe(latest);
});

it("外部から DB の場面に切り替えると DB と Markdown の両方に追記を保存する", async () => {
  const { storage, disk, invoke, switchTab, expectNextBody } = await tabs(
    "database",
    true,
  );
  switchTab();
  await expectNextBody();
  await waitFor(() => expect(hasPendingWriteBack(id)).toBe(false));
  expect(
    invoke.mock.calls.some(([cmd]) => cmd === "external_mount_write_file"),
  ).toBe(true);
  expect.soft(docText(storage.row.content), "database").toBe(latest);
  expect(disk.text, "external_mount_write_file").toContain(latest);
});

it.each(["database", "file"] as const)(
  "%s への切替で保存に失敗した後も元の追記を再保存できる",
  async (target) => {
    const { storage, editor, container, switchTab } = await tabs(target);
    storage.beforeBodySave.mockReturnValue("fixture refusal");
    switchTab();
    await waitFor(() => {
      expect(storage.bodyWrites().length).toBeGreaterThan(0);
      expect(useTabStore.getState().activeTabId).toBe(id);
    });
    expect(docText(storage.row.content)).toBe("old body");
    expect(
      collectEditorRecoveryDrafts().map((d) => d.plainText),
      "recovery",
    ).toEqual([latest]);
    await waitFor(() => expect(editorIn(container).isEditable).toBe(true));
    expect(editorIn(container)).toBe(editor);
    expect(editor.getText()).toBe(latest);
    storage.beforeBodySave.mockReturnValue(undefined);
    await flush();
    expect(docText(storage.row.content), "retried").toBe(latest);
  },
);

it.each(["database", "file"] as const)(
  "保存中の追加入力を次の版に保存してから %s へ切り替える",
  async (target) => {
    const { storage, editor, container, switchTab, expectNextBody, saves } =
      await tabs(target);
    const { pending, release } = await holdWriteResponse(
      storage,
      "save_scene_body_bundle",
      () => flushAllAutoSaves(),
    );
    try {
      expect(docText(storage.row.content)).toBe(latest);
      expect(editor.isEditable).toBe(true);
      append(editor, "2");
      expect(editor.getText()).toBe(latest + "2");
      switchTab();
      expect(editorIn(container)).toBe(editor);
      expect(editor.isDestroyed).toBe(false);
    } finally {
      await act(async () => {
        release();
        await pending;
      });
    }
    await expectNextBody();
    expect(saves()).toEqual([
      [0, latest],
      [1, latest + "2"],
    ]);
  },
);

// A を編集してから B へ切り替え、B の読込み中にさらに C へ切り替える、または画面を閉じる形。
async function threeDatabaseScenes() {
  const sceneB = makeNodeData({ id: "scene-b", status: "draft" });
  const sceneC = makeNodeData({ id: "scene-c", status: "draft" });
  const path = "fixture.gdx";
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity({ path, openRevision: 1 });
  useWorkspaceStore.setState({
    activeWorkspaceId: path,
    activeWorkspacePath: path,
    workspaceOpenRevision: 1,
    workspaceHydrated: true,
    workspaceSwitchInProgress: false,
  });
  useProjectStore.setState({ currentProjectId: projectId });
  seedWritableProject();
  useTabStore.setState(useTabStore.getInitialState());
  useTreeStore.setState({
    projectId,
    activeSceneId: id,
    nodes: [scene, sceneB, sceneC],
    scenes: [scene, sceneB, sceneC],
  });
  useSceneContentStore.getState().resetForProject();
  const storageA = installSceneStorage(scene, "[]");
  const storageB = installSceneStorage(sceneB, "[]");
  const storageC = installSceneStorage(sceneC, "[]");
  storageB.row.content = doc("next body");
  storageC.row.content = doc("third body");
  const byId = new Map([
    [id, storageA],
    [sceneB.id, storageB],
    [sceneC.id, storageC],
  ]);
  const invoke = vi.fn(
    async (
      command: string,
      args?: Parameters<typeof storageA.bridge.invoke>[1],
    ) => {
      const hit = [...byId.entries()].find(([sid]) =>
        args?.params?.includes(sid),
      );
      if (hit) return hit[1].bridge.invoke(command, args);
      if (command === "db_execute" && args?.sql?.includes('from "projects"')) {
        return selectRow(projects, {
          id: projectId,
          title: "fixture",
          language: "ja",
        });
      }
      return storageA.bridge.invoke(command, args);
    },
  );
  vi.stubGlobal("grimodex", { ...storageA.bridge, invoke });
  useTabStore.getState().openPinned(sceneB.id);
  useTabStore.getState().openPinned(sceneC.id);
  useTabStore.getState().openPinned(id);
  const { container, unmount } = render(<SceneEditor />);
  await waitFor(() => expect(editorIn(container).isEditable).toBe(true));
  const editor = editorIn(container);
  expect(editor.getText()).toBe("old body");
  append(editor, added);
  const tab = (key: string) =>
    container.querySelector<HTMLElement>(`[data-editor-tab-id="${key}"]`)!;
  return { storageA, storageB, storageC, container, unmount, tab };
}

it("A の未保存の追記は、B の読込み中に C へ切り替えても A へ保存される", async () => {
  const { storageA, tab } = await threeDatabaseScenes();
  fireEvent.click(tab("scene-b"));
  fireEvent.click(tab("scene-c"));
  await waitFor(() => expect(docText(storageA.row.content)).toBe(latest));
  await waitFor(() => expect(hasAnyPendingOrFailedAutoSave()).toBe(false));
});

it("A の未保存の追記は、B の読込み中に画面を閉じても A へ保存される", async () => {
  const { storageA, tab, unmount } = await threeDatabaseScenes();
  fireEvent.click(tab("scene-b"));
  unmount();
  await waitFor(() => expect(docText(storageA.row.content)).toBe(latest));
});

it("読み直しで鍵が変わり、打った文が残る時は、失敗として見える", async () => {
  const { storage, editor } = await tabs("file");
  const { pending, release } = await holdWriteResponse(
    storage,
    "save_scene_body_bundle",
    () => saveScene(id),
  );
  append(editor, "2");
  const second = flushAllAutoSaves().then(
    () => "ok",
    (e: unknown) => String(e),
  );
  await act(async () => {
    await Promise.resolve();
    useExternalWriteStore
      .getState()
      .bumpReloadNonce({ kind: "tree", id, storage: "database" });
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 50));
  });
  await act(async () => {
    release();
    await pending;
  });
  expect(await second).toContain("before it is loaded");
  expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
  expect(editor.getText()).toBe(latest + "2");
  expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
});

const sources = ["外部の通知", "同じ画面の AI", "帯の読み直す"] as const;
const key = treeDocumentKey(id);
const write = { domain: "editor", opType: "doc.step", entityId: id };

function feed(...scenes: string[]) {
  return processExternalEventsForTest(
    scenes.map((sceneId, index) => ({
      ...write,
      id: index + 1,
      eventUid: `event-${index}`,
      projectId,
      sessionId: "other",
      sequence: index + 1,
      entityType: "scene",
      entityId: sceneId,
      sceneId,
      payload: "{}",
      timestamp: Date.now(),
      prevHash: String(index),
      hash: String(index + 1),
    })),
    projectId,
  );
}

type View = Awaited<ReturnType<typeof tabs>>;

async function notify(
  source: "外部の通知" | "同じ画面の AI",
  { editor, storage }: View,
) {
  if (source === "外部の通知") return feed(id);
  // 差分の表示中に届いた相手の保存を、AI の終了後に EditorPane が通知する。
  const ai = useInlineAiStore.getState();
  ai.startGeneration({
    commandId: "insert",
    mode: "insert",
    originalRange: null,
    originalText: "",
    insertPos: 1,
    abortController: new AbortController(),
    activeEditor: editor,
  });
  ai.finishGeneration("fixture");
  announcePersistedBinding(
    key,
    createEditorInstanceId("peer"),
    { ...key, nodeType: "scene", loadedVersion: storage.row.version },
    JSON.parse(storage.row.content),
  );
  ai.reset();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function requestReload(source: (typeof sources)[number], view: View) {
  if (source !== "帯の読み直す") return act(() => notify(source, view));
  act(() =>
    useExternalWriteStore
      .getState()
      .pushConflict({ ...write, documentKey: key, sceneId: id }),
  );
  fireEvent.click(within(view.container).getByTestId("external-edit-reload"));
}

async function confirmMine() {
  const dialog = within(await screen.findByRole("dialog"));
  for (const label of dialog.getAllByText(
    i18n.t("externalWrite.merge.useMine"),
  ))
    fireEvent.click(label);
  await act(async () =>
    fireEvent.click(dialog.getByText(i18n.t("externalWrite.merge.apply"))),
  );
}

async function expectKept({ storage, editor }: View) {
  await waitFor(() => {
    expect(editor.isEditable).toBe(true);
    expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
    expect(editor.getText()).toBe(latest + "追記");
    expect(useEditorSessionStore.getState().isDocumentDirty(key)).toBe(true);
  });
  expect(docText(storage.row.content)).toBe("外の文");
  await act(async () =>
    fireEvent.click(screen.getByTestId("external-edit-keep")),
  );
  await confirmMine();
  await waitFor(() =>
    expect(screen.queryByTestId("external-edit-conflict")).toBeNull(),
  );
  await flush();
  expect(docText(storage.row.content)).toBe(latest + "追記");
  expect(editor.getText()).toBe(latest + "追記");
}

it.each(sources)(
  "%s：保存の応答を待つ間の追記を保持して保存できる",
  async (source) => {
    const view = await tabs("database");
    const { storage, editor } = view;
    const { pending, release } = await holdWriteResponse(
      storage,
      "save_scene_body_bundle",
      () => saveScene(id),
    );
    try {
      storage.outsideWrite({ content: doc("外の文") });
      if (source === "帯の読み直す") requestReload(source, view);
      append(editor, "追記");
      if (source !== "帯の読み直す") await requestReload(source, view);
    } finally {
      await act(async () => {
        release();
        await pending;
      });
    }
    await expectKept(view);
  },
);

it.each(["外部の通知", "同じ画面の AI"] as const)(
  "%s：保存の応答待ちの通知は、保存の前の編集が残るため帯で作者に選ばせ、打った文を保つ",
  async (source) => {
    const view = await tabs("database");
    const { storage, editor } = view;
    const { pending, release } = await holdWriteResponse(
      storage,
      "save_scene_body_bundle",
      () => saveScene(id),
    );
    try {
      storage.outsideWrite({ content: doc("外の文") });
      await requestReload(source, view);
      expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
      expect(editor.getText()).toBe(latest);
      append(editor, "読取り中");
      expect(editor.getText()).toBe(latest + "読取り中");
    } finally {
      await act(async () => {
        release();
        await pending;
      });
    }
    await act(async () => {});
    expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
    expect(editor.getText()).toBe(latest + "読取り中");
    await act(async () =>
      fireEvent.click(screen.getByTestId("external-edit-keep")),
    );
    await confirmMine();
    expect(screen.queryByTestId("external-edit-conflict")).toBeNull();
    expect(editor.getText()).toBe(latest + "読取り中");
  },
);

it.each(["外部の通知", "同じ画面の AI"] as const)(
  "%s：保存を頼んだ後の通知は、保存の前の編集が残るため帯で作者に選ばせ、本文を入れ替えない",
  async (source) => {
    const view = await tabs("database");
    const { storage, editor } = view;
    const { pending, release } = await holdWriteResponse(
      storage,
      "save_scene_body_bundle",
      () => saveScene(id),
    );
    try {
      storage.outsideWrite({ content: doc("外の文") });
      await requestReload(source, view);
    } finally {
      await act(async () => {
        release();
        await pending;
      });
    }
    await act(async () => {});
    expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
    expect(editor.getText()).toBe(latest);
    await act(async () =>
      fireEvent.click(screen.getByTestId("external-edit-reload")),
    );
    await waitFor(() => expect(editor.getText()).toBe("外の文"));
    expect(screen.queryByTestId("external-edit-conflict")).toBeNull();
    expect(useEditorSessionStore.getState().isDocumentDirty(key)).toBe(false);
  },
);

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

it.each([
  ["同じ場面の2行", [id, id]],
  ["同じ場面の3行", [id, id, id]],
  ["別の場面を挟む3行", [id, "scene-b", id]],
] as const)(
  "%s：保存して閉じる操作の途中の通知は、保存の前の編集が残るため帯で選ばせ、本文を保つ",
  async (_, rows) => {
    const { storage, editor, invoke, tab, saves } = await tabs("database");
    const original = invoke.getMockImplementation()!;
    const { wait, release } = barrier();
    invoke.mockImplementation(async (command, args) => {
      const result = await original(command, args);
      if (command === "save_scene_body_bundle") await wait;
      return result;
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    storage.outsideWrite({ content: doc("外の文") });
    fireEvent.click(tab(id).querySelector("button")!);
    fireEvent.click(screen.getByText(i18n.t("editor.tab.saveAndClose")));
    try {
      await waitFor(() => expect(saves()).toEqual([[0, latest]]));
      expect(storage.row.version).toBe(1);
      await act(() => feed(...rows));
      const { reloadNonce, conflicts } = useExternalWriteStore.getState();
      // 保存の前の編集が残るので、読み直さず帯で作者に選ばせる。
      expect(reloadNonce[encodeDocumentKey(key)] ?? 0).toBe(0);
      if (rows.includes("scene-b"))
        expect(
          reloadNonce[encodeDocumentKey(treeDocumentKey("scene-b"))] ?? 0,
        ).toBe(1);
      expect(conflicts.length).toBeGreaterThan(0);
      expect(editor.getText()).toBe(latest);
    } finally {
      await act(async () => release());
    }
    await waitFor(() =>
      expect(error.mock.calls.flat().map(String).join()).toContain(
        "scene content conflict",
      ),
    );
    expect(docText(storage.row.content)).toBe("外の文");
    expect(useTabStore.getState().activeTabId).toBe(id);
    expect.soft(editor.getText()).toBe(latest);
    expect
      .soft(useEditorSessionStore.getState().isDocumentDirty(key))
      .toBe(true);
    expect(screen.queryByTestId("external-edit-conflict")).toBeVisible();
  },
);

it("同じ場面の2行：保存の応答待ちの通知は、保存の前の編集が残るため帯で選ばせ、本文を入れ替えない", async () => {
  const { storage, editor } = await tabs("database");
  const save = await holdWriteResponse(storage, "save_scene_body_bundle", () =>
    saveScene(id),
  );
  try {
    expect(docText(storage.row.content)).toBe(latest);
    storage.outsideWrite({ content: doc("外の文") });
    await act(() => feed(id, id));
  } finally {
    await act(async () => {
      save.release();
      await save.pending;
    });
  }
  await act(async () => {});
  expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
  expect(editor.getText()).toBe(latest);
});

it("同じ場面の2行：読取りが保存の結果より先なら本文と帯を保つ", async () => {
  const { storage, editor } = await tabs("database");
  // DB の直列化を抜けた後、画面に成功の応答を渡す前で止める。
  const persist = defaultEditorDocumentServices.persistSceneBody;
  const { wait, release } = barrier();
  vi.spyOn(
    defaultEditorDocumentServices,
    "persistSceneBody",
  ).mockImplementationOnce(async (...args) => {
    const result = await persist(...args);
    await wait;
    return result;
  });
  const pending = saveScene(id);
  try {
    await waitFor(() => expect(docText(storage.row.content)).toBe(latest));
    storage.outsideWrite({ content: doc("外の文") });
    await act(() => feed(id, id));
    expect.soft(editor.getText()).toBe(latest);
    expect(screen.queryByTestId("external-edit-conflict")).toBeVisible();
  } finally {
    await act(async () => {
      release();
      await pending;
    });
  }
  expect(editor.getText()).toBe(latest);
  expect(docText(storage.row.content)).toBe("外の文");
});

function holdRead({ storage, invoke }: View, reloads = Infinity) {
  storage.outsideWrite({ content: doc("外の文") });
  const original = invoke.getMockImplementation()!;
  const { wait, release } = barrier();
  let reads = 0;
  invoke.mockImplementation(async (command, args) => {
    const result = await original(command, args);
    if (
      args?.sql?.includes('from "tree_nodes"') &&
      args.sql.includes('"content"')
    ) {
      // 「保持」の照合は、先に頼んだ読み直しを止めている間にも応答する。
      if (++reads <= reloads) await wait;
    }
    return result;
  });
  return {
    started: (count = 1) => waitFor(() => expect(reads).toBe(count)),
    finish: () => act(async () => release()),
  };
}

it.each(["保存後", "追記後"])(
  "%sの変換中に通知が届いたら、本文を入れ替えず帯で選べる",
  async (when) => {
    const { editor, storage } = await tabs("database");
    if (when === "保存後") await flush();
    storage.outsideWrite({ content: doc("外の文") });
    fireEvent.compositionStart(editor.view.dom);
    try {
      expect(editor.view.composing).toBe(true);
      await act(() => feed(id));
      expect(editor.getText()).toBe(latest);
      expect(editor.isEditable).toBe(true);
      expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
    } finally {
      fireEvent.compositionEnd(editor.view.dom);
    }
  },
);

/** 削除を受けた時点で保存されていた本文を控える。 */
function watchDeletion({ invoke, storage }: View) {
  const bodies: string[] = [];
  const original = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (command, args) => {
    if (command !== "tree_node_delete") return original(command, args);
    bodies.push(docText(storage.row.content));
    return { ok: true, value: { deletedIds: [id] } as never };
  });
  registerDeleteConfirmGate(async () => true);
  return bodies;
}

it("変換の途中で削除すると、打った所まで保存してから削除する", async () => {
  const view = await tabs("database");
  const bodies = watchDeletion(view);
  fireEvent.compositionStart(view.editor.view.dom);
  append(view.editor, "変換中");
  expect(view.editor.view.composing).toBe(true);
  await act(async () => {
    expect(await useTreeStore.getState().deleteNode(id)).toBe(true);
  });
  expect(bodies).toEqual([latest + "変換中"]);
});

it("食い違いの帯が出ている間は削除を始めず、文を選んだ後に削除する", async () => {
  const view = await tabs("database");
  const bodies = watchDeletion(view);
  view.storage.outsideWrite({ content: doc("外の文") });
  await act(() => feed(id));
  expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
  await act(async () => {
    expect(await useTreeStore.getState().deleteNode(id)).toBe(false);
  });
  expect(bodies).toEqual([]);
  expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
  expect(view.editor.getText()).toBe(latest);
  await act(async () =>
    fireEvent.click(screen.getByTestId("external-edit-keep")),
  );
  await confirmMine();
  await act(async () => {
    expect(await useTreeStore.getState().deleteNode(id)).toBe(true);
  });
  expect(bodies).toEqual([latest]);
});

it.each([...sources, "外部の通知2行"] as const)(
  "%s：本文の読取り中は入力を受け付けず、反映後に追記して保存できる",
  async (source) => {
    const view = await tabs("database");
    await flush();
    const read = holdRead(view);
    try {
      if (source === "外部の通知2行") await act(() => feed(id, id));
      else await requestReload(source, view);
      await read.started();
      expect(view.editor.isEditable).toBe(false);
      append(view.editor, "読取り中");
      expect(view.editor.getText()).toBe(latest);
      expect(useEditorSessionStore.getState().isDocumentDirty(key)).toBe(false);
    } finally {
      await read.finish();
    }
    expect(view.editor.getText()).toBe("外の文");
    expect(screen.queryByTestId("external-edit-conflict")).toBeNull();
    expect(view.editor.isEditable).toBe(true);
    append(view.editor, "追記");
    await flush();
    expect(docText(view.storage.row.content)).toBe("外の文追記");
  },
);

async function withBeats() {
  const view = await tabs("database");
  render(
    <BeatsHeader
      sceneId={id}
      editor={view.editor}
      setMentionPopup={() => {}}
    />,
  );
  return view;
}

const beatField = () => editorIn(screen.getByTestId("beats-unplaced-list"));

it("保存の応答待ちに通知が届き、配置前のビートへ打っても、帯が出て選ぶまで保存も読み直しもしない", async () => {
  const view = await withBeats();
  fireEvent.click(screen.getByTestId("beats-add-button"));
  append(beatField(), "最初");
  await act(async () => {});
  append(view.editor, "本文追記");
  const { pending, release } = await holdWriteResponse(
    view.storage,
    "save_scene_body_bundle",
    () => saveScene(id),
  );
  const read = holdRead(view);
  try {
    await act(() => feed(id));
    // 保存の応答待ちの通知は、保存前の編集が残るので帯で作者に選ばせる。
    expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
    expect(view.editor.getText()).toBe(latest + "本文追記");
    append(beatField(), "追記");
    expect(beatField().getText()).toBe("最初追記");
  } finally {
    await act(async () => {
      release();
      await pending;
    });
    await read.finish();
  }
  await act(async () => {});
  expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
  expect(view.editor.getText()).toBe(latest + "本文追記");
  expect(beatField().getText()).toBe("最初追記");
  expect(docText(view.storage.row.content)).toBe("外の文");
});

it.each(["帯の読み直す"] as const)(
  "%s：読取り中に未配置ビートに打った文を保持して保存できる",
  async (source) => {
    const view = await withBeats();
    fireEvent.click(screen.getByTestId("beats-add-button"));
    append(beatField(), "最初");
    await flush();
    if (source === "帯の読み直す") append(beatField(), "選択前");
    const read = holdRead(view);
    let typed: string;
    try {
      await requestReload(source, view);
      await read.started();
      const field = beatField();
      typed = field.getText() + "追記";
      append(field, "追記");
      expect(field.getText()).toBe(typed);
    } finally {
      await read.finish();
    }
    expect(beatField().getText()).toBe(typed);
    expect(screen.queryByTestId("external-edit-conflict")).toBeVisible();
    await act(async () =>
      fireEvent.click(screen.getByTestId("external-edit-keep")),
    );
    await confirmMine();
    await flush();
    expect(view.storage.row.unplacedBeatsDoc).toContain(typed);
  },
);

it("未配置ビートを編集して帯で読み直すを選び、その後に打たなければ外の文を表示する", async () => {
  const view = await withBeats();
  fireEvent.click(screen.getByTestId("beats-add-button"));
  append(beatField(), "選択前");
  view.storage.outsideWrite({ content: doc("外の文") });
  requestReload("帯の読み直す", view);
  await waitFor(() => expect(view.editor.getText()).toBe("外の文"));
  expect(screen.queryByTestId("external-edit-conflict")).toBeNull();
  expect(screen.queryByTestId("beats-unplaced-list")).toBeNull();
});

it("分割で先に読み直した側のビート列は、選んだ後の打鍵に数えない", async () => {
  const view = await withBeats();
  await flush();
  const right = render(
    <EditorPane
      nodeId={id}
      contentType="scene"
      groupIndex={1}
      onFocus={() => {}}
    />,
  );
  await waitFor(() => expect(editorIn(right.container).getText()).toBe(latest));
  fireEvent.click(screen.getByTestId("beats-add-button"));
  append(beatField(), "選択前");
  const read = holdRead(view);
  try {
    requestReload("帯の読み直す", view);
    await read.started(2);
  } finally {
    await read.finish();
  }
  expect(view.editor.getText()).toBe("外の文");
  expect(editorIn(right.container).getText()).toBe("外の文");
  expect(screen.queryAllByTestId("external-edit-conflict")).toHaveLength(0);
  expect(useEditorSessionStore.getState().isDocumentDirty(key)).toBe(false);
});

it("帯の読取り中に保持を選んだ時は先に頼んだ読み直しで予約を取り消さない", async () => {
  const view = await tabs("database");
  const read = holdRead(view, 1);
  try {
    requestReload("帯の読み直す", view);
    await read.started();
    await act(async () =>
      fireEvent.click(screen.getByTestId("external-edit-keep")),
    );
    await confirmMine();
    await waitFor(() =>
      expect(screen.queryByTestId("external-edit-conflict")).toBeNull(),
    );
  } finally {
    await read.finish();
  }
  expect(view.editor.getText()).toBe(latest);
  expect(view.editor.isEditable).toBe(true);
  await flush();
  expect(docText(view.storage.row.content)).toBe(latest);
});

it("読取り中に保持して保存した後も分割の相手の打鍵を受け取る", async () => {
  const view = await tabs("database");
  const right = render(
    <EditorPane
      nodeId={id}
      contentType="scene"
      groupIndex={1}
      onFocus={() => {}}
    />,
  );
  await waitFor(() => expect(editorIn(right.container).getText()).toBe(latest));
  const read = holdRead(view, 2);
  try {
    requestReload("帯の読み直す", view);
    await read.started(2);
    await act(async () =>
      fireEvent.click(within(view.container).getByTestId("external-edit-keep")),
    );
    await confirmMine();
    expect(screen.queryAllByTestId("external-edit-conflict")).toHaveLength(0);
  } finally {
    await read.finish();
  }
  await flush();
  expect(docText(view.storage.row.content)).toBe(latest);
  append(editorIn(right.container), "右の追記");
  await waitFor(() => expect(view.editor.getText()).toBe(latest + "右の追記"));
  expect(docText(view.storage.row.content)).toBe(latest);
});

it("分割の両方が保存を頼んだ本文でも、応答待ちの通知は保存の前の編集が残るため帯で選ばせる", async () => {
  const view = await tabs("database");
  const right = render(
    <EditorPane
      nodeId={id}
      contentType="scene"
      groupIndex={1}
      onFocus={() => {}}
    />,
  );
  await waitFor(() => expect(editorIn(right.container).getText()).toBe(latest));
  const { pending, release } = await holdWriteResponse(
    view.storage,
    "save_scene_body_bundle",
    () => saveScene(id),
  );
  try {
    view.storage.outsideWrite({ content: doc("外の文") });
    await act(() => feed(id));
    expect(
      screen.queryAllByTestId("external-edit-conflict").length,
    ).toBeGreaterThan(0);
  } finally {
    await act(async () => {
      release();
      await pending;
    });
  }
  await act(async () => {});
  expect(view.editor.getText()).toBe(latest);
  expect(editorIn(right.container).getText()).toBe(latest);
  expect(
    screen.queryAllByTestId("external-edit-conflict").length,
  ).toBeGreaterThan(0);
});

it("分割の左で読み直すを選ぶと両側で反映まで入力を止める", async () => {
  const view = await tabs("database");
  await flush();
  const right = render(
    <EditorPane
      nodeId={id}
      contentType="scene"
      groupIndex={1}
      onFocus={() => {}}
    />,
  );
  await waitFor(() => expect(editorIn(right.container).getText()).toBe(latest));
  const peer = editorIn(right.container);
  const read = holdRead(view);
  try {
    requestReload("帯の読み直す", view);
    await read.started(2);
    for (const editor of [view.editor, peer]) {
      expect(editor.isEditable).toBe(false);
      append(editor, "読取り中");
      expect(editor.getText()).toBe(latest);
    }
  } finally {
    await read.finish();
  }
  for (const editor of [view.editor, peer]) {
    expect(editor.isEditable).toBe(true);
    expect(editor.getText()).toBe("外の文");
  }
  expect(screen.queryAllByTestId("external-edit-conflict")).toHaveLength(0);
});

it("帯の読み直す：保存の後で打って同じ本文にしたら、帯なしで読み直す", async () => {
  const view = await tabs("database");
  const { storage, editor } = view;
  await flush();
  act(() => editor.view.dispatch(closeHistory(editor.state.tr)));
  append(editor, "仮");
  act(() => {
    editor.commands.undo();
  });
  expect(editor.getText()).toBe(latest);
  storage.outsideWrite({ content: doc("外の文") });
  await requestReload("帯の読み直す", view);
  await waitFor(() => expect(editor.getText()).toBe("外の文"));
  expect(screen.queryByTestId("external-edit-conflict")).toBeNull();
  expect(useEditorSessionStore.getState().isDocumentDirty(key)).toBe(false);
  expect(storage.bodyWrites()).toHaveLength(1);
});

it.each(sources.filter((source) => source !== "帯の読み直す"))(
  "%s：保存の後で打って同じ本文に戻しても、未保存の印が残るので帯で作者に選ばせる",
  async (source) => {
    const view = await tabs("database");
    const { storage, editor } = view;
    await flush();
    act(() => editor.view.dispatch(closeHistory(editor.state.tr)));
    append(editor, "仮");
    act(() => {
      editor.commands.undo();
    });
    expect(editor.getText()).toBe(latest);
    storage.outsideWrite({ content: doc("外の文") });
    await requestReload(source, view);
    expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
    expect(editor.getText()).toBe(latest);
    expect(useEditorSessionStore.getState().isDocumentDirty(key)).toBe(true);
    expect(storage.bodyWrites()).toHaveLength(1);
  },
);
