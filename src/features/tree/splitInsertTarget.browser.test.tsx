/**
 * 実 Chromium で、分割表示の右の区画の操作が右の文書に入ることを守る。
 * 以前は貼り付け・ドロップ・右クリック・パネルの挿入が左の区画に入った。
 * SceneEditor と EditorPane は実物。mock は画面の外枠と、読み書きの境界だけ。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { page, userEvent } from "vitest/browser";
import type { Editor } from "@tiptap/core";

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(async () => ({})),
  listen: vi.fn(async () => () => {}),
  emit: vi.fn(async () => {}),
  isTauri: () => false,
}));
vi.mock("@/features/editor/Breadcrumb", () => ({ Breadcrumb: () => null }));
vi.mock("@/features/editor/TabBar", () => ({
  TabBar: () => null,
  DRAG_DATA_KEY: "application/grimodex-tab",
  DRAG_GROUP_KEY: (group: number) => `application/grimodex-tab-g${group}`,
}));
vi.mock("@/features/editor/SceneMetaChipRow", () => ({
  SceneMetaChipRow: () => null,
}));
vi.mock("@/features/revision/RevisionHistoryModal", () => ({
  RevisionHistoryModal: () => null,
}));
vi.mock("@/features/editor/AsciiSplash", () => ({
  AsciiSplash: () => <div data-ascii-splash />,
}));
vi.mock("@/features/editor/document/loadEditorDocument", () => ({
  targetFromTab: (_contentType: string, id: string) => ({
    kind: "tree",
    id,
    nodeType: "scene",
    storage: "database",
  }),
  loadEditorDocument: vi.fn(async (target: { id: string }) => ({
    binding: { ...target, loadedVersion: 0 },
    content: {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: `${target.id} body` }],
        },
      ],
    },
    unplacedBeatsDoc: "[]",
    projectId: "project-1",
  })),
}));
vi.mock("@/features/editor/document/sceneSidecars", () => ({
  loadSceneSidecars: vi.fn(async () => ({
    authorshipSpans: [],
    foreshadowAnchors: [],
  })),
  applySceneSidecars: vi.fn(),
}));
vi.mock("@/features/tree/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/tree/api")>()),
  saveSceneContentInner: vi.fn(async () => ({
    placedBeatPreview: null,
    unplacedBeatPreview: null,
    contentVersion: 1,
    contentUpdatedAt: new Date().toISOString(),
  })),
}));
// autosave の間隔だけ短くする。
vi.mock(
  "@/features/settings/hooks/useEditorSettings",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/features/settings/hooks/useEditorSettings")
      >();
    return {
      ...actual,
      useEditorSettings: () => ({
        ...actual.useEditorSettings(),
        autoSaveDelay: 300,
      }),
    };
  },
);
vi.mock("@/features/attribution/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/attribution/api")>()),
  loadAuthorshipSpans: vi.fn(async () => []),
  saveAuthorshipSpans: vi.fn(async () => {}),
}));
vi.mock("@/features/foreshadow/saveAnchors", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/foreshadow/saveAnchors")
  >()),
  saveForeshadowAnchors: vi.fn(async () => []),
}));
vi.mock("@/features/post-effect/syncAnnotations", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/post-effect/syncAnnotations")
  >()),
  saveAnnotationAnchors: vi.fn(async () => {}),
}));
vi.mock("@/features/editor/beat/mentionApi", () => ({
  upsertSceneBeatMentions: vi.fn(async () => {}),
}));
vi.mock("@/features/editor/beat/beatPovCacheApi", () => ({
  upsertSceneBeatPovOverrides: vi.fn(async () => {}),
}));

import i18next from "@/lib/i18n";
import { saveSceneContentInner } from "@/features/tree/api";
import { toast } from "sonner";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { _resetDocumentSaveCoordinatorForTests } from "@/features/editor/document/documentSaveCoordinator";
import { _resetRetainedEditorRecoveryDraftsForTests } from "@/features/editor/editorSaveRegistry";
import { _resetTimelapseBodyWriteTailsForTests } from "@/features/timelapse/bodyWriteMode";
import { useEditorStore } from "@/features/editor/editorStore";
import { useTabStore } from "@/features/editor/tabStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import { SceneEditor } from "./SceneEditor";
import { useTreeStore } from "./treeStore";

const LEFT = "scene-left";
const RIGHT = "scene-right";

function editorOf(container: HTMLElement, group: 0 | 1): Editor | undefined {
  const dom = container.querySelector(
    `[data-editor-group="${group}"] .tiptap`,
  ) as (HTMLElement & { editor?: Editor }) | null;
  return dom?.editor;
}

async function openSplit() {
  const view = render(
    <div style={{ width: 900, height: 500, display: "flex" }}>
      <SceneEditor />
    </div>,
  );
  await waitFor(() => {
    expect(editorOf(view.container, 0)?.getText()).toBe(`${LEFT} body`);
    expect(editorOf(view.container, 1)?.getText()).toBe(`${RIGHT} body`);
    expect(useEditorStore.getState().rightEditor).not.toBeNull();
  });
  const left = editorOf(view.container, 0)!;
  const right = editorOf(view.container, 1)!;
  // 左に選択範囲を置いてから、右を実際にクリックする。
  await userEvent.click(left.view.dom);
  act(() => void left.commands.setTextSelection({ from: 1, to: 6 }));
  await userEvent.click(right.view.dom.querySelector("p")!);
  act(() => void right.commands.setTextSelection(1));
  await waitFor(() => expect(useTabStore.getState().activeGroupIndex).toBe(1));
  return { view, left, right };
}

function paste(editor: Editor, data: Record<string, string>) {
  const clipboardData = new DataTransfer();
  for (const [type, value] of Object.entries(data)) {
    clipboardData.setData(type, value);
  }
  editor.view.dom.dispatchEvent(
    new ClipboardEvent("paste", {
      clipboardData,
      bubbles: true,
      cancelable: true,
    }),
  );
}

function sourcesOf(editor: Editor, text: string): unknown[] {
  const found: unknown[] = [];
  editor.state.doc.descendants((node) => {
    if (node.isText && node.text?.includes(text)) {
      found.push(
        node.marks.find((m) => m.type.name === "authorship")?.attrs.source,
      );
    }
  });
  return found;
}

const OPERATIONS: Array<
  [string, string, (right: Editor) => Promise<void> | void]
> = [
  [
    "アプリのパネルでコピーした文の貼り付け",
    "ai",
    (right) =>
      paste(right, {
        "text/html": '<span data-grimodex-source="ai">INSERTED</span>',
        "text/plain": "INSERTED",
      }),
  ],
  [
    "書式なしの貼り付け",
    "unknown",
    (right) => {
      right.view.dom.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "V",
          code: "KeyV",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
      paste(right, { "text/plain": "INSERTED" });
    },
  ],
  [
    "断片のドロップ",
    "human",
    (right) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.setData(
        "application/x-grimodex-snippet",
        JSON.stringify({
          id: "s1",
          content: "INSERTED",
          source: "human",
          originalContent: null,
        }),
      );
      const box = right.view.dom.querySelector("p")!.getBoundingClientRect();
      right.view.dom.dispatchEvent(
        new DragEvent("drop", {
          dataTransfer,
          clientX: box.left + 2,
          clientY: box.top + box.height / 2,
          bubbles: true,
          cancelable: true,
        }),
      );
    },
  ],
  [
    "右クリックの断片の差し込み",
    "human",
    async (right) => {
      await userEvent.click(right.view.dom.querySelector("p")!, {
        button: "right",
      });
      await userEvent.click(
        page.getByText(i18next.t("editor.contextMenu.insertFromSnippet")),
      );
      await userEvent.click(page.getByText("snippet-title"));
    },
  ],
  [
    "パネルの挿入",
    "human",
    () =>
      void useEditorStore
        .getState()
        .insertFromSnippet("s1", "INSERTED", "human", null),
  ],
];

beforeEach(async () => {
  vi.mocked(saveSceneContentInner).mockClear();
  await page.viewport(1000, 600);
  publishCurrentProjectId("project-1");
  setCurrentWorkspaceIdentity({ path: "/split-insert.gdx", openRevision: 1 });
  useProjectStore.setState({ currentProjectId: "project-1" });
  useSnippetStore.setState({
    entries: [
      {
        id: "s1",
        title: "snippet-title",
        content: "INSERTED",
        contentSource: "human",
      },
    ],
    loadEntries: async () => {},
    incrementUsageCount: async () => {},
  } as never);
  useTreeStore.setState({
    projectId: "project-1",
    activeSceneId: LEFT,
    nodes: [LEFT, RIGHT].map((id) => ({
      id,
      projectId: "project-1",
      parentId: null,
      nodeType: "scene",
      title: id,
      sourceUri: null,
    })),
  } as never);
  useTabStore.setState({
    tabs: [{ nodeId: LEFT, contentType: "scene", isPreview: false }],
    activeTabId: LEFT,
    secondaryTabs: [{ nodeId: RIGHT, contentType: "scene", isPreview: false }],
    secondaryActiveTabId: RIGHT,
    secondaryGroupOpen: true,
    activeGroupIndex: 0,
    splitDirection: "right",
    isLinearMode: false,
    isDraggingTab: false,
    tabStateHydrated: true,
  } as never);
});

afterEach(() => {
  discardAllAutoSaves();
  cleanup();
  _resetDocumentSaveCoordinatorForTests();
  _resetRetainedEditorRecoveryDraftsForTests();
  _resetTimelapseBodyWriteTailsForTests();
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
});

describe("分割表示の差し込み先（実 Chromium）", () => {
  it.each(OPERATIONS)(
    "右の区画の%sは、右の文書に入る",
    async (_name, source, operate) => {
      const { left, right } = await openSplit();
      const leftSelection = left.state.selection.toJSON();

      await operate(right);

      await waitFor(() => expect(right.getText()).toContain("INSERTED"));
      expect(sourcesOf(right, "INSERTED")).toEqual([source]);
      expect(left.getText()).toBe(`${LEFT} body`);
      expect(left.state.selection.toJSON()).toEqual(leftSelection);
      // 保存と文字数は右の文書に付き、左は保存されない。
      const save = vi.mocked(saveSceneContentInner);
      await waitFor(
        () =>
          expect(save).toHaveBeenCalledWith(
            RIGHT,
            expect.objectContaining({
              content: expect.stringContaining("INSERTED"),
            }),
          ),
        { timeout: 5000 },
      );
      const saved = save.mock.calls.at(-1)![1] as { charCount?: number };
      expect(saved.charCount).toBeGreaterThan(`${RIGHT} body`.length);
      expect(save.mock.calls.map(([id]) => id)).not.toContain(LEFT);
      // 取り消しは右の文書に付く。
      expect(left.can().undo()).toBe(false);
      act(() => void right.commands.undo());
      expect(right.getText()).toBe(`${RIGHT} body`);
    },
  );

  it("右の区画が空の時は、左に入れずに知らせる", async () => {
    const { left } = await openSplit();
    const error = vi.spyOn(toast, "error");

    act(() => useTabStore.getState().closeAllTabsInGroup(1));
    await waitFor(() =>
      expect(useEditorStore.getState().rightEditor).toBeNull(),
    );
    const inserted = useEditorStore
      .getState()
      .insertFromSnippet("s1", "INSERTED", "human", null);

    expect(inserted).toBe(false);
    expect(left.getText()).toBe(`${LEFT} body`);
    expect(error).toHaveBeenCalledWith(
      i18next.t("editor.insertTargetUnavailable"),
    );
  });

  it("右の区画を閉じた後は、1 枚表示と同じく残った区画に入る", async () => {
    const { view } = await openSplit();

    act(() => useTabStore.getState().closeSecondaryGroup());
    await waitFor(() =>
      expect(
        view.container.querySelector('[data-editor-group="1"]'),
      ).toBeNull(),
    );
    await waitFor(() =>
      expect(useEditorStore.getState().editor).not.toBeNull(),
    );
    act(() => {
      useEditorStore
        .getState()
        .insertFromSnippet("s1", "INSERTED", "human", null);
    });

    expect(useEditorStore.getState().editor!.getText()).toContain("INSERTED");
  });
});
