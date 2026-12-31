// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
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
import { createEditorMutationGate } from "./document/mutationGate";
import { createLoadedEditorBinding } from "./document/types";
import { collectEditorRecoveryDrafts, saveScene } from "./editorSaveRegistry";
import {
  append,
  doc,
  docText,
  editorIn,
  flush,
  holdWriteResponse,
  installSceneStorage,
} from "./sceneBodyDateSave.testSupport";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useSceneContentStore } from "./sceneContentStore";
import { useTabStore } from "./tabStore";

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
  await waitFor(() => expect(editorIn(container).isEditable).toBe(true));
  const editor = editorIn(container);
  expect(editor.getText()).toBe("old body");
  append(editor, added);
  expect(editor.getText()).toBe(latest);
  expect(storage.bodyWrites()).toHaveLength(0);
  const tab = (key: string) =>
    container.querySelector<HTMLElement>(`[data-editor-tab-id="${key}"]`)!;
  const switchTab = () => fireEvent.click(tab(other.id));
  const expectNextBody = () =>
    waitFor(() => expect(editorIn(container).getText()).toBe("next body"));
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

// 同じ文書の保存が 2 本重なり、1 本目の応答を待つ間に読み直しが入る形。
async function reloadWhileSaveWaits(
  storage: Awaited<ReturnType<typeof tabs>>["storage"],
  editor: Awaited<ReturnType<typeof tabs>>["editor"],
) {
  const { pending, release } = await holdWriteResponse(
    storage,
    "save_scene_body_bundle",
    () => flushAllAutoSaves(),
  );
  append(editor, "2");
  act(() => {
    void flushAllAutoSaves();
  });
  act(() => {
    useExternalWriteStore.getState().bumpReloadNonce({ kind: "scene", id });
  });
  await act(async () => {
    release();
    await pending;
  });
}

it("偽の保存失敗の直後にもう一度切り替えると一度で通り、文は正しい版で保存される", async () => {
  const { storage, editor, container, switchTab, expectNextBody } =
    await tabs("file");
  await reloadWhileSaveWaits(storage, editor);
  switchTab();
  await expectNextBody();
  await waitFor(() => expect(hasAnyPendingOrFailedAutoSave()).toBe(false));
  expect(editorIn(container) === editor).toBe(false);
  expect(docText(storage.row.content)).toBe(latest + "2");
  expect(storage.bodyWrites().at(-1)?.baseVersion).toBe(1);
});

it("偽の保存失敗の直後に、元のタブを閉じる操作で閉じられ、文は保存される", async () => {
  const { storage, editor, tab } = await tabs("file");
  await reloadWhileSaveWaits(storage, editor);
  const close = tab(id).querySelector<HTMLElement>('button[title="閉じる"]')!;
  fireEvent.click(close);
  await waitFor(() => expect(useTabStore.getState().activeTabId).not.toBe(id));
  await waitFor(() => expect(hasAnyPendingOrFailedAutoSave()).toBe(false));
  expect(docText(storage.row.content)).toBe(latest + "2");
});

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

it("読み直しで鍵が変わり、打った文が無い時は、待っていた保存を失敗にしない", async () => {
  const { storage } = await tabs("file");
  await flush();
  expect(docText(storage.row.content)).toBe(latest);
  const { pending, release } = await holdWriteResponse(
    storage,
    "save_scene_body_bundle",
    () => saveScene(id),
  );
  const second = saveScene(id).then(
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
  expect(await second).toBe("ok");
  expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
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
});
