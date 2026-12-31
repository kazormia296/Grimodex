// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { toast } from "sonner";
import { describe, expect, it, vi } from "vitest";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import i18next from "@/lib/i18n";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useEditorSessionStore } from "./editorSessionStore";
import { useLinearEditorStore } from "./linearEditorStore";

import { EditorPane } from "./EditorPane";
import {
  announcePersistedBinding,
  registerPersistedBindingHandler,
  unregisterPersistedBindingHandler,
} from "./editorSaveRegistry";
import { createEditorInstanceId } from "./document/documentKey";
import { LinearSceneBlock } from "./LinearSceneBlock";
import { addUnplacedBeatFromGrid } from "./beat/addUnplacedBeatFromGrid";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import { isEditorComposing } from "./pendingForeshadowRefresh";
import {
  append,
  doc,
  docText,
  editorIn,
  flush,
  holdWriteResponse,
  ID,
  installSceneStorage,
} from "./sceneBodyDateSave.testSupport";

const PROJECT = "scene-date-project";
const WORKSPACE = "/scene-date.gdx";
const STAMP = "2026-01-01T00:00:00.000Z";
const noop = () => {};
const date = () =>
  useTreeStore.getState().updateChronicleDate(ID, { chronicleStartTime: 101 });
const changeDate = () => act(date);
/** 別の窓や MCP の日付の書込み。版の引き継ぎは届かない（やり直しの経路になる）。 */
const otherWindowDate = (storage: ReturnType<typeof scene>) =>
  storage.outsideWrite({ chronicleStartTime: 101 });
const oldBeat = {
  id: "beat",
  beatType: "free",
  pov: null,
  collapsed: false,
  content: [
    { type: "paragraph", content: [{ type: "text", text: "legacy beat" }] },
  ],
};

function scene(unplacedBeatsDoc = "[]") {
  const node: TreeNodeData = {
    id: ID,
    projectId: PROJECT,
    parentId: null,
    nodeType: "scene",
    title: "scene title",
    synopsis: "",
    sortOrder: "a0",
    status: null,
    intent: null,
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 8,
    chronicleStartTime: 100,
    chronicleStartGranularity: "day",
    createdAt: STAMP,
    updatedAt: STAMP,
  };
  publishCurrentProjectId(PROJECT);
  setCurrentWorkspaceIdentity({ path: WORKSPACE, openRevision: 1 });
  useWorkspaceStore.setState({
    activeWorkspaceId: WORKSPACE,
    activeWorkspacePath: WORKSPACE,
    workspaceOpenRevision: 1,
    workspaceHydrated: true,
    workspaceSwitchInProgress: false,
  });
  useEditorSessionStore.getState().resetForProject();
  useExternalWriteStore.getState().clear();
  useGlobalHistoryStore.getState().clear();
  useProjectStore.setState({ currentProjectId: PROJECT });
  useTreeStore.setState({ projectId: PROJECT, nodes: [node] });
  return installSceneStorage(node, unplacedBeatsDoc);
}

async function open(mode: "central" | "linear", node: TreeNodeData) {
  const view = render(
    mode === "central" ? (
      <EditorPane
        nodeId={ID}
        groupIndex={0}
        contentType="scene"
        onFocus={noop}
      />
    ) : (
      <LinearSceneBlock
        sceneId={ID}
        scene={node}
        isMounted
        isActive
        placeholderHeight={100}
        onHeightChange={noop}
        onFocus={noop}
      />
    ),
  );
  await waitFor(() => {
    const editor = editorIn(view.container);
    expect(editor.state.doc.textContent).toBe("old body");
    expect(editor.isEditable).toBe(true);
  });
  return editorIn(view.container);
}

it.each(["[", "{}"])(
  "DB の代役は配列でない列（%s）への別の列の書込みを拒む",
  async (raw) => {
    const storage = scene(raw);
    const result = await storage.bridge.invoke("save_scene_body_bundle", {
      payload: {
        sceneId: ID,
        projectId: PROJECT,
        baseVersion: 0,
        contentJson: doc("new"),
        unplacedBeatsDoc: JSON.stringify([oldBeat]),
      },
    });
    expect(result).toMatchObject({ ok: false });
    expect(storage.row).toMatchObject({
      version: 0,
      content: doc("old body"),
      unplacedBeatsDoc: raw,
    });
  },
);

describe.each(["central", "linear"] as const)("%s editor", (mode) => {
  it.each([false, true])(
    "retries after another window's date change (already typing: %s)",
    async (alreadyTyping) => {
      const storage = scene();
      const editor = await open(mode, storage.node);
      if (alreadyTyping) append(editor, " + mine");
      otherWindowDate(storage);
      expect(storage.row).toMatchObject({
        chronicleStartTime: 101,
        version: 1,
      });
      if (!alreadyTyping) append(editor, " + mine");
      const key = { kind: "tree", id: ID, storage: "database" } as const;
      const peer = createEditorInstanceId("peer");
      const onPersisted = vi.fn();
      registerPersistedBindingHandler(key, peer, onPersisted);
      try {
        await flush();
        const [binding, , context] = onPersisted.mock.calls[0]!;
        expect(binding.loadedVersion).toBe(2);
        if (mode === "central") expect(context.baseVersion).toBe(1);
      } finally {
        unregisterPersistedBindingHandler(key, peer, onPersisted);
      }
      expect(docText(storage.row.content)).toBe("old body + mine");
      const [first, retry] = storage.bodyWrites();
      expect(
        storage.bodyWrites().map(({ baseVersion }) => baseVersion),
      ).toEqual([0, 1]);
      expect(retry).toMatchObject({
        contentJson: first!.contentJson,
        unplacedBeatsDoc: first!.unplacedBeatsDoc,
        foreshadowBaseVersions: first!.foreshadowBaseVersions,
      });
      expect(retry!.requestId).not.toBe(first!.requestId);
      expect(retry!.eventUid).not.toBe(first!.eventUid);
      expect(retry!.updatedAt).not.toBe(first!.updatedAt);
      append(editor, " + more");
      await flush();
      expect(storage.bodyWrites().at(-1)?.baseVersion).toBe(2);
      expect(docText(storage.row.content)).toBe("old body + mine + more");
    },
  );

  it("saves directly after a date change in this window", async () => {
    const storage = scene();
    const editor = await open(mode, storage.node);
    await changeDate();
    append(editor, " + mine");
    await flush();
    expect(storage.bodyWrites().map(({ baseVersion }) => baseVersion)).toEqual([
      1,
    ]);
    expect(docText(storage.row.content)).toBe("old body + mine");
  });

  it("saves again after a date change queued while a body response is pending", async () => {
    const storage = scene();
    const editor = await open(mode, storage.node);
    append(editor, " + first");
    const save = await holdWriteResponse(
      storage,
      "save_scene_body_bundle",
      flush,
    );
    let change!: Promise<void>;
    try {
      await act(async () => {
        change = date();
      });
      expect(storage.writeCommands()).toEqual(["save_scene_body_bundle"]);
    } finally {
      save.release();
      await act(async () => {
        await Promise.all([save.pending, change]);
      });
    }
    expect(storage.row).toMatchObject({ chronicleStartTime: 101, version: 2 });
    append(editor, " + mine");
    await flush();
    expect(storage.bodyWrites().at(-1)?.baseVersion).toBe(2);
    expect(docText(storage.row.content)).toBe("old body + first + mine");
  });

  it("saves an edit queued while the date response is pending", async () => {
    const storage = scene();
    const editor = await open(mode, storage.node);
    const change = await holdWriteResponse(
      storage,
      "temporal_scene_patch",
      date,
    );
    let save!: Promise<void>;
    try {
      append(editor, " + mine");
      await act(async () => {
        save = flush();
      });
      expect(storage.writeCommands()).toEqual(["temporal_scene_patch"]);
    } finally {
      change.release();
      await act(async () => {
        await Promise.all([change.pending, save]);
      });
    }
    expect(storage.bodyWrites().map(({ baseVersion }) => baseVersion)).toEqual([
      0, 1,
    ]);
    expect(docText(storage.row.content)).toBe("old body + mine");
    // 版の引き継ぎが保存の途中に届いた後も、次の保存と、さらに外の日付の後の保存が通る。
    append(editor, " + next");
    await flush();
    expect(docText(storage.row.content)).toBe("old body + mine + next");
    storage.outsideWrite({ chronicleStartTime: 103 });
    append(editor, " + last");
    await flush();
    expect(docText(storage.row.content)).toBe("old body + mine + next + last");
  });

  it("saves after undoing and redoing a date change", async () => {
    const storage = scene();
    const editor = await open(mode, storage.node);
    await changeDate();
    await act(() => useGlobalHistoryStore.getState().undo());
    expect(storage.row).toMatchObject({ chronicleStartTime: 100, version: 2 });
    append(editor, " + undo");
    await flush();
    await act(() => useGlobalHistoryStore.getState().redo());
    expect(storage.row).toMatchObject({ chronicleStartTime: 101, version: 4 });
    append(editor, " + redo");
    await flush();
    expect(storage.bodyWrites().map(({ baseVersion }) => baseVersion)).toEqual([
      2, 4,
    ]);
    expect(docText(storage.row.content)).toBe("old body + undo + redo");
  });

  it("keeps text typed during the retry and reports no failure", async () => {
    const storage = scene();
    const editor = await open(mode, storage.node);
    const toastError = vi.spyOn(toast, "error");
    await changeDate();
    append(editor, " + mine");
    // 1 回目は版で拒まれて応答を返し終える。止まるのはやり直しの応答。
    const retry = await holdWriteResponse(
      storage,
      "save_scene_body_bundle",
      flush,
    );
    try {
      append(editor, " + during");
    } finally {
      retry.release();
      await act(async () => {
        await retry.pending;
      });
    }
    await flush();
    expect(docText(storage.row.content)).toBe("old body + mine + during");
    append(editor, " + after");
    await flush();
    expect(docText(storage.row.content)).toBe(
      "old body + mine + during + after",
    );
    expect(toastError).not.toHaveBeenCalled();
    toastError.mockRestore();
  });

  it("saves after another session changes the date without a notification", async () => {
    const storage = scene();
    const editor = await open(mode, storage.node);
    storage.outsideWrite({ chronicleStartTime: 102 });
    append(editor, " + mine");
    await flush();
    expect(storage.bodyWrites().map(({ baseVersion }) => baseVersion)).toEqual([
      0, 1,
    ]);
    expect(docText(storage.row.content)).toBe("old body + mine");
    expect(storage.row.chronicleStartTime).toBe(102);
  });

  it.each([
    { content: doc("outside body") },
    { unplacedBeatsDoc: JSON.stringify([oldBeat]) },
    { content: doc("old body + mine") },
  ])("preserves an outside write to the body or beats (%j)", async (patch) => {
    const storage = scene();
    const editor = await open(mode, storage.node);
    storage.outsideWrite(patch);
    append(editor, " + mine");
    await expect(flush()).rejects.toThrow();
    expect(storage.bodyWrites().map(({ baseVersion }) => baseVersion)).toEqual([
      0,
    ]);
    expect(storage.row).toMatchObject({
      content: doc("old body"),
      unplacedBeatsDoc: "[]",
      ...patch,
      version: 1,
    });
  });

  it("surfaces the original failure when a writer overtakes the retry", async () => {
    const storage = scene();
    const editor = await open(mode, storage.node);
    otherWindowDate(storage);
    const outside = doc("outside body");
    storage.afterSelect.mockImplementationOnce(() =>
      storage.outsideWrite({ content: outside }),
    );
    append(editor, " + mine");
    await expect(flush()).rejects.toThrow(
      "scene content conflict (baseVersion 0)",
    );
    expect(storage.bodyWrites().map(({ baseVersion }) => baseVersion)).toEqual([
      0, 1,
    ]);
    expect(storage.row).toMatchObject({ content: outside, version: 2 });
  });

  it.each([false, true])(
    "refuses a retry after a peer notification (body included: %s)",
    async (includesBody) => {
      const storage = scene();
      const editor = await open(mode, storage.node);
      if (includesBody) storage.outsideWrite({ content: doc("peer body") });
      else storage.outsideWrite({ chronicleStartTime: 102 });
      const key = { kind: "tree", id: ID, storage: "database" } as const;
      act(() =>
        announcePersistedBinding(
          key,
          createEditorInstanceId("other"),
          { ...key, nodeType: "scene", loadedVersion: 1 },
          includesBody ? JSON.parse(storage.row.content) : undefined,
        ),
      );
      expect(editor.state.doc.textContent).toBe(
        includesBody ? "peer body" : "old body",
      );
      storage.outsideWrite({ chronicleStartTime: 103 });
      append(editor, " + mine");
      const readsBefore = storage.afterSelect.mock.calls.length;
      await expect(flush()).rejects.toThrow("scene content conflict");
      expect(
        storage.bodyWrites().map(({ baseVersion }) => baseVersion),
      ).toEqual([1]);
      expect(storage.afterSelect).toHaveBeenCalledTimes(readsBefore);
      expect(docText(storage.row.content)).toBe(
        includesBody ? "peer body" : "old body",
      );
      expect(storage.row.version).toBe(2);
    },
  );

  it("surfaces a foreshadow failure at the same scene version without retrying", async () => {
    const storage = scene();
    const editor = await open(mode, storage.node);
    storage.beforeBodySave.mockReturnValueOnce("FORESHADOW_VERSION_MISMATCH");
    append(editor, " + mine");
    await expect(flush()).rejects.toThrow("FORESHADOW_VERSION_MISMATCH");
    expect(storage.bodyWrites().map(({ baseVersion }) => baseVersion)).toEqual([
      0,
    ]);
    expect(storage.row).toMatchObject({ content: doc("old body"), version: 0 });
  });

  it("uses the raw legacy beats as the baseline on the first save", async () => {
    const storage = scene(JSON.stringify([oldBeat], null, 2));
    const editor = await open(mode, storage.node);
    otherWindowDate(storage);
    append(editor, " + mine");
    await flush();
    expect(storage.bodyWrites().map(({ baseVersion }) => baseVersion)).toEqual([
      0, 1,
    ]);
    expect(docText(storage.row.content)).toBe("old body + mine");
    expect(JSON.parse(storage.row.unplacedBeatsDoc)).toEqual([
      { ...oldBeat, content: [{ type: "text", text: "legacy beat" }] },
    ]);
  });

  it("saves after a Grid beat handoff followed by another window's date change", async () => {
    const storage = scene();
    const editor = await open(mode, storage.node);
    await act(() => addUnplacedBeatFromGrid(ID, "Grid beat"));
    const gridBeats = storage.row.unplacedBeatsDoc;
    expect(gridBeats).toContain("Grid beat");
    otherWindowDate(storage);
    append(editor, " + mine");
    await flush();
    expect(storage.bodyWrites().map(({ baseVersion }) => baseVersion)).toEqual([
      1, 2,
    ]);
    expect(docText(storage.row.content)).toBe("old body + mine");
    expect(storage.row.unplacedBeatsDoc).toBe(gridBeats);
  });

  it("saves after a Grid beat without a date change", async () => {
    const storage = scene();
    const editor = await open(mode, storage.node);
    await act(() => addUnplacedBeatFromGrid(ID, "Grid beat"));
    append(editor, " + mine");
    await flush();
    expect(storage.bodyWrites().map(({ baseVersion }) => baseVersion)).toEqual([
      1,
    ]);
    expect(docText(storage.row.content)).toBe("old body + mine");
  });

  it.each(["date", "story order"])(
    "saves after a %s change in this window followed by a Grid beat",
    async (kind) => {
      const storage = scene();
      const editor = await open(mode, storage.node);
      if (kind === "date") await changeDate();
      else {
        await act(() =>
          useTreeStore.getState().updateStoryTime(ID, "a1", "label"),
        );
        expect(storage.row.version).toBe(1);
      }
      await act(() => addUnplacedBeatFromGrid(ID, "Grid beat"));
      const gridBeats = storage.row.unplacedBeatsDoc;
      expect(gridBeats).toContain("Grid beat");
      append(editor, " + mine");
      await flush();
      expect(docText(storage.row.content)).toBe("old body + mine");
      expect(storage.row.unplacedBeatsDoc).toBe(gridBeats);
    },
  );

  it("saves after undoing a date change followed by a Grid beat", async () => {
    const storage = scene();
    const editor = await open(mode, storage.node);
    await changeDate();
    await act(() => useGlobalHistoryStore.getState().undo());
    await act(() => addUnplacedBeatFromGrid(ID, "Grid beat"));
    append(editor, " + mine");
    await flush();
    expect(docText(storage.row.content)).toBe("old body + mine");
    expect(storage.row.unplacedBeatsDoc).toContain("Grid beat");
  });

  // 残る制限：別の窓の「日付 → ビート」。見ていないビートがあるので拒む。
  it("keeps the typed text on screen when another window changed the date and the beats", async () => {
    const storage = scene();
    const editor = await open(mode, storage.node);
    otherWindowDate(storage);
    const outsideBeats = JSON.stringify([oldBeat]);
    storage.outsideWrite({ unplacedBeatsDoc: outsideBeats });
    append(editor, " + mine");
    await expect(flush()).rejects.toThrow();
    append(editor, " + more");
    await expect(flush()).rejects.toThrow();
    expect(editor.state.doc.textContent).toBe("old body + mine + more");
    expect(storage.row).toMatchObject({
      content: doc("old body"),
      unplacedBeatsDoc: outsideBeats,
      version: 2,
    });

    cleanup();
    const opening = open(mode, storage.node);
    if (mode === "central") {
      fireEvent.click(
        await screen.findByText(i18next.t("sceneLoad.openSavedBody")),
      );
    }
    append(await opening, " + after");
    // 閉じた画面の保存の控えは残り、まとめて流すと失敗のまま。
    await expect(flush()).rejects.toThrow(
      mode === "central" ? "AutoSave is paused" : "scene content conflict",
    );
    await waitFor(() =>
      expect(docText(storage.row.content)).toBe("old body + after"),
    );
  });

  it("saves after a date change during IME composition", async () => {
    const storage = scene();
    const editor = await open(mode, storage.node);
    fireEvent.compositionStart(editor.view.dom);
    expect(isEditorComposing(editor)).toBe(true);
    await changeDate();
    expect(isEditorComposing(editor)).toBe(true);
    expect(editor.state.doc.textContent).toBe("old body");
    fireEvent.compositionEnd(editor.view.dom);
    append(editor, " + IME");
    await flush();
    expect(docText(storage.row.content)).toBe("old body + IME");
  });

  it("saves after a date change while an inline AI diff is pending", async () => {
    const storage = scene();
    const editor = await open(mode, storage.node);
    const generated = " + AI";
    const projectionKey = editor.view.dom.closest<HTMLElement>(
      "[data-editor-loaded-projection-key]",
    )?.dataset.editorLoadedProjectionKey;
    expect(projectionKey).toBeTruthy();
    const insertPos = editor.state.doc.content.size - 1;
    act(() => {
      const ai = useInlineAiStore.getState();
      expect(
        ai.startGeneration({
          commandId: "continue",
          mode: "insert",
          originalRange: null,
          originalText: "",
          insertPos,
          abortController: new AbortController(),
          activeEditor: editor,
          activeEditorGroup: mode === "central" ? 0 : null,
          projectionKey,
        }),
      ).toBe(true);
      editor.view.dispatch(
        editor.state.tr
          .insertText(generated, insertPos)
          .setMeta("inlineAiInsert", true)
          .setMeta("addToHistory", false),
      );
      ai.setGeneratedRange({
        from: insertPos,
        to: insertPos + generated.length,
      });
      ai.finishGeneration("test-model");
      if (mode === "linear")
        useLinearEditorStore.getState().setInlineAiOwner(ID);
    });
    await changeDate();
    expect(useInlineAiStore.getState().status).toBe("diffShown");
    expect(editor.state.doc.textContent).toBe("old body + AI");
    expect(storage.bodyWrites()).toEqual([]);
    fireEvent.click(await screen.findByText(i18next.t("inlineAi.accept")));
    expect(useInlineAiStore.getState().status).toBe("idle");
    await flush();
    expect(docText(storage.row.content)).toBe("old body + AI");
    expect(storage.bodyWrites().map(({ baseVersion }) => baseVersion)).toEqual([
      1,
    ]);
  });
});

it("saves after a date change while backfilling the loaded beat preview", async () => {
  const storage = scene();
  storage.row.content = JSON.stringify({
    type: "doc",
    content: [
      { type: "sceneBeat", content: [{ type: "text", text: "placed beat" }] },
      { type: "paragraph", content: [{ type: "text", text: "old body" }] },
    ],
  });
  const view = render(
    <EditorPane
      nodeId={ID}
      groupIndex={0}
      contentType="scene"
      onFocus={noop}
    />,
  );
  await waitFor(() => {
    expect(editorIn(view.container).isEditable).toBe(true);
    // 列だけ DB に補完し、本文の保存は発生させない。
    expect(storage.row.version).toBe(1);
    expect(storage.row).toHaveProperty("placedBeatPreview", '["placed beat"]');
    expect(storage.bodyWrites()).toEqual([]);
  });
  const editor = editorIn(view.container);
  otherWindowDate(storage);
  append(editor, " + mine");
  await flush();
  expect(storage.row.version).toBe(3);
  expect(docText(storage.row.content)).toContain("old body + mine");
});
