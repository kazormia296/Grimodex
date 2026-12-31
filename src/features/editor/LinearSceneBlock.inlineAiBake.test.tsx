// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, waitFor, act } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { getDocText } from "@/features/editor/RubyNode";

// 本文消失/帰属破壊の回帰ガード (Critical)。
// リニアで `/continue` 等の生成が diffShown のまま (ユーザーが Accept/Reject せず)
// owner ブロックがスクロールアウトで unmount されると、挿入済みの**未 accept**
// 生成テキストが editor doc に残る。直後の autosave flush (useAutoSave の unmount
// cleanup) がそれを persistSceneBody で焼き込むと、AI 生成文が**未帰属の人間文**
// として保存され帰属台帳が壊れる。
// useLinearInlineAi の unmount cleanup は bare reset() ではなく reject() を呼び、
// flush より先に (React の逆順 cleanup) 生成テキストを削除する。この統合テストは
// **実** useInlineAiDiff + 実 useAutoSave + 実エディタで no-bake を保証する
// (LinearSceneBlock.test.tsx 側は useInlineAiDiff を mock するため挿入が起きず
// この経路を検証できない)。

const { mockLoadSceneFull, mockPersist, createdEditors } = vi.hoisted(() => ({
  mockLoadSceneFull: vi.fn(),
  mockPersist: vi.fn().mockResolvedValue({ foreshadowRows: [] }),
  createdEditors: [] as unknown[],
}));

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

vi.mock("@/features/tree/api", () => ({
  loadSceneFull: mockLoadSceneFull,
  savePlacedBeatPreviewOnly: vi.fn(),
}));
vi.mock("@/features/editor/persistSceneBody", () => ({
  persistSceneBody: mockPersist,
}));
vi.mock("@/features/attribution/api", () => ({
  loadAuthorshipSpans: vi.fn().mockResolvedValue([]),
  spansToMarkData: vi.fn().mockReturnValue([]),
}));
vi.mock("@/features/editor/useCodexHighlight", () => ({
  useCodexHighlight: vi.fn(),
}));
vi.mock("@/features/attribution/useAttribution", () => ({
  useAttribution: vi.fn(),
}));
vi.mock("@/features/editor/useCharacterFade", () => ({
  useCharacterFade: vi.fn(),
}));
vi.mock("@/features/license/useLicenseEditableSync", () => ({
  useLicenseEditableSync: vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), info: vi.fn() },
}));
// 実ストリーミング API は import 時に Tauri を引くため遮断 (本テストでは未使用)。
vi.mock("@/features/editor/inlineAi/inlineAiApi", () => ({
  generateInlineAi: vi.fn(),
}));
// fixed overlay の描画は本テストの関心外なので落とす。
vi.mock("@/features/editor/inlineAi/InlineAIToolbar", () => ({
  InlineAIToolbar: ({ onAccept }: { onAccept: () => void }) => (
    <button data-testid="ai-accept" onClick={onAccept} />
  ),
}));
vi.mock("@/features/editor/inlineAi/InlineAIPalette", () => ({
  InlineAIPalette: () => null,
}));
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
vi.mock("@/features/external-mount/externalRootStore", () => ({
  isFileBackedNode: vi.fn().mockReturnValue(false),
}));
vi.mock("@/features/editor/tabStore", () => ({
  useTabStore: { getState: () => ({ setTabDirty: vi.fn() }) },
}));
vi.mock("@/features/editor/ExternalEditConflictBanner", () => ({
  ExternalEditConflictBanner: () => null,
}));

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", StubResizeObserver);

import { flushAllAutoSaves } from "@/hooks/useAutoSave";
import { LinearSceneBlock } from "./LinearSceneBlock";
import { rollbackInlineAiSession } from "./inlineAi/useInlineAiDiff";
import { useLinearEditorStore } from "./linearEditorStore";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { encodeDocumentKey } from "@/features/editor/document/documentKey";
import { createEditorInputScopeKey } from "@/features/editor/editorInputReady";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { useWorkspaceStore } from "@/features/workspace/store";

const CONTENT = JSON.stringify({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text: "本文。" }] }],
});

const AI_TEXT = "AI生成テキスト";

function lastEditor(): Editor {
  return createdEditors[createdEditors.length - 1] as Editor;
}

beforeEach(() => {
  mockLoadSceneFull.mockReset();
  mockPersist.mockClear();
  createdEditors.length = 0;
  useInlineAiStore.getState().reset();
  useLinearEditorStore.getState().setInlineAiOwner(null);
});

describe("LinearSceneBlock: 未 accept 生成テキストの unmount 焼き込みガード", () => {
  async function renderLoaded() {
    mockLoadSceneFull.mockResolvedValue({
      content: CONTENT,
      unplacedBeatsDoc: "[]",
    });
    const utils = render(
      <LinearSceneBlock
        sceneId="scene-0001"
        isMounted={true}
        isActive={true}
        placeholderHeight={300}
        onHeightChange={() => {}}
        onFocus={() => {}}
      />,
    );
    await waitFor(() => {
      expect(getDocText(lastEditor().state.doc)).toContain("本文。");
      // 本文が入った直後は書き込み権限がまだ無く、打鍵は守りの plugin に拒まれる。
      const { state } = lastEditor();
      const probe = state.tr.insertText("x", 1);
      expect(
        state.plugins.every(
          (plugin) =>
            plugin.spec.filterTransaction?.call(plugin, probe, state) ?? true,
        ),
      ).toBe(true);
    });
    return utils;
  }

  function persistedAnyDocContaining(text: string): boolean {
    return mockPersist.mock.calls.some((c) => getDocText(c[1]).includes(text));
  }

  it.each(["中止", "chunk", "範囲のみ", "生成文のみ"])(
    "投影が違うセッションの巻き戻し後の自動保存: %s",
    async (mode) => {
      const { unmount } = await renderLoaded();
      const ed = lastEditor();
      vi.useFakeTimers();
      try {
        act(() => {
          ed.commands.insertContentAt(1, "打鍵");
        });
        if (mode !== "中止") await act(flushAllAutoSaves);
        act(() => {
          useInlineAiStore.getState().startGeneration({
            commandId: "continue",
            mode: "insert",
            originalRange: null,
            originalText: "",
            insertPos: 1,
            abortController: new AbortController(),
            activeEditor: ed,
            projectionKey: "previous",
          });
        });
        expect(ed.getText()).toContain("打鍵");
        act(() => {
          const ai = useInlineAiStore.getState();
          if (mode === "中止") ai.abortGeneration("test");
          else {
            if (mode !== "範囲のみ") ai.appendChunk(AI_TEXT);
            ed.view.dispatch(
              ed.state.tr
                .insertText(AI_TEXT, 1)
                .setMeta("inlineAiInsert", true)
                .setMeta("addToHistory", false),
            );
            if (mode !== "生成文のみ")
              ai.setGeneratedRange({ from: 1, to: 1 + AI_TEXT.length });
            ai.finishGeneration("test");
          }
          rollbackInlineAiSession(ed, {
            keyRef: { current: "current" },
            readyRef: { current: true },
          });
        });
        expect(useInlineAiStore.getState().status).toBe("idle");
        if (mode !== "中止") expect(ed.getText()).toContain(AI_TEXT);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
        });
        await act(flushAllAutoSaves);
        expect(persistedAnyDocContaining(AI_TEXT)).toBe(false);
        if (mode === "中止")
          expect(persistedAnyDocContaining("打鍵")).toBe(true);
      } finally {
        vi.useRealTimers();
        unmount();
      }
    },
  );

  it("生成中に挿入した未 accept テキストは autosave を arm せず unmount でも焼き込まれない", async () => {
    const { unmount } = await renderLoaded();
    const ed = lastEditor();

    act(() => {
      // 実フロー: 生成中 (status generating) に inlineAiInsert chunk を挿入する。
      // diff プラグインの filterTransaction を通り、onUpdate の autosave ゲート
      // (生成中の owner エディタの編集は schedule しない) に当たる。
      useInlineAiStore.getState().startGeneration({
        commandId: "continue",
        mode: "insert",
        originalRange: null,
        originalText: "",
        insertPos: 1,
        abortController: new AbortController(),
        activeEditor: ed,
      });
      const tr = ed.state.tr
        .insertText(AI_TEXT, 1)
        .setMeta("inlineAiInsert", true)
        .setMeta("addToHistory", false);
      ed.view.dispatch(tr);
      useInlineAiStore
        .getState()
        .setGeneratedRange({ from: 1, to: 1 + AI_TEXT.length });
      useInlineAiStore.getState().finishGeneration("claude-sonnet-4-6");
      useLinearEditorStore.getState().setInlineAiOwner("scene-0001");
    });

    expect(useInlineAiStore.getState().status).toBe("diffShown");
    expect(getDocText(ed.state.doc)).toContain(AI_TEXT);

    unmount();

    // chunk は autosave を arm しなかった → flush は未 accept テキストを
    // persistSceneBody へ焼き込まない (帰属破壊・本文消失の回帰ガード)。
    expect(persistedAnyDocContaining(AI_TEXT)).toBe(false);
  });

  it("反映は取り消し 1 回で戻り、差分の間は打てず、途中の本文を保存しない", async () => {
    const { getByTestId, unmount } = await renderLoaded();
    const ed = lastEditor();
    act(() => {
      ed.commands.insertContentAt(ed.state.doc.content.size - 1, "人の打鍵");
    });
    await act(flushAllAutoSaves);
    const before = ed.getJSON();
    act(() => {
      // 書き換え：元の「本文」の後ろに、差分と同じ形で生成した文を入れる。
      const workspace = useWorkspaceStore.getState();
      useInlineAiStore.getState().startGeneration({
        // 受け入れは、この画面の識別子を持つセッションだけを扱う。
        projectionKey: JSON.stringify([
          createEditorInputScopeKey({
            projectId: getCurrentProjectId(),
            workspacePath: workspace.activeWorkspacePath,
            workspaceOpenRevision: workspace.workspaceOpenRevision,
          }),
          encodeDocumentKey({
            kind: "tree",
            id: "scene-0001",
            storage: "database",
          }),
          0,
        ]),
        commandId: "rewrite",
        mode: "replace",
        originalRange: { from: 1, to: 3 },
        originalText: "本文",
        insertPos: null,
        abortController: new AbortController(),
        activeEditor: ed,
      });
      ed.view.dispatch(
        ed.state.tr
          .insertText(AI_TEXT, 3)
          .setMeta("inlineAiInsert", true)
          .setMeta("addToHistory", false),
      );
      useInlineAiStore.getState().appendChunk(AI_TEXT);
      useInlineAiStore
        .getState()
        .setGeneratedRange({ from: 3, to: 3 + AI_TEXT.length });
      useInlineAiStore.getState().finishGeneration("test-model");
      useLinearEditorStore.getState().setInlineAiOwner("scene-0001");
    });
    const shown = ed.state.doc;
    act(() => {
      ed.commands.insertContent("打てない");
    });
    expect(ed.state.doc.eq(shown)).toBe(true);
    mockPersist.mockClear();
    const updates: unknown[] = [];
    ed.on("update", () => updates.push(ed.getJSON()));

    await act(async () => {
      getByTestId("ai-accept").click();
    });
    const after = ed.getJSON();
    expect(getDocText(ed.state.doc)).toBe(AI_TEXT + "。人の打鍵");
    expect(updates).toEqual([after]);
    expect(mockPersist).not.toHaveBeenCalled();
    const persisted = async () => {
      await act(flushAllAutoSaves);
      return mockPersist.mock.lastCall?.[1].toJSON();
    };
    expect(await persisted()).toEqual(after);

    act(() => {
      ed.commands.undo();
    });
    expect(ed.getJSON()).toEqual(before);
    expect(await persisted()).toEqual(before);
    act(() => {
      ed.commands.redo();
    });
    expect(ed.getJSON()).toEqual(after);
    expect(await persisted()).toEqual(after);
    unmount();
  });

  it("別エディタが AI セッション中でも、当シーンの通常編集は autosave される (owner-aware ゲート)", async () => {
    const { unmount } = await renderLoaded();
    const ed = lastEditor();

    act(() => {
      // 別エディタ (sentinel) が所有するセッションを進行中にする。
      const foreignEditor = { __id: "foreign" } as unknown as Editor;
      useInlineAiStore.getState().startGeneration({
        commandId: "continue",
        mode: "insert",
        originalRange: null,
        originalText: "",
        insertPos: 1,
        abortController: new AbortController(),
        activeEditor: foreignEditor,
      });
      // 当シーンの通常ユーザー編集 (このエディタは owner ではない)。
      ed.commands.insertContentAt(1, "人間の追記");
    });

    unmount();

    // activeEditor !== このエディタなのでゲートされず、通常どおり保存される。
    await waitFor(() =>
      expect(persistedAnyDocContaining("人間の追記")).toBe(true),
    );
  });
});
