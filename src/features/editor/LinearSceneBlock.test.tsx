// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, waitFor, act } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { getDocText } from "@/features/editor/RubyNode";

// リニアモードの本文消失バグの回帰テスト (コンポーネント結合)。
// - 読み込み成功: doc が保持され、編集後の unmount flush は persistSceneBody
//   (保存正本) に到達する。
// - 読み込み失敗 (スキーマ未知ノード等): editable が落ち、autosave/flush が
//   保存を **スキップ** する — 失敗 doc の保存こそが本文を空で上書きする
//   消失経路だったため、これが最終防衛線。
// - file-backed scene は EditorPane と同じ縮小スキーマ (taskList あり) を使う。

const {
  mockLoadSceneFull,
  mockLoadAuthorshipSpans,
  mockPersist,
  mockToastError,
  mockToastInfo,
  createdEditors,
} = vi.hoisted(() => ({
  mockLoadSceneFull: vi.fn(),
  mockLoadAuthorshipSpans: vi.fn().mockResolvedValue([]),
  mockPersist: vi
    .fn()
    .mockImplementation(async (_id, doc: { toJSON(): unknown }) => ({
      contentJson: JSON.stringify(doc.toJSON()),
      placedBeatPreview: null,
      unplacedBeatPreview: null,
      contentVersion: 1,
      contentUpdatedAt: "2026-08-11T00:00:00.000Z",
      dbTransactionCount: 1,
      foreshadowRows: [],
    })),
  mockToastError: vi.fn(),
  mockToastInfo: vi.fn(),
  createdEditors: [] as unknown[],
}));
const mockMarkEditorInputReady = vi.hoisted(() => vi.fn(() => true));

// 実 Editor (headless) を使う: スキーマ選択と setContent の挙動こそが
// テスト対象。useEditor / EditorContent (PM view の DOM mount) だけ
// 差し替え、ReactNodeViewRenderer 等は実物を残す (partial mock)。
vi.mock("@tiptap/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tiptap/react")>();
  const { Editor } = await import("@tiptap/core");
  const { useState, useEffect } = await import("react");
  return {
    ...actual,
    useEditor: (config: Record<string, unknown>, _deps?: unknown[]) => {
      const [editor] = useState(() => {
        const e = new Editor(config as never);
        createdEditors.push(e);
        return e;
      });
      useEffect(() => {
        return () => {
          editor.destroy();
        };
      }, [editor]);
      return editor;
    },
    EditorContent: () => <div data-testid="editor-content" />,
  };
});

const mockSaveBeatsOnly = vi.hoisted(() => vi.fn());
const mockSavePlacedBeatPreviewOnly = vi.hoisted(() => vi.fn());
const keepBanner = vi.hoisted(() => ({
  onKeepMine: async () => {},
  version: vi.fn(),
}));
vi.mock("@/features/tree/api", () => ({
  loadSceneFull: mockLoadSceneFull,
  getSceneVersion: keepBanner.version,
  saveSceneBeatsOnly: mockSaveBeatsOnly,
  savePlacedBeatPreviewOnly: mockSavePlacedBeatPreviewOnly,
}));
// Grid の書込みの直前の読み（loadBeatOperationTarget）は、各試験の偽の DB の列を返す模型にする。
const mockLoadBeatTarget = vi.hoisted(() => vi.fn());
vi.mock("@/features/editor/beat/loadBeatOperationTarget", () => ({
  loadBeatOperationTarget: mockLoadBeatTarget,
}));
vi.mock("@/features/agent-writes/prose", () => ({
  agentAcceptProseStage: vi.fn(async () => ({})),
}));
vi.mock("@/features/editor/persistSceneBody", () => ({
  persistSceneBody: mockPersist,
}));
vi.mock("@/features/editor/editorInputReady", () => ({
  createEditorInputScopeKey: ({
    projectId,
    workspacePath,
    workspaceOpenRevision,
  }: {
    projectId: string | null;
    workspacePath: string | null;
    workspaceOpenRevision: number;
  }) =>
    JSON.stringify([
      "editor-input-v1",
      workspacePath,
      workspaceOpenRevision,
      projectId,
    ]),
  markEditorInputReady: mockMarkEditorInputReady,
}));
vi.mock("@/features/attribution/api", async (original) => ({
  ...(await original<typeof import("@/features/attribution/api")>()),
  loadAuthorshipSpans: mockLoadAuthorshipSpans,
}));
vi.mock("@/features/editor/useCodexHighlight", () => ({
  useCodexHighlight: vi.fn(),
}));
vi.mock("@/features/foreshadow/saveAnchors", async (original) => ({
  ...(await original<typeof import("@/features/foreshadow/saveAnchors")>()),
  loadForeshadowAnchors: async () => [],
}));
vi.mock("@/features/attribution/useAttribution", () => ({
  useAttribution: vi.fn(),
}));
vi.mock("@/features/editor/useCharacterFade", () => ({
  useCharacterFade: vi.fn(),
}));
const mockUseLicenseEditableSync = vi.hoisted(() =>
  vi.fn(
    (
      editor: {
        setEditable: (editable: boolean, emitUpdate: boolean) => void;
      } | null,
      forceReadOnly = false,
      _documentKey: {
        kind: "tree";
        id: string;
        storage: "database" | "file";
      } | null = null,
      _loadedProjectId: string | null = null,
    ) => {
      editor?.setEditable(!forceReadOnly, false);
    },
  ),
);
vi.mock("@/features/license/useLicenseEditableSync", () => ({
  useLicenseEditableSync: mockUseLicenseEditableSync,
}));
vi.mock("sonner", () => ({
  toast: { error: mockToastError, info: mockToastInfo },
}));

// Inline AI の配線テスト。実 generate は network を叩くため useInlineAiDiff を
// スパイ化し、「スラッシュ → generate / palette / オーナーゲート」の配線だけを
// 検証する。Toolbar / Palette は状態ゲートを持つ重いコンポーネントなので
// 振る舞いを露出する最小スタブに差し替える。
const inlineAiSpies = vi.hoisted(() => ({
  generate: vi.fn(),
  accept: vi.fn(),
  reject: vi.fn(),
  rejectOrAbort: vi.fn(),
  retry: vi.fn(),
  rollback: vi.fn(() => useInlineAiStore.getState().reset()),
}));
vi.mock("@/features/editor/inlineAi/useInlineAiDiff", () => ({
  useInlineAiDiff: () => ({
    generate: inlineAiSpies.generate,
    accept: inlineAiSpies.accept,
    reject: inlineAiSpies.reject,
    rejectOrAbort: inlineAiSpies.rejectOrAbort,
    retry: inlineAiSpies.retry,
    rollback: inlineAiSpies.rollback,
    showProvidedText: vi.fn(),
    getActiveStagingId: () => null,
  }),
}));
// AI へ送る経路は hidden 判定（DB）を通る非同期の buildInlineAiContextForSend を使う。
const mockBuildContext = vi.hoisted(() =>
  vi.fn((..._args: unknown[]) => Promise.resolve({ sentinel: "ctx" })),
);
vi.mock("@/features/editor/inlineAi/inlineAiContext", () => ({
  buildInlineAiContextForSend: mockBuildContext,
}));
vi.mock("@/features/editor/inlineAi/InlineAIToolbar", () => ({
  InlineAIToolbar: ({
    onAccept,
    onReject,
    onRetry,
  }: {
    onAccept: () => void;
    onReject: () => void;
    onRetry: () => void;
  }) => (
    <div data-testid="inline-ai-toolbar">
      <button data-testid="ai-accept" onClick={onAccept} />
      <button data-testid="ai-reject" onClick={onReject} />
      <button data-testid="ai-retry" onClick={onRetry} />
    </div>
  ),
}));
vi.mock("@/features/editor/inlineAi/InlineAIPalette", () => ({
  InlineAIPalette: ({
    open,
    preselectedCommand,
    onSubmit,
    onClose,
  }: {
    open: boolean;
    preselectedCommand: { id: string } | null;
    onSubmit: (c: unknown, p: string) => void;
    onClose: () => void;
  }) =>
    open ? (
      <div
        data-testid="inline-ai-palette"
        data-command={preselectedCommand?.id ?? ""}
      >
        <button
          data-testid="palette-submit"
          onClick={() => onSubmit(preselectedCommand, "テーマ")}
        />
        <button data-testid="palette-close" onClick={onClose} />
      </div>
    ) : null,
}));

// 実装は本物の useAutoSave を使いつつ、テストから pending を arm できるよう
// 最後に生成されたインスタンスを捕捉する (render〜effect 間の arm 窓は
// テストから直接は再現できないため)。
const autoSaveCtl = vi.hoisted(
  () =>
    ({ last: null }) as {
      last: { schedule: () => void; flush: () => Promise<void> } | null;
    },
);
vi.mock("@/hooks/useAutoSave", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useAutoSave")>();
  return {
    ...actual,
    useAutoSave: (
      saveFn: () => Promise<void>,
      delayMs?: number,
      lifecycle?: Parameters<typeof actual.useAutoSave>[2],
    ) => {
      const inst = actual.useAutoSave(saveFn, delayMs, lifecycle);
      autoSaveCtl.last = inst;
      return inst;
    },
  };
});
vi.mock("@/features/settings/hooks/useEditorSettings", () => ({
  useEditorSettings: () => ({
    autoSaveDelay: 600000,
    showLineNumbers: false,
    linearBeatDisplay: "full",
    fontFamily: "serif",
    fontSize: 16,
    lineHeight: 1.8,
    maxContentWidth: 800,
    wordBreak: "normal",
    lineBreak: "auto",
    paragraphIndent: 0,
    paragraphSpacing: 8,
    spellCheck: false,
  }),
}));

const isFileBackedNodeMock = vi.hoisted(() => vi.fn().mockReturnValue(false));
vi.mock("@/features/external-mount/externalRootStore", () => ({
  isFileBackedNode: isFileBackedNodeMock,
}));

// tabStore は layoutStore→codexStore の eager 連鎖を引き込むため最小モック。
// dirty 配線 (setTabDirty 呼び出し) はこの spy で assert する。dirtyTabIds は
// 外部 flush (saveScene) の dirty ゲート (dirtyGatedSaveHandler) が参照する
// ため、setTabDirty の呼び出しを反映する実 Set として維持する。
const mockDirtyTabIds = vi.hoisted(() => new Set<string>());
const mockSetTabDirty = vi.hoisted(() =>
  vi.fn((document: string | { id: string }, dirty: boolean) => {
    const id = typeof document === "string" ? document : document.id;
    if (dirty) mockDirtyTabIds.add(id);
    else mockDirtyTabIds.delete(id);
  }),
);
vi.mock("@/features/editor/tabStore", () => ({
  useTabStore: {
    getState: () => ({
      setTabDirty: mockSetTabDirty,
      dirtyTabIds: mockDirtyTabIds,
    }),
  },
}));
vi.mock("@/features/editor/editorSessionStore", () => ({
  useEditorSessionStore: {
    getState: () => ({
      setDocumentDirty: mockSetTabDirty,
      dirtyDocumentIds: mockDirtyTabIds,
      isDocumentDirty: (document: string | { id: string }) =>
        mockDirtyTabIds.has(
          typeof document === "string" ? document : document.id,
        ),
    }),
  },
}));
// conflict バナーは i18n + tabStore に依存するので描画だけ落とす
// (バナー自体の挙動は ExternalEditConflictBanner 側の責務)。
vi.mock("@/features/editor/ExternalEditConflictBanner", () => ({
  ExternalEditConflictBanner: (props: { onKeepMine: () => Promise<void> }) => {
    keepBanner.onKeepMine = props.onKeepMine;
    return null;
  },
}));

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", StubResizeObserver);

import { LinearSceneBlock } from "./LinearSceneBlock";
import { EMPTY_PROSEMIRROR_DOC } from "@/features/import/core/importSourceDocument";
import { kakuyomuBodyToProseMirror } from "@/features/import/kakuyomuMarkup";
import { novelBodyToProseMirror } from "@/features/import/novelImporter";

const MENTION_CONTENT = JSON.stringify({
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        { type: "text", text: "主人公は" },
        { type: "mention", attrs: { id: "entry-1", label: "アリス" } },
        { type: "text", text: "と出会った。" },
      ],
    },
  ],
});

const TASKLIST_CONTENT = JSON.stringify({
  type: "doc",
  content: [
    {
      type: "taskList",
      content: [
        {
          type: "taskItem",
          attrs: { checked: false },
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "GFM タスク本文" }],
            },
          ],
        },
      ],
    },
  ],
});

const ALIEN_CONTENT = JSON.stringify({
  type: "doc",
  content: [{ type: "node-from-the-future" }],
});

import { runGridBeatMutation } from "./beat/gridBeatMutationQueue";
import { handOffSceneVersion } from "./sceneVersionHandoff";
import { useLinearEditorStore } from "./linearEditorStore";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  _resetRetainedEditorRecoveryDraftsForTests,
  saveScene,
} from "@/features/editor/editorSaveRegistry";
import { useSceneContentStore } from "@/features/editor/sceneContentStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import {
  holdConflict,
  setUnseenWriteDelivery,
} from "@/features/concurrency/keepConflictHold";
import { AlreadyNotifiedSaveError } from "@/features/editor/document/saveErrors";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { useProjectStore } from "@/features/project/projectStore";
import {
  useUnplacedBeatsStore,
  type UnplacedBeat,
} from "@/features/editor/beat/unplacedBeatsStore";
import { DndContext } from "@dnd-kit/core";
import { listPlacedBeatsFromJson } from "@/features/editor/beat/listPlacedBeats";
import { UnplacedBeatItem } from "./UnplacedBeatItem";

const TEST_PROJECT_ID = "project-1";

/** Grid の編集に渡す、開いている未配置の行（before）。試験ではこの時点で置き場と DB が一致している。 */
function openedBeat(sceneId: string, id: string): UnplacedBeat {
  const row = useUnplacedBeatsStore
    .getState()
    .getBeats(sceneId)
    .find((beat) => beat.id === id);
  if (!row) throw new Error(`test: no beat ${id}`);
  return row;
}

/** 画面の上の未配置ビートの欄（先頭の 1 件）。 */
function FirstBeatField({ sceneId }: { sceneId: string }) {
  const beat = useUnplacedBeatsStore((s) => s.sceneBeats[sceneId]?.[0]);
  return beat ? (
    <DndContext>
      <UnplacedBeatItem
        sceneId={sceneId}
        beat={beat}
        mainEditor={null}
        setMentionPopup={() => {}}
      />
    </DndContext>
  ) : null;
}

function sceneFull(content: string, unplacedBeatsDoc = "[]") {
  return {
    content,
    unplacedBeatsDoc,
    projectId: TEST_PROJECT_ID,
    version: 0,
  };
}

function lastEditor(): Editor {
  return createdEditors[createdEditors.length - 1] as Editor;
}

function renderBlock({
  isActive = false,
  onFocus = () => {},
}: {
  isActive?: boolean;
  onFocus?: (sceneId: string, editor: Editor) => void;
} = {}) {
  return render(
    <LinearSceneBlock
      sceneId="scene-0001"
      isMounted={true}
      isActive={isActive}
      placeholderHeight={300}
      onHeightChange={() => {}}
      onFocus={onFocus}
    />,
  );
}

beforeEach(() => {
  // 前の試験が残した下書きで、次の読込みが選ぶ帯を出さないように空にする。
  _resetRetainedEditorRecoveryDraftsForTests();
  mockLoadSceneFull.mockReset();
  mockLoadAuthorshipSpans.mockReset();
  mockLoadAuthorshipSpans.mockResolvedValue([]);
  mockPersist.mockClear();
  mockToastError.mockClear();
  mockToastInfo.mockClear();
  mockUseLicenseEditableSync.mockClear();
  mockSetTabDirty.mockClear();
  mockDirtyTabIds.clear();
  isFileBackedNodeMock.mockReturnValue(false);
  createdEditors.length = 0;
  useExternalWriteStore.getState().clear();
  useTreeStore.setState({ nodePreviews: {} });
  mockSavePlacedBeatPreviewOnly.mockClear();
  inlineAiSpies.generate.mockClear();
  inlineAiSpies.accept.mockClear();
  inlineAiSpies.reject.mockClear();
  inlineAiSpies.rejectOrAbort.mockClear();
  inlineAiSpies.retry.mockClear();
  mockBuildContext.mockClear();
  mockMarkEditorInputReady.mockClear();
  useProjectStore.setState({ currentProjectId: TEST_PROJECT_ID });
  // グローバル単一 store / オーナーはテスト間で漏らさない。
  useInlineAiStore.getState().reset();
  useLinearEditorStore.getState().setInlineAiOwner(null);
});

describe("LinearSceneBlock: 作者の印", () => {
  it.each([true, false])("本文の印あり=%s での読込み", async (marked) => {
    const attrs = {
      source: "unknown",
      model: "m",
      chatMessageId: "chat",
      traceId: "trace",
      timestamp: "2026-01-01T00:00:00Z",
      manualOverride: true,
      originalLength: 2,
      toolName: "tool",
      toolVersion: "1",
    };
    mockLoadSceneFull.mockResolvedValue(
      sceneFull(
        JSON.stringify({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                {
                  type: "text",
                  text: "甲",
                  marks: marked ? [{ type: "authorship", attrs }] : [],
                },
                { type: "text", text: "乙" },
              ],
            },
          ],
        }),
      ),
    );
    mockLoadAuthorshipSpans.mockResolvedValue([
      { fromPos: 1, toPos: 3, source: "ai" },
    ]);
    renderBlock({ isActive: true });
    await waitFor(() => expect(mockMarkEditorInputReady).toHaveBeenCalled());
    const doc = lastEditor().state.doc;
    expect(doc.textContent).toBe("甲乙");
    expect(doc.nodeAt(1)?.marks[0]?.attrs).toEqual(
      marked ? attrs : expect.objectContaining({ source: "ai" }),
    );
    expect(doc.nodeAt(2)?.marks.length).toBe(marked ? 0 : 1);
    expect(mockPersist).not.toHaveBeenCalled();
  });
});

describe("LinearSceneBlock: 本文消失ガード", () => {
  it("読み込んだ枠だけの本文から欠けた削除確認控えを store に補い、DB 保存しない", async () => {
    mockLoadSceneFull.mockResolvedValue(
      sceneFull(
        JSON.stringify({
          type: "doc",
          content: [
            {
              type: "sceneBeat",
              attrs: { id: "beat-1" },
              content: [{ type: "text", text: "枠だけ" }],
            },
          ],
        }),
      ),
    );

    renderBlock();

    await waitFor(() => {
      expect(useTreeStore.getState().nodePreviews["scene-0001"]?.placed).toBe(
        '["枠だけ"]',
      );
    });
    expect(mockPersist).not.toHaveBeenCalled();
    expect(mockSavePlacedBeatPreviewOnly).not.toHaveBeenCalled();
  });

  it("mention 入りシーンを失わずロードし、編集後の unmount flush は persistSceneBody に到達する", async () => {
    mockLoadSceneFull.mockResolvedValue(sceneFull(MENTION_CONTENT));
    const { unmount } = renderBlock();

    await waitFor(() => {
      expect(getDocText(lastEditor().state.doc)).toContain("主人公は");
    });
    expect(lastEditor().isEditable).toBe(true);
    expect(
      mockUseLicenseEditableSync.mock.calls.some(
        ([, forceReadOnly]) => forceReadOnly === true,
      ),
    ).toBe(true);
    expect(mockUseLicenseEditableSync).toHaveBeenLastCalledWith(
      lastEditor(),
      false,
      { kind: "tree", id: "scene-0001", storage: "database" },
      TEST_PROJECT_ID,
    );
    expect(mockToastError).not.toHaveBeenCalled();

    // ユーザー編集 → autosave pending → unmount flush → 保存正本へ
    lastEditor().commands.insertContentAt(1, "追記");
    unmount();
    await waitFor(() => {
      expect(mockPersist).toHaveBeenCalledWith(
        "scene-0001",
        expect.anything(),
        {
          baseVersion: 0,
          sceneBodyBaseline: {
            version: 0,
            contentJson: MENTION_CONTENT,
            unplacedBeatsDoc: "[]",
          },
          timelapseDocumentIdentity: {
            domain: "editor",
            entityId: "scene-0001",
            entityType: "scene",
            projectId: TEST_PROJECT_ID,
            storage: "database",
          },
          writer: "editor-autosave",
          removedForeshadowMarks: { setupIds: [], foreshadowIds: [] },
          unplacedBeatsDoc: "[]",
        },
      );
    });
  });

  it("スキーマ未知ノードで読み込み失敗したら editable を落とし、保存をスキップする", async () => {
    mockLoadSceneFull.mockResolvedValue(sceneFull(ALIEN_CONTENT));
    const { unmount } = renderBlock();

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalled();
    });
    expect(lastEditor().isEditable).toBe(false);
    expect(mockUseLicenseEditableSync).toHaveBeenLastCalledWith(
      lastEditor(),
      true,
      null,
      null,
    );

    // 仮に doc が編集されても (commands は editable を無視する)、
    // 失敗 doc の保存 = 本文の空上書きなので flush は skip される。
    lastEditor().commands.insertContentAt(0, "x");
    unmount();
    expect(mockPersist).not.toHaveBeenCalled();
  });

  it.each([
    ["取込みの共通の空の本文", EMPTY_PROSEMIRROR_DOC],
    [".novel の本文の無い話", novelBodyToProseMirror("")],
    ["カクヨム記法の本文の無い話", kakuyomuBodyToProseMirror("")],
    ["content の無い doc", JSON.stringify({ type: "doc" })],
  ])("%s は空の本文として開け、打つと保存される", async (_name, content) => {
    mockLoadSceneFull.mockResolvedValue(sceneFull(content));
    const { unmount } = renderBlock();

    await waitFor(() => {
      expect(lastEditor().isEditable).toBe(true);
    });
    expect(mockToastError).not.toHaveBeenCalled();
    expect(getDocText(lastEditor().state.doc)).toBe("");
    await saveScene("scene-0001");
    expect(mockPersist).not.toHaveBeenCalled();

    lastEditor().commands.insertContentAt(1, "追記");
    await saveScene("scene-0001");
    expect(mockPersist).toHaveBeenCalledTimes(1);
    const [, savedDoc] = mockPersist.mock.calls[0]!;
    expect(getDocText(savedDoc as Parameters<typeof getDocText>[0])).toBe(
      "追記",
    );
    unmount();
  });

  it("mount で editor registry に登録され、unmount で解除される", async () => {
    // Toolbar / SceneMetaPanel が「active シーンの editor」をフォーカス無しで
    // 引くための registry (フォーカス依存だとリニア入場直後にツールバーが
    // 消える)。
    mockLoadSceneFull.mockResolvedValue(sceneFull(MENTION_CONTENT));
    const { unmount } = renderBlock();
    await waitFor(() => {
      expect(
        useLinearEditorStore.getState().editorsById["scene-0001"],
      ).toBeDefined();
    });
    expect(useLinearEditorStore.getState().editorsById["scene-0001"]).toBe(
      lastEditor(),
    );
    unmount();
    expect(
      useLinearEditorStore.getState().editorsById["scene-0001"],
    ).toBeUndefined();
  });

  it("ロード完了まで skeleton を表示し、完了後に本文と文字数を出す", async () => {
    let resolveLoad!: (v: ReturnType<typeof sceneFull>) => void;
    mockLoadSceneFull.mockReturnValue(
      new Promise((res) => {
        resolveLoad = res;
      }),
    );
    const { container } = renderBlock();

    // ロード中: skeleton が出て、本文/文字数 ("0 字") は invisible で隠れる
    // (textContent には残るので可視性はクラスで assert する。project 言語
    // 未設定 → 文字数単位 "字" が i18n で出る)
    expect(
      container.querySelector("[data-testid='editor-content-loading']"),
    ).not.toBeNull();
    const hiddenWrap = container.querySelector(".invisible");
    expect(hiddenWrap).not.toBeNull();
    expect(hiddenWrap!.textContent).toContain("0 字");

    resolveLoad(sceneFull(MENTION_CONTENT));
    await waitFor(() => {
      expect(
        container.querySelector("[data-testid='editor-content-loading']"),
      ).toBeNull();
    });
    expect(container.textContent).toContain("字");
  });

  it("本文取得後も sidecar hydration 完了までは編集対象として公開しない", async () => {
    let resolveAuthorship!: (value: []) => void;
    const onFocus = vi.fn();
    mockLoadSceneFull.mockResolvedValue(sceneFull(MENTION_CONTENT));
    mockLoadAuthorshipSpans.mockReturnValue(
      new Promise<[]>((resolve) => {
        resolveAuthorship = resolve;
      }),
    );
    renderBlock({ onFocus });

    await waitFor(() => {
      expect(getDocText(lastEditor().state.doc)).toContain("主人公は");
    });
    expect(lastEditor().isEditable).toBe(false);
    expect(
      useLinearEditorStore.getState().editorsById["scene-0001"],
    ).toBeUndefined();
    (lastEditor().options.onFocus as ((event: unknown) => void) | undefined)?.(
      {},
    );
    expect(onFocus).not.toHaveBeenCalled();

    resolveAuthorship([]);
    await waitFor(() => {
      expect(lastEditor().isEditable).toBe(true);
      expect(useLinearEditorStore.getState().editorsById["scene-0001"]).toBe(
        lastEditor(),
      );
    });
    (lastEditor().options.onFocus as ((event: unknown) => void) | undefined)?.(
      {},
    );
    expect(onFocus).toHaveBeenCalledWith("scene-0001", lastEditor());
  });

  it("active blockだけがcanonical key付きのlinear foreground readyを公開する", async () => {
    mockLoadSceneFull.mockResolvedValue(sceneFull(MENTION_CONTENT));
    const view = renderBlock({ isActive: false });

    await waitFor(() => {
      expect(getDocText(lastEditor().state.doc)).toContain("主人公は");
    });
    expect(mockMarkEditorInputReady).not.toHaveBeenCalled();

    view.rerender(
      <LinearSceneBlock
        sceneId="scene-0001"
        isMounted
        isActive
        placeholderHeight={300}
        onHeightChange={() => {}}
        onFocus={() => {}}
      />,
    );

    await waitFor(() => {
      expect(mockMarkEditorInputReady).toHaveBeenCalledWith(
        { kind: "tree", id: "scene-0001", storage: "database" },
        expect.anything(),
        true,
        {
          authority: "linear",
          groupIndex: null,
          foreground: true,
          scopeKey: expect.any(String),
        },
      );
    });
    const surface = view.container.querySelector(
      '[data-editor-input-authority="linear"]',
    );
    expect(surface).toHaveAttribute("data-editor-input-group", "none");
    expect(surface).toHaveAttribute(
      "data-editor-loaded-document-key",
      "tree:database:scene-0001",
    );
    expect(surface).toHaveAttribute(
      "data-editor-target-document-key",
      "tree:database:scene-0001",
    );
    expect(surface?.getAttribute("data-editor-input-scope-key")).toBe(
      surface?.getAttribute("data-editor-loaded-scope-key"),
    );
    expect(surface).toHaveAttribute("data-editor-input-foreground", "true");
  });

  it("editor.spellCheck 設定が本文ラッパーの spellcheck 属性に届く", async () => {
    // 設定UIのみ存在し contenteditable に届かなかった配線漏れの regression
    // gate。spellcheck は属性継承するため、ラッパー div に付けば中の
    // contenteditable に効く。
    mockLoadSceneFull.mockResolvedValue(sceneFull(MENTION_CONTENT));
    const { container } = renderBlock();
    await waitFor(() => {
      expect(container.querySelector("div[spellcheck]")).not.toBeNull();
    });
    expect(
      container.querySelector("div[spellcheck]")!.getAttribute("spellcheck"),
    ).toBe("false");
  });

  it("setEditable の doc 未変更 'update' では autosave が arm されない", async () => {
    // TipTap の setEditable は既定で 'update' を emit する (steps 空)。
    // これが schedule を arm すると「編集していないのに保存」が走り、
    // 未ロード窓では本文消失の引き金になる (実機で useLicenseEditableSync の
    // mount 同期が踏んでいた経路)。docChanged ゲートの回帰テスト。
    mockLoadSceneFull.mockResolvedValue(sceneFull(MENTION_CONTENT));
    const { unmount } = renderBlock();
    await waitFor(() => {
      expect(getDocText(lastEditor().state.doc)).toContain("主人公は");
    });

    // doc を変えずに 'update' を emit (license 同期と同じ呼び方)
    lastEditor().setEditable(false);
    lastEditor().setEditable(true);
    unmount();
    expect(mockPersist).not.toHaveBeenCalled();
  });

  it("ロード完了前に autosave が arm されても unmount flush は空 doc を保存しない", async () => {
    // ロードを解決しないことで「未ロード窓」を固定する。実機ログでは
    // EditorPane 側の同型の穴 (mount 直後の空エディタ + ロード前に arm された
    // pending + switchScene 冒頭の flush) が空 doc を DB に書き込み
    // 「リニアモード解除で本文全消失」になっていた。未ロード doc の保存禁止
    // (loadFailedRef 初期値 true) は mount 時点から効く必要がある。
    mockLoadSceneFull.mockReturnValue(new Promise(() => {}));
    const { unmount } = renderBlock();

    // 未ロード窓で autosave が arm されたケース (arm 経路は問わない)
    autoSaveCtl.last!.schedule();
    unmount();
    expect(mockPersist).not.toHaveBeenCalled();
  });

  it("file-backed シーンは縮小スキーマでロードされ taskList を保持する", async () => {
    isFileBackedNodeMock.mockReturnValue(true);
    mockLoadSceneFull.mockResolvedValue(sceneFull(TASKLIST_CONTENT));
    renderBlock();

    await waitFor(() => {
      expect(getDocText(lastEditor().state.doc)).toContain("GFM タスク本文");
    });
    expect(lastEditor().schema.nodes.taskList).toBeDefined();
    expect(mockToastError).not.toHaveBeenCalled();
  });
});

// リニアモードが flush/dirty/resync インフラ (editorSaveRegistry /
// dirtyTabIds / sceneContentStore / reloadNonce) に乗っている
// ことの回帰テスト。未配線だと: agent 書き込み・Codex 改名波及が stale DB を
// read-modify-write して直近編集を消す / 外部ファイル変更が未保存編集を
// サイレント上書きする / 取り込み・resync が editor doc に届かず次の autosave
// が外部変更を巻き戻す — いずれも本文消失級 (2026-06-12 横断レビュー)。
describe("LinearSceneBlock: flush/dirty/resync インフラ配線", () => {
  async function renderLoaded() {
    mockLoadSceneFull.mockResolvedValue(sceneFull(MENTION_CONTENT));
    const utils = renderBlock();
    await waitFor(() => {
      expect(getDocText(lastEditor().state.doc)).toContain("主人公は");
    });
    return utils;
  }

  it("saveScene(sceneId) で外部から flush できる (editorSaveRegistry 配線)", async () => {
    const { unmount } = await renderLoaded();
    const { registeredSaveHandlerIds } =
      await import("@/features/editor/editorSaveRegistry");
    expect(registeredSaveHandlerIds()).toContain("scene-0001");

    lastEditor().commands.insertContentAt(1, "追記");
    await saveScene("scene-0001");
    expect(mockPersist).toHaveBeenCalledWith("scene-0001", expect.anything(), {
      baseVersion: 0,
      sceneBodyBaseline: {
        version: 0,
        contentJson: MENTION_CONTENT,
        unplacedBeatsDoc: "[]",
      },
      timelapseDocumentIdentity: {
        domain: "editor",
        entityId: "scene-0001",
        entityType: "scene",
        projectId: TEST_PROJECT_ID,
        storage: "database",
      },
      writer: "editor-autosave",
      removedForeshadowMarks: { setupIds: [], foreshadowIds: [] },
      unplacedBeatsDoc: "[]",
    });

    unmount();
    expect(registeredSaveHandlerIds()).not.toContain("scene-0001");
  });

  it("編集で dirty を立て、保存成功と unmount で解除する (dirtyTabIds 配線)", async () => {
    const { unmount } = await renderLoaded();
    const documentKey = {
      kind: "tree",
      id: "scene-0001",
      storage: "database",
    };
    expect(mockSetTabDirty).not.toHaveBeenCalledWith(
      documentKey,
      true,
      expect.any(String),
    );

    lastEditor().commands.insertContentAt(1, "追記");
    expect(mockSetTabDirty).toHaveBeenCalledWith(
      documentKey,
      true,
      expect.any(String),
    );

    mockSetTabDirty.mockClear();
    await saveScene("scene-0001");
    expect(mockSetTabDirty).toHaveBeenCalledWith(
      documentKey,
      false,
      expect.any(String),
    );

    mockSetTabDirty.mockClear();
    unmount();
    expect(mockSetTabDirty).toHaveBeenCalledWith(
      documentKey,
      false,
      expect.any(String),
    );
  });

  it("保存スキップ時 (未ロード窓) は dirty を解除しない", async () => {
    mockLoadSceneFull.mockReturnValue(new Promise(() => {}));
    renderBlock();
    await waitFor(() => {
      expect(createdEditors.length).toBeGreaterThan(0);
    });
    await saveScene("scene-0001");
    expect(mockPersist).not.toHaveBeenCalled();
    expect(mockSetTabDirty).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: "scene-0001" }),
      false,
      expect.any(String),
    );
  });

  it("inline-AI の所有中は flush を拒否し、終了後に作者の稿を保存する", async () => {
    // 保存の準備を経ず直接セッションを開始し、予約がある場合の保存側の判定を確認する。
    await renderLoaded();
    lastEditor().commands.insertContentAt(1, "編集"); // autosave を arm
    act(() => {
      useInlineAiStore.getState().startGeneration({
        commandId: "continue",
        mode: "insert",
        originalRange: null,
        originalText: "",
        insertPos: 0,
        abortController: new AbortController(),
        activeEditor: lastEditor(),
      });
    });
    await expect(autoSaveCtl.last!.flush()).rejects.toMatchObject({
      name: "AlreadyNotifiedSaveError",
    });
    expect(mockPersist).not.toHaveBeenCalled();
    act(() => useInlineAiStore.getState().reset());
    await autoSaveCtl.last!.flush();
    expect(mockPersist).toHaveBeenCalledTimes(1);
    expect(getDocText(mockPersist.mock.calls[0][1])).toContain("編集");
  });

  it("別エディタが inline-AI owner のときは自分の armed autosave を解除しない", async () => {
    // owner 判定は onUpdate の gate と同じ activeEditor 一致。リニアは複数
    // エディタがグローバル単一 store を共有するため、status だけで消すと
    // 他シーンの通常編集の保存が失われる。
    await renderLoaded();
    lastEditor().commands.insertContentAt(1, "編集");
    act(() => {
      useInlineAiStore.getState().startGeneration({
        commandId: "continue",
        mode: "insert",
        originalRange: null,
        originalText: "",
        insertPos: 0,
        abortController: new AbortController(),
        activeEditor: null, // 別エディタ (このブロックではない)
      });
    });
    await autoSaveCtl.last!.flush();
    expect(mockPersist).toHaveBeenCalledTimes(1);
  });

  it("保存 (await) 中に入った編集は dirty を維持する (編集世代カウンタ)", async () => {
    // coreSave が doc を捕捉して await している間に次の編集が入った場合、
    // 保存完了時の無条件 setTabDirty(false) がその編集の dirty=true を
    // クロバーすると、外部 flush の dirty ゲートが clean 誤判定 → headless
    // 適用の resync が未保存編集を上書き消失させる (Fix 2 の保証破り)。
    await renderLoaded();
    lastEditor().commands.insertContentAt(1, "編集A");
    expect(mockDirtyTabIds.has("scene-0001")).toBe(true);
    mockPersist.mockImplementationOnce(async (_id, doc) => {
      // 保存の await 中に次の編集が入る
      lastEditor().commands.insertContentAt(1, "編集B");
      return {
        contentJson: JSON.stringify(doc.toJSON()),
        placedBeatPreview: null,
        unplacedBeatPreview: null,
        contentVersion: 1,
        contentUpdatedAt: "2026-08-11T00:00:00.000Z",
        dbTransactionCount: 1,
        foreshadowRows: [],
      };
    });
    mockSetTabDirty.mockClear();
    await saveScene("scene-0001");
    expect(mockPersist).toHaveBeenCalledTimes(1);
    // 世代不一致 → dirty は維持 (解除しない)
    expect(mockSetTabDirty).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: "scene-0001" }),
      false,
      expect.any(String),
    );
    expect(mockDirtyTabIds.has("scene-0001")).toBe(true);
  });

  it("setLiveContent (agent 書き込み/改名波及の resync) を editor doc に反映する", async () => {
    await renderLoaded();
    const RESYNC_GROUP = -1; // renameEngine の sentinel
    useSceneContentStore.getState().setLiveContent(
      { kind: "tree", id: "scene-0001", storage: "database" },
      {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "エージェントが追記した本文" }],
          },
        ],
      },
      RESYNC_GROUP,
    );
    // rAF coalesce 越しに doc が追従する
    await waitFor(() => {
      expect(getDocText(lastEditor().state.doc)).toContain(
        "エージェントが追記した本文",
      );
    });
    // emitUpdate:false なので resync 自体は autosave を arm しない
    expect(mockPersist).not.toHaveBeenCalled();
  });

  it("別シーンの Inline AI が diffShown でも file-backed reloadNonce を反映する", async () => {
    isFileBackedNodeMock.mockReturnValue(true);
    mockLoadSceneFull.mockResolvedValue(
      sceneFull(
        JSON.stringify({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "取り込み前の本文" }],
            },
          ],
        }),
      ),
    );
    renderBlock();
    await waitFor(() =>
      expect(getDocText(lastEditor().state.doc)).toContain("取り込み前の本文"),
    );
    const RELOADED = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "外部エディタで書き換えた本文" }],
        },
      ],
    });
    mockLoadSceneFull.mockResolvedValueOnce(sceneFull(RELOADED));
    act(() => {
      useInlineAiStore.getState().startGeneration({
        commandId: "continue",
        mode: "insert",
        originalRange: null,
        originalText: "",
        insertPos: 0,
        abortController: new AbortController(),
        activeEditor: null,
      });
      useInlineAiStore.getState().finishGeneration("other-scene-model");
      useExternalWriteStore.getState().bumpReloadNonce({
        kind: "tree",
        id: "scene-0001",
        storage: "file",
      });
    });

    await waitFor(() =>
      expect(getDocText(lastEditor().state.doc)).toContain(
        "外部エディタで書き換えた本文",
      ),
    );
    expect(useInlineAiStore.getState().status).toBe("diffShown");
    expect(mockLoadSceneFull).toHaveBeenCalledTimes(2);
  });

  it("reloadNonce が進んだら DB から再ロードする (外部 write feed 配線)", async () => {
    await renderLoaded();
    expect(mockLoadSceneFull).toHaveBeenCalledTimes(1);
    let releaseReload!: (value: ReturnType<typeof sceneFull>) => void;
    mockLoadSceneFull.mockReturnValueOnce(
      new Promise((resolve) => {
        releaseReload = resolve;
      }),
    );

    act(() => {
      useExternalWriteStore.getState().bumpReloadNonce({
        kind: "tree",
        id: "scene-0001",
        storage: "database",
      });
    });
    await waitFor(() => {
      expect(mockLoadSceneFull).toHaveBeenCalledTimes(2);
      expect(lastEditor().isEditable).toBe(false);
    });

    releaseReload(sceneFull(MENTION_CONTENT));
    await waitFor(() => {
      expect(lastEditor().isEditable).toBe(true);
      expect(mockUseLicenseEditableSync).toHaveBeenLastCalledWith(
        lastEditor(),
        false,
        { kind: "tree", id: "scene-0001", storage: "database" },
        TEST_PROJECT_ID,
      );
    });
  });
});

// B1 回帰ガード: リニアモードで / コマンドが効かなかった件の実行配線。
// SlashCommandExtension は extensions 共有でリニアでも発火していたが、
// CustomEvent を受けて実行するリスナーが EditorPane 専用だった。
describe("LinearSceneBlock: スラッシュコマンド実行配線", () => {
  async function renderLoaded(opts: { isActive?: boolean } = {}) {
    mockLoadSceneFull.mockResolvedValue(sceneFull(MENTION_CONTENT));
    const utils = renderBlock({ isActive: opts.isActive ?? false });
    await waitFor(() => {
      expect(getDocText(lastEditor().state.doc)).toContain("主人公は");
    });
    return utils;
  }

  function dispatchSlashCommand(command: Record<string, unknown>) {
    const ed = lastEditor();
    act(() => {
      ed.view.dom.dispatchEvent(
        new CustomEvent("inlineai:slash-command", {
          detail: { command },
          bubbles: true,
        }),
      );
    });
  }

  function startSession(commandId = "continue") {
    act(() => {
      useInlineAiStore.getState().startGeneration({
        commandId,
        mode: "insert",
        originalRange: null,
        originalText: "",
        insertPos: 0,
        abortController: new AbortController(),
      });
    });
  }

  it("insert-node (sceneBeat) は editor に Beat ノードを挿入する", async () => {
    await renderLoaded();

    dispatchSlashCommand({ id: "sceneBeat", kind: "insert-node" });

    const beats: string[] = [];
    lastEditor().state.doc.descendants((node) => {
      if (node.type.name === "sceneBeat") beats.push(node.attrs.id);
    });
    expect(beats).toHaveLength(1);
    expect(inlineAiSpies.generate).not.toHaveBeenCalled();
    expect(mockToastInfo).not.toHaveBeenCalled();
  });

  it("引数不要の AI コマンドは generate を呼び、自シーンをオーナーに設定する", async () => {
    inlineAiSpies.generate.mockReturnValueOnce(new Promise(() => {}));
    await renderLoaded({ isActive: true });

    dispatchSlashCommand({ id: "continue", mode: "insert" });

    await waitFor(() =>
      expect(inlineAiSpies.generate).toHaveBeenCalledTimes(1),
    );
    expect(inlineAiSpies.generate).toHaveBeenCalledWith(
      expect.objectContaining({ id: "continue" }),
      { sentinel: "ctx" },
      undefined,
      expect.objectContaining({ build: expect.any(Function) }),
    );
    expect(mockToastInfo).not.toHaveBeenCalled();
    expect(useLinearEditorStore.getState().inlineAiOwnerSceneId).toBe(
      "scene-0001",
    );
  });

  it("引数必須の AI コマンドはパレットを開き、submit で arg 付き generate を呼ぶ", async () => {
    const { getByTestId, queryByTestId } = await renderLoaded({
      isActive: true,
    });

    dispatchSlashCommand({ id: "describe", mode: "insert", needsArg: true });

    // まだ generate は呼ばれず、パレットが該当コマンドで開く
    expect(inlineAiSpies.generate).not.toHaveBeenCalled();
    const palette = await waitFor(() => getByTestId("inline-ai-palette"));
    expect(palette.getAttribute("data-command")).toBe("describe");

    act(() => {
      getByTestId("palette-submit").click();
    });

    await waitFor(() =>
      expect(inlineAiSpies.generate).toHaveBeenCalledTimes(1),
    );
    expect(mockBuildContext).toHaveBeenLastCalledWith(
      expect.objectContaining({ arg: "テーマ" }),
    );
    expect(inlineAiSpies.generate).toHaveBeenCalledWith(
      expect.objectContaining({ id: "describe" }),
      { sentinel: "ctx" },
      undefined,
      expect.objectContaining({ build: expect.any(Function) }),
    );
    // submit でパレットは閉じる
    expect(queryByTestId("inline-ai-palette")).toBeNull();
  });

  it("マウント済みオーナーのセッション進行中は新コマンドを弾く", async () => {
    await renderLoaded({ isActive: true });
    startSession(); // status = generating
    act(() => {
      // owner がマウント済み (editorsById に居る) = 解決可能なツールバーが
      // 画面に出ている状態。scene-0001 は mount 時に自己登録済み。
      useLinearEditorStore.getState().setInlineAiOwner("scene-0001");
    });

    dispatchSlashCommand({ id: "continue", mode: "insert" });

    expect(inlineAiSpies.generate).not.toHaveBeenCalled();
    expect(mockToastInfo).toHaveBeenCalled();
  });

  it("オーナー不在の残存セッション (別モードの残骸) は安全のため弾く", async () => {
    await renderLoaded({ isActive: true });
    startSession(); // status = generating だが owner は null のまま

    dispatchSlashCommand({ id: "continue", mode: "insert" });

    // ownership と rollback の経路が不明な残骸を自動 reset すると、別の
    // editor に残った生成本文を孤児化する。解決可能な owner が現れるまで弾く。
    expect(mockToastInfo).toHaveBeenCalled();
    expect(inlineAiSpies.generate).not.toHaveBeenCalled();
  });

  it("オーナーのときだけ Inline AI ツールバーを描画する", async () => {
    const { queryByTestId } = await renderLoaded({ isActive: true });

    // 初期 (オーナー未設定) は出さない
    expect(queryByTestId("inline-ai-toolbar")).toBeNull();

    // 自シーンがオーナーになると出す
    dispatchSlashCommand({ id: "continue", mode: "insert" });
    expect(queryByTestId("inline-ai-toolbar")).not.toBeNull();

    // 別シーンがオーナーなら消える
    act(() => {
      useLinearEditorStore.getState().setInlineAiOwner("other-scene");
    });
    expect(queryByTestId("inline-ai-toolbar")).toBeNull();
  });

  it("ツールバーの Accept/Reject/Retry は自シーンのハンドラへ配線される", async () => {
    const { getByTestId } = await renderLoaded({ isActive: true });
    dispatchSlashCommand({ id: "continue", mode: "insert" });

    act(() => getByTestId("ai-accept").click());
    expect(inlineAiSpies.accept).toHaveBeenCalledTimes(1);

    act(() => getByTestId("ai-reject").click());
    expect(inlineAiSpies.rejectOrAbort).toHaveBeenCalledTimes(1);

    act(() => getByTestId("ai-retry").click());
    expect(inlineAiSpies.retry).toHaveBeenCalledTimes(1);
  });

  it("オーナー進行中にアンマウントされたらセッションを中止する (本文消失ガード)", async () => {
    // unmount cleanup は reset() でセッションを畳む (in-flight stream の abort)。
    // 未 accept テキストの焼き込みは onUpdate の autosave ゲートが防ぐ — その
    // end-to-end は LinearSceneBlock.inlineAiBake.test.tsx で実エディタ検証する。
    const { unmount } = await renderLoaded({ isActive: true });
    act(() => {
      useLinearEditorStore.getState().setInlineAiOwner("scene-0001");
    });
    startSession();
    act(() => {
      useInlineAiStore.setState({ activeEditor: lastEditor() });
    });
    expect(useInlineAiStore.getState().status).toBe("generating");

    unmount();

    expect(useInlineAiStore.getState().status).toBe("idle");
  });
});

// perf 契約: タイピング中の文字数同期は 200ms trailing debounce で 1 回に
// 畳む (EditorStatsFooter と同じ)。毎打鍵で getDocText の O(doc) 全文走査と
// setCharCount によるブロック全体再レンダーを払わない — EditorPane では
// 5675145c で除去済みの固定費がリニア経路に残っていた回帰の gate。
describe("LinearSceneBlock: 文字数同期の debounce (perf 契約)", () => {
  it("打鍵バーストを 1 回の charCount 同期に畳み、200ms 休止後に表示へ反映する", async () => {
    mockLoadSceneFull.mockResolvedValue(sceneFull(MENTION_CONTENT));
    const { container, unmount } = render(
      <LinearSceneBlock
        sceneId="scene-0001"
        isMounted={true}
        isActive={false}
        placeholderHeight={300}
        onHeightChange={() => {}}
        onFocus={() => {}}
      />,
    );
    await waitFor(() => {
      expect(getDocText(lastEditor().state.doc)).toContain("主人公は");
    });
    const loadedCount = getDocText(lastEditor().state.doc).length;
    expect(container.textContent).toContain(
      `${loadedCount.toLocaleString()} 字`,
    );

    const origSetCharCount = useTreeStore.getState().setCharCount;
    const mockSetCharCount = vi.fn();
    useTreeStore.setState({ setCharCount: mockSetCharCount as never });
    vi.useFakeTimers();
    try {
      // 200ms 窓内の連打: tree 同期はまだ走らず、表示も据え置き
      act(() => {
        lastEditor().commands.insertContentAt(1, "あ");
        vi.advanceTimersByTime(100);
        lastEditor().commands.insertContentAt(1, "い");
        vi.advanceTimersByTime(100);
        lastEditor().commands.insertContentAt(1, "う");
      });
      expect(mockSetCharCount).not.toHaveBeenCalled();
      expect(container.textContent).toContain(
        `${loadedCount.toLocaleString()} 字`,
      );

      // 休止 200ms で 1 回だけ full-doc walk + 同期
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(mockSetCharCount).toHaveBeenCalledTimes(1);
      expect(mockSetCharCount).toHaveBeenCalledWith(
        "scene-0001",
        loadedCount + 3,
      );
      expect(container.textContent).toContain(
        `${(loadedCount + 3).toLocaleString()} 字`,
      );
    } finally {
      vi.useRealTimers();
      useTreeStore.setState({ setCharCount: origSetCharCount as never });
    }
    unmount();
  });

  it("pending の debounce タイマーは unmount 後に charCount 同期を発火しない", async () => {
    // console.error 監視は React 19 が unmount 後 setState に警告を出さない
    // ためヴァキュアス (mutation レビューで確認)。「unmount 後に tree 同期が
    // 走らない」を直接 assert する — cleanup の clearTimeout と isDestroyed
    // ガードの両方が消えたときに確実に落ちる。
    mockLoadSceneFull.mockResolvedValue(sceneFull(MENTION_CONTENT));
    const { unmount } = render(
      <LinearSceneBlock
        sceneId="scene-0001"
        isMounted={true}
        isActive={false}
        placeholderHeight={300}
        onHeightChange={() => {}}
        onFocus={() => {}}
      />,
    );
    await waitFor(() => {
      expect(getDocText(lastEditor().state.doc)).toContain("主人公は");
    });
    const origSetCharCount = useTreeStore.getState().setCharCount;
    const mockSetCharCount = vi.fn();
    useTreeStore.setState({ setCharCount: mockSetCharCount as never });
    vi.useFakeTimers();
    try {
      lastEditor().commands.insertContentAt(1, "あ");
      unmount();
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(mockSetCharCount).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      useTreeStore.setState({ setCharCount: origSetCharCount as never });
    }
  });
});

// 未配置ビートは本文とは別の列。追加ボタンなどは共有の置き場だけを変え、editor の
// update は起きないので、置き場の変更でも未保存の印と保存の予約が要る。
describe("LinearSceneBlock: 未配置ビートだけの変更", () => {
  const SCENE_ID = "scene-0001";

  const beat = (id: string): UnplacedBeat => ({
    id,
    beatType: "free",
    pov: null,
    collapsed: false,
    content: [{ type: "text", text: id }],
  });
  const store = () => useUnplacedBeatsStore.getState();
  const addBeat = (id = "beat-1") =>
    act(() => store().addBeat(SCENE_ID, beat(id)));

  /** persistSceneBody に渡った値を「保存した値」にする。 */
  let savedBeatsDocs: string[] = [];

  beforeEach(() => {
    store().resetForProject();
    savedBeatsDocs = [];
    mockPersist.mockImplementation(async (_sceneId, doc, options) => {
      savedBeatsDocs.push(options.unplacedBeatsDoc);
      return {
        contentJson: JSON.stringify(doc.toJSON()),
        placedBeatPreview: null,
        unplacedBeatPreview: null,
        contentVersion: 1,
        contentUpdatedAt: "2026-08-11T00:00:00.000Z",
        dbTransactionCount: 1,
        foreshadowRows: [],
      };
    });
  });

  async function renderLoaded(unplacedBeatsDoc = "[]") {
    mockLoadSceneFull.mockResolvedValue(
      sceneFull(MENTION_CONTENT, unplacedBeatsDoc),
    );
    const utils = renderBlock();
    await waitFor(() => {
      expect(lastEditor().isEditable).toBe(true);
      expect(getDocText(lastEditor().state.doc)).toContain("主人公は");
    });
    // 模擬は描画中に編集可能にするので、受け手と購読を登録する effect まで待つ。
    await act(async () => {});
    return utils;
  }

  /** 未保存の印も保存の予約も立っていないことを、flush と外からの保存で確かめる。 */
  async function expectNothingToSave() {
    expect(mockDirtyTabIds.has(SCENE_ID)).toBe(false);
    await autoSaveCtl.last!.flush();
    await saveScene(SCENE_ID);
    expect(mockPersist).not.toHaveBeenCalled();
  }

  it("未保存の印が立ち、予約した自動保存で保存される", async () => {
    const { unmount } = await renderLoaded();

    addBeat();

    expect(mockDirtyTabIds.has(SCENE_ID)).toBe(true);
    // flush は予約済みの保存がある時だけ書く。
    await autoSaveCtl.last!.flush();
    expect(savedBeatsDocs).toEqual([JSON.stringify([beat("beat-1")])]);
    expect(mockDirtyTabIds.has(SCENE_ID)).toBe(false);
    unmount();
  });

  it("遅延の timer だけで自動保存される", async () => {
    const { unmount } = await renderLoaded();
    vi.useFakeTimers();
    try {
      addBeat();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600_000 + 5_000);
      });
      expect(savedBeatsDocs).toEqual([JSON.stringify([beat("beat-1")])]);
    } finally {
      vi.useRealTimers();
    }
    unmount();
  });

  it("Grid の書込み中の変化では予約しない", async () => {
    const { unmount } = await renderLoaded();
    let finish!: () => void;
    const writing = runGridBeatMutation(SCENE_ID, async () => {
      // Grid は列の中で置き場を変えてから、自分で DB に書く。
      store().addBeat(SCENE_ID, beat("grid"));
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(store().getBeats(SCENE_ID)).toHaveLength(1);
    await expectNothingToSave();

    await act(async () => {
      finish();
      await writing;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    addBeat("beat-1");
    await saveScene(SCENE_ID);

    expect(savedBeatsDocs).toEqual([
      JSON.stringify([beat("grid"), beat("beat-1")]),
    ]);
    unmount();
  });

  it("外からの saveScene で保存される", async () => {
    const { unmount } = await renderLoaded();

    addBeat();
    await saveScene(SCENE_ID);

    expect(savedBeatsDocs).toEqual([JSON.stringify([beat("beat-1")])]);
    unmount();
  });

  it("画面を外す時の flush で保存される", async () => {
    const { unmount } = await renderLoaded();

    addBeat();
    unmount();

    await waitFor(() =>
      expect(savedBeatsDocs).toEqual([JSON.stringify([beat("beat-1")])]),
    );
  });

  it.each([
    [
      "書き換え",
      () => store().updateBeat(SCENE_ID, "beat-1", { collapsed: true }),
    ],
    ["削除", () => store().removeBeat(SCENE_ID, "beat-1")],
    ["並べ替え", () => store().reorder(SCENE_ID, 0, 1)],
  ])("未配置ビートの%sでも保存される", async (_name, mutate) => {
    const { unmount } = await renderLoaded(
      JSON.stringify([beat("beat-1"), beat("beat-2")]),
    );

    act(mutate);

    expect(mockDirtyTabIds.has(SCENE_ID)).toBe(true);
    await saveScene(SCENE_ID);
    expect(savedBeatsDocs).toEqual([
      JSON.stringify(store().getBeats(SCENE_ID)),
    ]);
    unmount();
  });

  it("保存した未配置ビートは、同じ場面を開き直した後も残る", async () => {
    const first = await renderLoaded();
    addBeat();
    first.unmount();
    await waitFor(() => expect(savedBeatsDocs).toHaveLength(1));
    // 置き場を空にして、保存された値だけから開き直す。
    store().resetForProject();

    const second = await renderLoaded(savedBeatsDocs[0]);

    expect(store().getBeats(SCENE_ID)).toEqual([beat("beat-1")]);
    second.unmount();
  });

  it("読込み直し（外部の Reload）の間は立たず、完了後に購読を張り直す", async () => {
    const { unmount } = await renderLoaded();
    let finishLoad: ((value: ReturnType<typeof sceneFull>) => void) | null =
      null;
    mockLoadSceneFull.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishLoad = resolve;
        }),
    );
    act(() => {
      useExternalWriteStore.getState().bumpReloadNonce({
        kind: "tree",
        id: SCENE_ID,
        storage: "database",
      });
    });
    await waitFor(() => expect(finishLoad).not.toBeNull());

    addBeat("while-loading");
    expect(mockDirtyTabIds.has(SCENE_ID)).toBe(false);
    // 置き場の購読先は project の入れ替えで消える。読込み完了で張り直す。
    store().resetForProject();
    await act(async () => finishLoad!(sceneFull(MENTION_CONTENT)));
    await waitFor(() => expect(lastEditor().isEditable).toBe(true));
    addBeat();
    await autoSaveCtl.last!.flush();

    expect(savedBeatsDocs).toEqual([JSON.stringify([beat("beat-1")])]);
    unmount();
  });

  it("読込み（load）の値の反映では立たない", async () => {
    const { unmount } = await renderLoaded();

    act(() => store().setBeats(SCENE_ID, [beat("beat-1")], "load"));

    await expectNothingToSave();
    unmount();
  });

  it("読込み前の変更では立たない", async () => {
    mockLoadSceneFull.mockReturnValue(new Promise(() => {}));
    const { unmount } = renderBlock();
    await waitFor(() => expect(createdEditors.length).toBeGreaterThan(0));

    addBeat();

    await expectNothingToSave();
    unmount();
  });

  it("読込みに失敗した場面の変更では立たない", async () => {
    mockLoadSceneFull.mockResolvedValue(sceneFull(ALIEN_CONTENT));
    const { unmount } = renderBlock();
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());

    addBeat();

    await expectNothingToSave();
    unmount();
  });

  it("書込みできない（license の読取り専用）間の変更では立たない", async () => {
    mockUseLicenseEditableSync.mockImplementation((editor) => {
      editor?.setEditable(false, false);
      return true as unknown as void;
    });
    try {
      mockLoadSceneFull.mockResolvedValue(sceneFull(MENTION_CONTENT));
      const { unmount } = renderBlock();
      await waitFor(() =>
        expect(getDocText(lastEditor().state.doc)).toContain("主人公は"),
      );
      await act(async () => {});

      addBeat();

      await expectNothingToSave();
      unmount();
    } finally {
      mockUseLicenseEditableSync.mockImplementation((editor, forceReadOnly) => {
        editor?.setEditable(!forceReadOnly, false);
      });
    }
  });

  it("外部の書き換えとの競合で止めている間は自動保存しない", async () => {
    const { unmount } = await renderLoaded();
    const documentKey = {
      kind: "tree" as const,
      id: SCENE_ID,
      storage: "database" as const,
    };
    act(() => {
      useExternalWriteStore.getState().pushConflict({
        documentKey,
        sceneId: SCENE_ID,
        domain: "prose",
        opType: "prose.stale",
        entityId: "stage-1",
      });
    });
    vi.useFakeTimers();
    try {
      addBeat();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600_000 + 5_000);
      });
      expect(mockPersist).not.toHaveBeenCalled();
      // 本文の編集と同じく、未保存の印は付けて保存を持ち越す。
      expect(mockDirtyTabIds.has(SCENE_ID)).toBe(true);
      await act(async () => {
        useExternalWriteStore.getState().shiftConflict(documentKey);
        await vi.advanceTimersByTimeAsync(600_000 + 5_000);
      });
      expect(savedBeatsDocs).toEqual([JSON.stringify([beat("beat-1")])]);
    } finally {
      vi.useRealTimers();
    }
    unmount();
  });

  const startInlineAi = (activeEditor: Editor | null) =>
    act(() => {
      useInlineAiStore.getState().startGeneration({
        commandId: "continue",
        mode: "insert",
        originalRange: null,
        originalText: "",
        insertPos: 0,
        abortController: new AbortController(),
        activeEditor,
      });
    });

  it("このブロックが AI の差分の持ち主の間は立たない", async () => {
    const { unmount } = await renderLoaded();
    startInlineAi(lastEditor());

    addBeat();

    expect(mockDirtyTabIds.has(SCENE_ID)).toBe(false);
    await autoSaveCtl.last!.flush();
    expect(mockPersist).not.toHaveBeenCalled();
    unmount();
  });

  it("別の editor が AI の差分の持ち主なら保存される", async () => {
    const { unmount } = await renderLoaded();
    startInlineAi(null);

    addBeat();
    await autoSaveCtl.last!.flush();

    expect(savedBeatsDocs).toEqual([JSON.stringify([beat("beat-1")])]);
    unmount();
  });

  it("別の場面の変更では立たない", async () => {
    const { unmount } = await renderLoaded();

    act(() => store().addBeat("scene-0002", beat("beat-1")));

    await expectNothingToSave();
    unmount();
  });
});

describe("LinearSceneBlock: 画面を通さない書込みの後の版の引継ぎ", () => {
  const SCENE_ID = "scene-0001";
  const db = { content: "", unplacedBeatsDoc: "[]", version: 0 };
  const beat = (id: string): UnplacedBeat => ({
    id,
    beatType: "free",
    pov: null,
    collapsed: false,
    content: [{ type: "text", text: id }],
  });
  const dbBeats = () =>
    (JSON.parse(db.unplacedBeatsDoc) as UnplacedBeat[]).map((b) => b.id);
  const addBeat = () =>
    act(() =>
      useUnplacedBeatsStore.getState().addBeat(SCENE_ID, beat("direct")),
    );

  /** 版を確かめる偽の DB。grimodex-db と同じく、版が違えば何も書かない。 */
  beforeEach(() => {
    Object.assign(db, {
      content: MENTION_CONTENT,
      unplacedBeatsDoc: "[]",
      version: 0,
    });
    useUnplacedBeatsStore.getState().resetForProject();
    useTreeStore.setState({
      projectId: TEST_PROJECT_ID,
      nodes: [{ id: SCENE_ID, nodeType: "scene", sourceUri: null } as never],
    });
    mockLoadSceneFull.mockImplementation(async () => ({
      ...db,
      projectId: TEST_PROJECT_ID,
    }));
    mockSaveBeatsOnly.mockReset();
    mockSaveBeatsOnly.mockImplementation(
      async (
        _id: string,
        payload: { unplacedBeatsDoc: string; baseVersion: number },
      ) => {
        if (payload.baseVersion !== db.version) throw new Error("conflict");
        db.unplacedBeatsDoc = payload.unplacedBeatsDoc;
        db.version += 1;
        return {
          unplacedBeatPreview: null,
          contentVersion: db.version,
          contentUpdatedAt: "2026-08-11T00:00:00.000Z",
        };
      },
    );
    mockPersist.mockImplementation(
      async (
        sceneId: string,
        doc: { toJSON(): unknown },
        options: { baseVersion?: number; unplacedBeatsDoc?: string },
      ) => {
        if (
          options.baseVersion !== undefined &&
          options.baseVersion !== db.version
        ) {
          throw new Error(`scene content conflict: ${sceneId}`);
        }
        db.content = JSON.stringify(doc.toJSON());
        db.unplacedBeatsDoc = options.unplacedBeatsDoc!;
        db.version += 1;
        return {
          contentJson: db.content,
          placedBeatPreview: null,
          unplacedBeatPreview: null,
          contentVersion: db.version,
          contentUpdatedAt: "2026-08-11T00:00:00.000Z",
          dbTransactionCount: 1,
          foreshadowRows: [],
        };
      },
    );
    mockLoadBeatTarget.mockImplementation(async () => {
      const beats = (JSON.parse(db.unplacedBeatsDoc) as unknown[]).filter(
        (beat) => beat != null && typeof beat === "object",
      );
      return {
        status: "loaded",
        projectId: TEST_PROJECT_ID,
        version: db.version,
        content: db.content,
        beats,
        placedBeatIds: new Set(
          listPlacedBeatsFromJson(JSON.parse(db.content)).map((p) => p.beatId),
        ),
        expectedTarget: {
          liveSceneFileBacked: false,
          sceneIncarnationId: "incarnation-1",
        },
      };
    });
  });

  async function renderLoaded() {
    const utils = renderBlock();
    await waitFor(() => {
      expect(lastEditor().isEditable).toBe(true);
      expect(getDocText(lastEditor().state.doc)).toContain("主人公は");
    });
    // 模擬は描画中に編集可能にするので、受け手と購読を登録する effect まで待つ。
    await act(async () => {});
    return utils;
  }
  const gridAdd = async () => {
    const { saveUnplacedBeatDraftFromGrid } =
      await import("@/features/editor/beat/addUnplacedBeatFromGrid");
    await act(() => saveUnplacedBeatDraftFromGrid(SCENE_ID, "grid", "grid"));
  };
  const typeBody = () =>
    act(() => {
      lastEditor().commands.insertContentAt(1, "追記");
    });
  const save = () => act(() => saveScene(SCENE_ID));

  /**
   * 書込みより前に出て、書込みの後に届いた読込み。読んだ列は書込みの前の値なので置き場へ入れず、
   * 書込みの後に読み直す（W10r-1）。読込みの版は書込みの版と同じ時に引き継がれ、本文は保存できる。
   */
  it("読込みが置き場を書込みの前に戻さなければ、Grid の版を引き継いで本文を保存でき、足した分も残る", async () => {
    let releaseLoad!: () => void;
    mockLoadSceneFull.mockImplementationOnce(() => {
      const read = { ...db, projectId: TEST_PROJECT_ID };
      return new Promise((resolve) => {
        releaseLoad = () => resolve(read);
      });
    });
    let releaseWrite!: () => void;
    const write = mockSaveBeatsOnly.getMockImplementation()!;
    mockSaveBeatsOnly.mockImplementationOnce(async (...args: unknown[]) => {
      await new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      return write(...args);
    });
    const { unmount } = renderBlock();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const { saveUnplacedBeatDraftFromGrid } =
      await import("@/features/editor/beat/addUnplacedBeatFromGrid");
    let writing!: Promise<void>;
    await act(async () => {
      writing = saveUnplacedBeatDraftFromGrid(SCENE_ID, "grid", "grid");
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await act(async () => {
      releaseLoad();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    await waitFor(() => expect(lastEditor().isEditable).toBe(true));
    await act(async () => {
      releaseWrite();
      await writing;
    });
    await typeBody();

    // 読込みは置き場を戻さないので、版は引き継がれ、本文は衝突せず保存できる。足した分は DB に残る。
    // Grid の保存は本文を変えない（置き場の列だけを書く）。本文の保存は、その版を引き継いで一つ進める。
    const versionBeforeSave = db.version;
    await save();
    expect(db.version).toBe(versionBeforeSave + 1);
    expect(db.content).toContain("追記");
    expect(dbBeats()).toEqual(["grid"]);
    unmount();
  });

  it("Grid で足した後に、直接足したビートを保存できる", async () => {
    const { unmount } = await renderLoaded();
    await gridAdd();
    addBeat();
    await save();

    expect(dbBeats()).toEqual(["grid", "direct"]);
    expect(mockToastError).not.toHaveBeenCalled();
    unmount();
  });

  it("Grid で書き換えた後も、直接足したビートを保存できる", async () => {
    const { editUnplacedBeatFromGrid } =
      await import("@/features/editor/beat/editUnplacedBeatFromGrid");
    const { unmount } = await renderLoaded();
    await gridAdd();
    await act(() =>
      editUnplacedBeatFromGrid(
        SCENE_ID,
        "grid",
        "edited",
        openedBeat(SCENE_ID, "grid"),
      ),
    );
    addBeat();
    await save();

    expect(dbBeats()).toEqual(["grid", "direct"]);
    expect(db.unplacedBeatsDoc).toContain("edited");
    expect(mockToastError).not.toHaveBeenCalled();
    unmount();
  });

  it("開いている欄は Grid の書換えに追いつき、その欄で打っても Grid の分が残る", async () => {
    const { editUnplacedBeatFromGrid } =
      await import("@/features/editor/beat/editUnplacedBeatFromGrid");
    const { unmount } = await renderLoaded();
    await gridAdd();
    const fieldIndex = createdEditors.length;
    const field = render(<FirstBeatField sceneId={SCENE_ID} />);
    await act(async () => {});
    await act(() =>
      editUnplacedBeatFromGrid(
        SCENE_ID,
        "grid",
        "edited",
        openedBeat(SCENE_ID, "grid"),
      ),
    );

    await act(async () => {
      const beatEditor = createdEditors[fieldIndex] as Editor;
      beatEditor.commands.focus("end");
      beatEditor.commands.insertContent("打鍵");
    });
    await save();

    expect(db.unplacedBeatsDoc).toContain("edited打鍵");
    expect(mockToastError).not.toHaveBeenCalled();
    field.unmount();
    unmount();
  });

  it("Grid で足した後に、打った本文を保存できる", async () => {
    const { unmount } = await renderLoaded();
    await gridAdd();
    await typeBody();
    await save();

    expect(db.content).toContain("追記");
    expect(dbBeats()).toEqual(["grid"]);
    expect(mockToastError).not.toHaveBeenCalled();
    unmount();
  });

  it("本文を打って未保存の間に Grid で足しても、本文とビートを保存できる", async () => {
    const { unmount } = await renderLoaded();
    await typeBody();
    await gridAdd();
    await save();

    expect(db.content).toContain("追記");
    expect(dbBeats()).toEqual(["grid"]);
    expect(mockToastError).not.toHaveBeenCalled();
    unmount();
  });

  it("外の書込みで版が進んだ後の Grid の追加では引き継がず、保存は拒まれる", async () => {
    const { unmount } = await renderLoaded();
    db.content = MENTION_CONTENT.replace("主人公は", "外の本文は");
    db.version += 1;
    const external = db.content;
    await gridAdd();
    await typeBody();

    await expect(save()).rejects.toThrow("conflict");
    expect(db.content).toBe(external);
    unmount();
  });

  it.each([false, true])(
    "AI の反映の後は、反映した本文の上に打って保存できる（反映時の変換: %s）",
    async (deferred) => {
      const { autoApplyProseProposal } =
        await import("@/features/agent-writes/autoApplyProse");
      const { unmount } = await renderLoaded();
      const editor = lastEditor();
      const composing = deferred
        ? vi.spyOn(editor.view, "composing", "get").mockReturnValue(true)
        : undefined;
      const persist = mockPersist.getMockImplementation()!;
      mockPersist.mockImplementationOnce(async (...args) => {
        const stale = JSON.parse(db.content) as object;
        const result = await persist(...args);
        useSceneContentStore
          .getState()
          .setLiveContent(
            { kind: "tree", id: SCENE_ID, storage: "database" },
            stale,
            -1,
          );
        return result;
      });
      await act(async () => {
        const outcome = await autoApplyProseProposal({
          stagingId: "stage-1",
          sceneId: SCENE_ID,
          text: "反映された文",
          mode: "append",
        } as never);
        expect(outcome).toEqual({ applied: true });
      });
      if (composing) {
        act(() => {
          composing.mockRestore();
          editor.view.dom.dispatchEvent(new Event("compositionend"));
        });
        await waitFor(() =>
          expect(getDocText(editor.state.doc)).toContain("反映された文"),
        );
      }
      expect(getDocText(editor.state.doc)).toContain("反映された文");
      await act(async () => {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
      });
      expect(getDocText(lastEditor().state.doc)).toContain("反映された文");
      await typeBody();
      await save();

      expect(mockPersist.mock.lastCall?.[2]).toMatchObject({
        baseVersion: 1,
        sceneBodyBaseline: {
          version: 1,
          contentJson: expect.stringContaining("反映された文"),
          unplacedBeatsDoc: "[]",
        },
      });
      expect(db.content).toContain("反映された文");
      expect(db.content).toContain("追記");
      expect(mockToastError).not.toHaveBeenCalled();
      unmount();
    },
  );

  it("linear で AI 自動反映と打鍵の保存を2回繰り返せる", async () => {
    const { autoApplyProseProposal } =
      await import("@/features/agent-writes/autoApplyProse");
    const { unmount } = await renderLoaded();
    const editor = lastEditor();
    const dbText = () =>
      getDocText(editor.schema.nodeFromJSON(JSON.parse(db.content)));
    let expected = "主人公はと出会った。";

    for (const [prose, typed, deferUntilCompositionEnd] of [
      ["反映1", "追記1", false],
      ["反映2", "追記2", true],
    ] as const) {
      const baseVersion = db.version;
      const composing = deferUntilCompositionEnd
        ? vi.spyOn(editor.view, "composing", "get").mockReturnValue(true)
        : undefined;
      await act(async () => {
        expect(
          await autoApplyProseProposal({
            stagingId: `stage-${baseVersion}`,
            sceneId: SCENE_ID,
            mode: "append",
            text: prose,
            baseVersion,
          }),
        ).toEqual({ applied: true });
      });
      expected += `\n${prose}`;
      expect(db.version).toBe(baseVersion + 1);
      expect(dbText()).toBe(expected);
      if (composing) {
        act(() => {
          composing.mockRestore();
          editor.view.dom.dispatchEvent(new Event("compositionend"));
        });
      }
      await waitFor(() => expect(getDocText(editor.state.doc)).toBe(expected));

      act(() => {
        editor.commands.insertContentAt(
          editor.state.doc.content.size - 1,
          typed,
        );
      });
      await save();
      expected += typed;
      expect(db.version).toBe(baseVersion + 2);
      expect(dbText()).toBe(expected);
      expect(getDocText(editor.state.doc)).toBe(expected);
    }
    unmount();
  });

  it("本文つきの引継ぎは版と同時に本文を当てる（直後に打っても反映が残る）", async () => {
    const { unmount } = await renderLoaded();
    db.content = MENTION_CONTENT.replace("主人公は", "反映後は");
    db.version += 1;
    // 本文の写し（rAF）より先に打つ。
    act(() => {
      handOffSceneVersion(SCENE_ID, {
        from: db.version - 1,
        to: db.version,
        contentJson: db.content,
        unplacedBeatsDoc: db.unplacedBeatsDoc,
      });
      lastEditor().commands.insertContentAt(1, "追記");
    });
    await save();

    expect(db.content).toContain("反映後は");
    expect(db.content).toContain("追記");
    unmount();
  });

  it("未保存の画面は、本文つきの引継ぎを受けず、版も進めない", async () => {
    const { unmount } = await renderLoaded();
    await typeBody();
    db.content = MENTION_CONTENT.replace("主人公は", "反映後は");
    db.version += 1;
    const applied = db.content;
    act(() => {
      handOffSceneVersion(SCENE_ID, {
        from: db.version - 1,
        to: db.version,
        contentJson: applied,
        unplacedBeatsDoc: db.unplacedBeatsDoc,
      });
    });

    expect(useExternalWriteStore.getState().conflicts).toMatchObject([
      { sceneId: SCENE_ID, opType: "doc.step" },
    ]);
    expect(db.content).toBe(applied);
    expect(getDocText(lastEditor().state.doc)).toContain("追記");
    unmount();
  });

  it.each([false, true])(
    "変換確定後に判定し直す（確定した打鍵: %s）",
    async (dirty) => {
      const { unmount } = await renderLoaded();
      const editor = lastEditor();
      const composing = vi.spyOn(editor.view, "composing", "get");
      composing.mockReturnValue(true);
      db.content = MENTION_CONTENT.replace("主人公は", "反映後は");
      db.version = 1;
      act(() => {
        handOffSceneVersion(SCENE_ID, {
          from: 0,
          to: 1,
          contentJson: db.content,
          unplacedBeatsDoc: db.unplacedBeatsDoc,
        });
      });
      expect(getDocText(editor.state.doc)).toContain("主人公は");
      act(() => {
        composing.mockReturnValue(false);
        if (dirty) editor.commands.insertContentAt(1, "確定した入力");
        editor.view.dom.dispatchEvent(new Event("compositionend"));
      });
      if (dirty) {
        await waitFor(() =>
          expect(useExternalWriteStore.getState().conflicts).toHaveLength(1),
        );
        expect(getDocText(editor.state.doc)).toContain("確定した入力");
        expect(getDocText(editor.state.doc)).not.toContain("反映後は");
      } else {
        await waitFor(() =>
          expect(getDocText(editor.state.doc)).toContain("反映後は"),
        );
        await typeBody();
        await save();
        expect(db.content).toContain("追記");
        expect(db.version).toBe(2);
      }
      composing.mockRestore();
      unmount();
    },
  );

  it("linear の AI 差分が保留中の場面は、自動反映を始めない", async () => {
    const { autoApplyProseProposal } =
      await import("@/features/agent-writes/autoApplyProse");
    const { unmount } = await renderLoaded();
    const before = { content: db.content, version: db.version };
    // linear の editor は文書の登録が無いので、差分の持ち主の key は null になる。
    act(() => {
      useInlineAiStore.setState({
        status: "diffShown",
        activeEditor: lastEditor(),
        activeDocumentKey: null,
      });
    });
    await act(async () => {
      expect(
        await autoApplyProseProposal({
          stagingId: "stage-linear-diff",
          sceneId: SCENE_ID,
          mode: "append",
          text: "反映1",
          baseVersion: before.version,
        }),
      ).toEqual({ applied: false, reason: "inline-ai-pending" });
    });
    expect(db).toMatchObject(before);
    act(() => useInlineAiStore.getState().reset());
    unmount();
  });

  it("保留中の AI 差分を差し替えず、破棄後に本文を引き継ぐ", async () => {
    const { unmount } = await renderLoaded();
    const editor = lastEditor();
    db.content = MENTION_CONTENT.replace("主人公は", "反映後は");
    db.version = 1;
    act(() => {
      useInlineAiStore.setState({ status: "diffShown", activeEditor: editor });
      handOffSceneVersion(SCENE_ID, {
        from: 0,
        to: 1,
        contentJson: db.content,
        unplacedBeatsDoc: db.unplacedBeatsDoc,
      });
    });
    expect(getDocText(editor.state.doc)).toContain("主人公は");
    act(() => useInlineAiStore.getState().reset());
    await waitFor(() =>
      expect(getDocText(editor.state.doc)).toContain("反映後は"),
    );
    unmount();
  });
});

describe("LinearSceneBlock: 帯の保持の途中に届く 2 件目", () => {
  const SCENE_ID = "scene-0001";
  const documentKey = {
    kind: "tree",
    id: SCENE_ID,
    storage: "database",
  } as const;
  const push = () =>
    useExternalWriteStore.getState().pushConflict({
      documentKey,
      sceneId: SCENE_ID,
      domain: "editor",
      opType: "doc.step",
      entityId: SCENE_ID,
    });
  afterEach(() => {
    vi.useRealTimers();
    setUnseenWriteDelivery(null);
    useExternalWriteStore.getState().clear();
  });

  it.each([
    ["先", "自動保存"],
    ["先", "保存"],
    ["後", "自動保存"],
    ["後", "保存"],
  ])(
    "版の読みの間に書かれたら取りやめ、書かない（通知が%s、後の%s）",
    async (order, trigger) => {
      const db = { version: 0, content: MENTION_CONTENT };
      mockLoadSceneFull.mockImplementation(async () => ({
        ...db,
        unplacedBeatsDoc: "[]",
        projectId: TEST_PROJECT_ID,
      }));
      mockPersist.mockReset();
      mockPersist.mockImplementation(
        async (
          id: string,
          doc: { toJSON(): unknown },
          options: { baseVersion?: number },
        ) => {
          if (options.baseVersion !== db.version)
            throw new Error(`scene content conflict: ${id}`);
          db.content = JSON.stringify(doc.toJSON());
          db.version += 1;
          return {
            contentJson: db.content,
            placedBeatPreview: null,
            unplacedBeatPreview: null,
            contentVersion: db.version,
            contentUpdatedAt: "",
            dbTransactionCount: 1,
            foreshadowRows: [],
          };
        },
      );
      useTreeStore.setState({
        projectId: TEST_PROJECT_ID,
        nodes: [{ id: SCENE_ID, nodeType: "scene", sourceUri: null } as never],
      });
      const { unmount } = renderBlock();
      await waitFor(() => {
        expect(lastEditor().isEditable).toBe(true);
        expect(getDocText(lastEditor().state.doc)).toContain("主人公は");
      });
      await act(async () => {});
      act(() => push());
      vi.useFakeTimers();
      act(() => {
        lastEditor().commands.insertContentAt(1, "追記");
      });
      let versionRead = false;
      keepBanner.version.mockImplementationOnce(async () => {
        Object.assign(db, { version: 2, content: "2 件目" });
        if (order === "先") push();
        versionRead = true;
        return db.version;
      });
      setUnseenWriteDelivery(() => async () => {
        if (order === "後" && versionRead) push();
      });
      await act(async () => {
        // 帯と同じく、成功した時だけ外す。
        await keepBanner.onKeepMine().then(
          () => useExternalWriteStore.getState().shiftConflict(documentKey),
          () => {},
        );
      });
      if (trigger === "保存") {
        await act(async () => {
          await saveScene(SCENE_ID).catch(() => {});
        });
      } else {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(600_000 + 5_000);
        });
      }
      expect(db.content).toBe("2 件目");
      if (trigger === "自動保存") expect(mockPersist).not.toHaveBeenCalled();
      expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
      unmount();
    },
  );
});

describe("LinearSceneBlock: 保持の確認を待つ間に画面を外す", () => {
  const SCENE_ID = "scene-0001";
  const documentKey = {
    kind: "tree",
    id: SCENE_ID,
    storage: "database",
  } as const;
  const push = () =>
    useExternalWriteStore.getState().pushConflict({
      documentKey,
      sceneId: SCENE_ID,
      domain: "editor",
      opType: "doc.step",
      entityId: SCENE_ID,
    });
  afterEach(() => {
    vi.useRealTimers();
    setUnseenWriteDelivery(null);
    useExternalWriteStore.getState().clear();
  });

  it.each([
    [
      "版の読みの間に画面を外したら、保持を取りやめて帯を残し、書かない",
      "版の読みの間",
      true,
    ],
    [
      "照合の間に画面を外したら、保持を取りやめて帯を残し、書かない",
      "照合の間",
      true,
    ],
    ["画面を外さなければ、版を読み直して書き、帯を外す", "版の読みの間", false],
  ])("%s", async (_title, cut, leave) => {
    const db = { version: 0, content: MENTION_CONTENT };
    mockLoadSceneFull.mockImplementation(async () => ({
      ...db,
      unplacedBeatsDoc: "[]",
      projectId: TEST_PROJECT_ID,
    }));
    mockPersist.mockReset();
    mockPersist.mockImplementation(
      async (
        id: string,
        doc: { toJSON(): unknown },
        options: { baseVersion?: number },
      ) => {
        if (options.baseVersion !== db.version)
          throw new Error(`scene content conflict: ${id}`);
        db.content = JSON.stringify(doc.toJSON());
        db.version += 1;
        return {
          contentJson: db.content,
          placedBeatPreview: null,
          unplacedBeatPreview: null,
          contentVersion: db.version,
          contentUpdatedAt: "",
          dbTransactionCount: 1,
          foreshadowRows: [],
        };
      },
    );
    useTreeStore.setState({
      projectId: TEST_PROJECT_ID,
      nodes: [{ id: SCENE_ID, nodeType: "scene", sourceUri: null } as never],
    });
    const view = renderBlock();
    await waitFor(() => {
      expect(lastEditor().isEditable).toBe(true);
      expect(getDocText(lastEditor().state.doc)).toContain("主人公は");
    });
    await act(async () => {});
    // 帯の原因になる外の書込み（版と本文を進める）。
    Object.assign(db, { version: 2, content: "2 件目" });
    act(() => push());
    vi.useFakeTimers();
    act(() => {
      lastEditor().commands.insertContentAt(1, "追記");
    });
    let settleVersion: (() => void) | undefined;
    let settleDelivery: (() => void) | undefined;
    if (cut === "版の読みの間") {
      keepBanner.version.mockImplementationOnce(
        () =>
          new Promise<number>((resolve) => {
            settleVersion = () => resolve(db.version);
          }),
      );
      setUnseenWriteDelivery(() => async () => {});
    } else {
      keepBanner.version.mockImplementationOnce(async () => db.version);
      setUnseenWriteDelivery(
        () => () =>
          new Promise<void>((resolve) => {
            settleDelivery = resolve;
          }),
      );
    }
    // 帯（ExternalEditConflictBanner）と同じ順で、押した時に保持を開き、成功した時だけ外す。
    const held = holdConflict(documentKey);
    const kept = keepBanner.onKeepMine().then(
      () => held.release(),
      (error: unknown) => error,
    );
    await act(async () => {});
    // 待つ間に再描画を挟んでも、保持は取りやめない。
    view.rerender(
      <LinearSceneBlock
        sceneId={SCENE_ID}
        isMounted={true}
        isActive={false}
        placeholderHeight={300}
        onHeightChange={() => {}}
        onFocus={() => {}}
      />,
    );
    if (leave) view.unmount();
    await act(async () => {
      settleVersion?.();
      settleDelivery?.();
    });
    const outcome = await kept;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600_000 + 5_000);
    });
    if (leave) {
      expect(outcome).toBeInstanceOf(AlreadyNotifiedSaveError);
      expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
      expect(mockPersist).not.toHaveBeenCalled();
    } else {
      expect(outcome).toBe(true);
      expect(useExternalWriteStore.getState().conflicts).toHaveLength(0);
      expect(mockPersist).toHaveBeenCalledTimes(1);
      expect(mockPersist.mock.calls[0]?.[2]).toMatchObject({ baseVersion: 2 });
    }
  });
});
