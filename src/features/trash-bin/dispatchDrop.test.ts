// @vitest-environment happy-dom
/**
 * dispatchDrop の編集系経路で「ドロップされた pane の Editor」が
 * 優先されることを検証する回帰テスト (advisor 指摘の focus/drop ずれ修正)。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { encodeDocumentKey } from "@/features/editor/document/documentKey";
import { registerEditorDocument } from "@/features/editor/inlineAi/editorDocumentRegistry";
import { createInlineAIDiffPlugin } from "@/features/editor/inlineAi/InlineAIDiffPlugin";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import i18next from "@/lib/i18n";
import { useProjectStore } from "@/features/project/projectStore";
import { useCodexStore } from "@/features/codex/codexStore";
import * as visibility from "@/features/codex/context/codexHiddenFromAi";
import { createCodexMentionNodeExtension } from "@/features/codex/CodexMentionExtension";
import { sceneTextWithCodexMentions } from "@/features/codex/context/codexMentionText";
import type { CodexMatchRow } from "@/features/codex/codexMatchTargets";
import { dispatchDrop, pickupAndDispatch } from "./pickupHandlers";
import { useTrashBinStore } from "./trashBinStore";
import {
  useFocusedContentEditorStore,
  getFocusedEditor,
} from "@/store/focusedContentEditorStore";
import type { DropTarget } from "@/store/dropTargetRegistry";
import type { TrashItemData } from "./types";

const { restoreStructuralTrashItemMock, deleteTrashItem } = vi.hoisted(() => ({
  restoreStructuralTrashItemMock: vi.fn(),
  deleteTrashItem: vi.fn(),
}));
vi.mock("./api", () => ({
  restoreStructuralTrashItem: restoreStructuralTrashItemMock,
  deleteTrashItem,
}));

function makeEditor(initial = "<p></p>"): Editor {
  return new Editor({
    extensions: [StarterKit, AuthorshipMark],
    content: initial,
  });
}

function makeFragment(text: string): TrashItemData {
  return {
    id: "f1",
    projectId: "p",
    kind: "text-fragment",
    subKind: "text-fragment",
    originSceneId: null,
    originCodexId: null,
    previewText: text,
    previewMeta: null,
    payload: {
      text,
      spans: [
        {
          text,
          source: "human",
          model: null,
          chatMessageId: null,
          traceId: null,
          timestamp: null,
        },
      ],
    },
    charCount: [...text].length,
    isInteresting: false,
    deletedAt: new Date().toISOString(),
  };
}

function makeTarget(
  kind: DropTarget["kind"],
  editor: Editor | null,
): DropTarget {
  return {
    id: `${kind}-test`,
    kind,
    rect: () => null,
    accepts: () => true,
    onDrop: async () => {},
    getEditor: () => editor,
  };
}

describe("dispatchDrop editor target", () => {
  let focusedEditor: Editor;
  let droppedEditor: Editor;

  beforeEach(() => {
    restoreStructuralTrashItemMock.mockReset();
    focusedEditor = makeEditor();
    droppedEditor = makeEditor();
    useFocusedContentEditorStore
      .getState()
      .setCurrent({ kind: "scene", id: "focused" }, focusedEditor);
  });

  afterEach(() => {
    useInlineAiStore.getState().reset();
    focusedEditor.destroy();
    droppedEditor.destroy();
    useFocusedContentEditorStore.getState().setCurrent(null, null);
  });

  it("keeps the original when a peer diff locks the drop target", async () => {
    const key = encodeDocumentKey({
      kind: "tree",
      id: "scene",
      storage: "database",
    });
    const unregisterOwner = registerEditorDocument(focusedEditor, () => key);
    const unregisterTarget = registerEditorDocument(droppedEditor, () => key);
    const fragment = makeFragment("削除済み");
    useProjectStore.setState({ currentProjectId: fragment.projectId });
    useTrashBinStore.setState({
      activeProjectId: fragment.projectId,
      items: new Map([[fragment.id, fragment]]),
    });
    const ai = useInlineAiStore.getState();
    ai.startGeneration({
      commandId: "test",
      mode: "insert",
      originalRange: null,
      originalText: "",
      insertPos: 1,
      abortController: new AbortController(),
      activeEditor: focusedEditor,
    });
    ai.finishGeneration("test");
    const editor = droppedEditor;
    editor.registerPlugin(createInlineAIDiffPlugin(editor));
    const pickup = () =>
      useTrashBinStore.getState().pickup(fragment.id, () =>
        pickupAndDispatch(fragment, makeTarget("scene-editor", editor), {
          x: 0,
          y: 0,
        }),
      );
    try {
      await expect(pickup()).resolves.toMatchObject({
        ok: false,
        reason: "rejected",
        message: expect.any(String),
      });
      expect(editor.getText()).toBe("");
      expect(deleteTrashItem).not.toHaveBeenCalled();
      expect(useTrashBinStore.getState().items.get(fragment.id)).toBe(fragment);
      ai.reset();
      await expect(pickup()).resolves.toMatchObject({ ok: true });
      expect(editor.getText()).toBe("削除済み");
      expect(deleteTrashItem).toHaveBeenCalledWith(fragment.id);
      expect(useTrashBinStore.getState().items.has(fragment.id)).toBe(false);
    } finally {
      unregisterOwner();
      unregisterTarget();
    }
  });

  it("inserts into target.getEditor() editor, not the focused one", async () => {
    // Sanity: focused editor is the registered one
    expect(getFocusedEditor()).toBe(focusedEditor);

    const result = await dispatchDrop(
      makeFragment("DROPPED"),
      makeTarget("scene-editor", droppedEditor),
      { x: 0, y: 0 },
    );
    expect(result.ok).toBe(true);
    expect(droppedEditor.getText()).toContain("DROPPED");
    expect(focusedEditor.getText()).not.toContain("DROPPED");
  });

  it("falls back to focused editor when target.getEditor returns null", async () => {
    const result = await dispatchDrop(
      makeFragment("FALLBACK"),
      makeTarget("scene-editor", null),
      { x: 0, y: 0 },
    );
    expect(result.ok).toBe(true);
    expect(focusedEditor.getText()).toContain("FALLBACK");
  });

  it("rejects when no editor is available", async () => {
    useFocusedContentEditorStore.getState().setCurrent(null, null);
    const result = await dispatchDrop(
      makeFragment("X"),
      makeTarget("scene-editor", null),
      { x: 0, y: 0 },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("no-target");
    }
  });

  it("routes structural panel restore through one Native aggregate", async () => {
    restoreStructuralTrashItemMock.mockResolvedValue({
      newId: "restored-scene:trash-scene",
      brokenLinks: [],
    });
    const item: TrashItemData = {
      id: "trash-scene",
      projectId: "p1",
      kind: "structure-item",
      subKind: "scene",
      originSceneId: null,
      originCodexId: null,
      previewText: "Scene",
      previewMeta: null,
      payload: {
        originalId: "old-scene",
        title: "Scene",
        body: "{}",
        beats: "[]",
        povCharacterId: null,
        folderHintId: null,
        folderHintName: null,
        metadata: {
          synopsis: null,
          status: null,
          nodeType: "scene",
          locationId: null,
          sortOrder: "a0",
          storyTimeOrder: null,
          storyTimeLabel: null,
        },
        charCount: 0,
      },
      charCount: 5,
      isInteresting: true,
      deletedAt: "2026-08-13T00:00:00.000Z",
    };

    const result = await dispatchDrop(
      item,
      makeTarget("scenes-panel", null),
      { x: 0, y: 0 },
      "p1",
    );

    expect(result).toEqual({
      ok: true,
      newId: "restored-scene:trash-scene",
      brokenLinks: [],
    });
    expect(restoreStructuralTrashItemMock).toHaveBeenCalledWith(item, {});
  });
});

describe("dispatchDrop の言及の名前（AI と同じ判定）", () => {
  let visibleIds: Set<string>;
  let spy: ReturnType<typeof vi.spyOn> | undefined;
  const editors: Editor[] = [];

  function makeMentionSnippet(label: string): TrashItemData {
    const body = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "前" },
            { type: "mention", attrs: { id: "h1", label, kind: "codex" } },
            { type: "text", text: "後" },
          ],
        },
      ],
    });
    return {
      id: "s1",
      projectId: "p",
      kind: "structure-item",
      subKind: "snippet",
      originSceneId: null,
      originCodexId: null,
      previewText: "前後",
      previewMeta: null,
      payload: { body, contentSource: "human" },
      charCount: 2,
      isInteresting: false,
      deletedAt: new Date().toISOString(),
    } as unknown as TrashItemData;
  }

  function setCodexRows(
    rows: Partial<CodexMatchRow>[],
    projectId: string | null,
  ) {
    useCodexStore.setState({
      completionTargets: rows as CodexMatchRow[],
      completionTargetsProjectId: projectId,
    });
  }

  /** コードブロックの中に置いた挿入先（言及の node は置けない）。 */
  function codeEditor(): Editor {
    const editor = makeEditor("<pre><code>x</code></pre>");
    editors.push(editor);
    editor.commands.setTextSelection(2);
    return editor;
  }

  /** 言及の node を持つ段落の挿入先。 */
  function mentionEditor(): Editor {
    return new Editor({
      extensions: [
        StarterKit,
        AuthorshipMark,
        createCodexMentionNodeExtension(),
      ],
      content: "<p></p>",
    });
  }

  beforeEach(() => {
    visibleIds = new Set(["h1"]);
    spy = vi
      .spyOn(visibility, "visibleCodexForAi")
      .mockImplementation(async (ids) => ({
        ids: ids.filter((id) => visibleIds.has(id)),
        summaries: new Map(),
        suppressed: new Set(),
      }));
    useProjectStore.setState({ currentProjectId: "p" });
  });

  afterEach(() => {
    spy?.mockRestore();
    spy = undefined;
    for (const editor of editors.splice(0)) {
      if (!editor.isDestroyed) editor.destroy();
    }
    useCodexStore.setState({
      completionTargets: [],
      completionTargetsProjectId: null,
    });
  });

  it("隠した項目の言及は、コードブロックで断る（本文は変えず、名前も出ない）", async () => {
    visibleIds = new Set();
    setCodexRows([{ id: "h1", name: "新しい名", contextMode: "hidden" }], "p");
    const editor = codeEditor();
    const before = editor.state.doc;
    const result = await dispatchDrop(
      makeMentionSnippet("謎の男"),
      makeTarget("scene-editor", editor),
      { x: 0, y: 0 },
    );
    expect(result.ok).toBe(false);
    expect(editor.state.doc).toBe(before);
    expect(editor.getText()).not.toContain("謎の男");
    expect(editor.getText()).not.toContain("新しい名");
  });

  it("今の名前が見える言及は、コードブロックで今の名前の文字で入る", async () => {
    setCodexRows([{ id: "h1", name: "新しい名", contextMode: "always" }], "p");
    const editor = codeEditor();
    const result = await dispatchDrop(
      makeMentionSnippet("謎の男"),
      makeTarget("scene-editor", editor),
      { x: 0, y: 0 },
    );
    expect(result.ok).toBe(true);
    expect(editor.getText()).toContain("@新しい名");
    expect(editor.getText()).not.toContain("謎の男");
  });

  it("作品の一覧が別の作品のものなら、コードブロックで断る", async () => {
    setCodexRows(
      [{ id: "h1", name: "新しい名", contextMode: "always" }],
      "other",
    );
    const editor = codeEditor();
    const before = editor.state.doc;
    const result = await dispatchDrop(
      makeMentionSnippet("謎の男"),
      makeTarget("scene-editor", editor),
      { x: 0, y: 0 },
    );
    expect(result.ok).toBe(false);
    expect(editor.state.doc).toBe(before);
  });

  it("隠した項目の言及は、段落では node のまま入り、AI の文字に名前も label も出ない", async () => {
    visibleIds = new Set();
    setCodexRows([{ id: "h1", name: "新しい名", contextMode: "hidden" }], "p");
    const editor = mentionEditor();
    const result = await dispatchDrop(
      makeMentionSnippet("謎の男"),
      makeTarget("scene-editor", editor),
      { x: 0, y: 0 },
    );
    expect(result.ok).toBe(true);
    expect(JSON.stringify(editor.getJSON())).toContain('"label":"謎の男"');
    expect(
      sceneTextWithCodexMentions(editor.state.doc, new Map()),
    ).not.toContain("謎の男");
  });

  it("名前の判定は、挿入先の場面を指定して AI と同じ関数にかける", async () => {
    setCodexRows([{ id: "h1", name: "新しい名", contextMode: "always" }], "p");
    const editor = codeEditor();
    const key = encodeDocumentKey({
      kind: "tree",
      id: "scene-1",
      storage: "database",
    });
    const unregister = registerEditorDocument(editor, () => key);
    try {
      await dispatchDrop(
        makeMentionSnippet("謎の男"),
        makeTarget("scene-editor", editor),
        { x: 0, y: 0 },
      );
    } finally {
      unregister();
    }
    expect(spy).toHaveBeenCalledWith(["h1"], {
      projectId: "p",
      sceneId: "scene-1",
    });
  });

  it("名前の判定を待つ間に、同じエディタが別の場面へ替わったら断る（本文は変えない）", async () => {
    let resolveVisible:
      | ((value: {
          ids: string[];
          summaries: Map<string, string | null>;
          suppressed: Set<string>;
        }) => void)
      | undefined;
    spy?.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveVisible = resolve;
        }),
    );
    setCodexRows([{ id: "h1", name: "新しい名", contextMode: "always" }], "p");
    const editor = codeEditor();
    let key = encodeDocumentKey({
      kind: "tree",
      id: "scene-a",
      storage: "database",
    });
    const unregister = registerEditorDocument(editor, () => key);
    const before = editor.state.doc;
    try {
      const pending = dispatchDrop(
        makeMentionSnippet("謎の男"),
        makeTarget("scene-editor", editor),
        { x: 0, y: 0 },
      );
      await vi.waitFor(() => expect(resolveVisible).toBeDefined());
      key = encodeDocumentKey({
        kind: "tree",
        id: "scene-b",
        storage: "database",
      });
      resolveVisible?.({
        ids: ["h1"],
        summaries: new Map(),
        suppressed: new Set(),
      });
      const result = await pending;
      expect(result.ok).toBe(false);
      expect(editor.state.doc).toBe(before);
    } finally {
      unregister();
    }
  });

  it("名前の判定を待つ間に、文書キーの無い編集先の本文が替わったら断る", async () => {
    let resolveVisible:
      | ((value: {
          ids: string[];
          summaries: Map<string, string | null>;
          suppressed: Set<string>;
        }) => void)
      | undefined;
    spy?.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveVisible = resolve;
        }),
    );
    setCodexRows([{ id: "h1", name: "新しい名", contextMode: "always" }], "p");
    const editor = codeEditor();
    const pending = dispatchDrop(
      makeMentionSnippet("謎の男"),
      makeTarget("codex-editor", editor),
      { x: 0, y: 0 },
    );
    await vi.waitFor(() => expect(resolveVisible).toBeDefined());
    editor.commands.setContent("<pre><code>別の項目</code></pre>");
    resolveVisible?.({
      ids: ["h1"],
      summaries: new Map(),
      suppressed: new Set(),
    });
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(editor.getText()).toContain("別の項目");
    expect(editor.getText()).not.toContain("@新しい名");
  });

  it("名前の判定を待つ間に AI の書き込みが始まったら、待つ前と同じ返しで断る（本文は変えない）", async () => {
    let resolveVisible:
      | ((value: {
          ids: string[];
          summaries: Map<string, string | null>;
          suppressed: Set<string>;
        }) => void)
      | undefined;
    spy?.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveVisible = resolve;
        }),
    );
    setCodexRows([{ id: "h1", name: "新しい名", contextMode: "always" }], "p");
    const key = encodeDocumentKey({
      kind: "tree",
      id: "scene",
      storage: "database",
    });
    const editor = codeEditor();
    const owner = makeEditor();
    editors.push(owner);
    const unregisterTarget = registerEditorDocument(editor, () => key);
    const unregisterOwner = registerEditorDocument(owner, () => key);
    const before = editor.state.doc;
    const ai = useInlineAiStore.getState();
    try {
      const pending = dispatchDrop(
        makeMentionSnippet("謎の男"),
        makeTarget("scene-editor", editor),
        { x: 0, y: 0 },
      );
      await vi.waitFor(() => expect(resolveVisible).toBeDefined());
      ai.startGeneration({
        commandId: "test-lock-during-wait",
        mode: "insert",
        originalRange: null,
        originalText: "",
        insertPos: 1,
        abortController: new AbortController(),
        activeEditor: owner,
      });
      ai.finishGeneration("test-lock-during-wait");
      resolveVisible?.({
        ids: ["h1"],
        summaries: new Map(),
        suppressed: new Set(),
      });
      const result = await pending;
      expect(result).toMatchObject({
        ok: false,
        reason: "rejected",
        message: i18next.t("inlineAi.peerLocked"),
      });
      expect(editor.state.doc).toBe(before);
    } finally {
      unregisterTarget();
      unregisterOwner();
      ai.reset();
    }
  });

  it("名前の判定を待つ間にエディタが破棄されたら、例外にせず断る", async () => {
    let resolveVisible:
      | ((value: {
          ids: string[];
          summaries: Map<string, string | null>;
          suppressed: Set<string>;
        }) => void)
      | undefined;
    spy?.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveVisible = resolve;
        }),
    );
    setCodexRows([{ id: "h1", name: "新しい名", contextMode: "always" }], "p");
    const editor = codeEditor();
    const pending = dispatchDrop(
      makeMentionSnippet("謎の男"),
      makeTarget("scene-editor", editor),
      { x: 0, y: 0 },
    );
    await vi.waitFor(() => expect(resolveVisible).toBeDefined());
    editor.destroy();
    resolveVisible?.({
      ids: ["h1"],
      summaries: new Map(),
      suppressed: new Set(),
    });
    const result = await pending;
    expect(result.ok).toBe(false);
  });

  it("断片の作品が今の作品と違えば、コードブロックで断る", async () => {
    setCodexRows([{ id: "h1", name: "新しい名", contextMode: "always" }], "p");
    const editor = codeEditor();
    const before = editor.state.doc;
    const item = { ...makeMentionSnippet("謎の男"), projectId: "other" };
    const result = await dispatchDrop(
      item,
      makeTarget("scene-editor", editor),
      { x: 0, y: 0 },
    );
    expect(result.ok).toBe(false);
    expect(editor.state.doc).toBe(before);
  });
});
