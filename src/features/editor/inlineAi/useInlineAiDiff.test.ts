// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { Editor } from "@tiptap/core";
import { undoDepth } from "@tiptap/pm/history";
import type { Transaction } from "@tiptap/pm/state";
import { AddMarkStep } from "@tiptap/pm/transform";
import { collectQuiescenceParticipantRecovery } from "@/application/lifecycle/quiescenceParticipants";
import { useTrashBinStore } from "@/features/trash-bin/trashBinStore";
import { deriveSceneBodySnapshot } from "../sceneBodySnapshot";
import {
  createTrashBinCapturePlugin,
  META_ORIGIN,
} from "../TrashBinCapturePlugin";
import { getInlineAiCommands } from "./inlineAiCommands";
import StarterKit from "@tiptap/starter-kit";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { createAttributionPlugin } from "@/features/attribution/AttributionPlugin";
import { createAiEditedPlugin } from "@/features/attribution/AiEditedPlugin";
import { SceneBeatNode } from "../SceneBeatNode";
import { GeneratedProseBlockNode } from "../GeneratedProseBlockNode";
import { getStagedProsePreview } from "./stagedProsePreview";

// generateInlineAi をスタブ化して「挿入は手動で模擬する」テスト構造にする。
// useInlineAiDiff は chunk を受けたら editor に挿入するが、テスト側では
// accept()/reject() の純粋な doc 変形だけを検証したいため、
// 挿入はストアの startGeneration → setGeneratedRange を直接叩く。
const getNode = vi.hoisted(() => vi.fn());
vi.mock("@/features/tree/api", () => ({ getNode }));
vi.mock("./inlineAiApi", () => ({
  generateInlineAi: vi.fn(),
}));

const insertGenerationLogMock = vi.fn();
vi.mock("@/features/attribution/generationLogApi", () => ({
  insertGenerationLog: (...args: unknown[]) => insertGenerationLogMock(...args),
}));

vi.mock("@/features/project/api", () => ({
  getProject: vi.fn(() => Promise.resolve({ language: "ja" })),
}));

import { useCodexStore } from "@/features/codex/codexStore";
import { usePhaseStore } from "@/features/codex/phaseStore";
import type { CodexEntryPhase } from "@/features/codex/phaseApi";
import type { DocumentKey } from "../document/documentKey";
import { generateInlineAi } from "./inlineAiApi";
import {
  addInlineAiBodySources,
  readInlineAiBodySources,
} from "./inlineAiBodySources";
import { useInlineAiDiff } from "./useInlineAiDiff";
import { RubyNode, getDocText } from "@/features/editor/RubyNode";
import { useInlineAiStore } from "./inlineAiStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useProjectStore } from "@/features/project/projectStore";
import { seedWritableProject } from "@/test-utils/writableProject";

const createdEditors: Editor[] = [];
const hookUnmounts: Array<() => void> = [];

function makeEditor(content: string): Editor {
  const editor = new Editor({
    extensions: [StarterKit, AuthorshipMark],
    content,
  });
  createdEditors.push(editor);
  return editor;
}

function makeRubyEditor(content: string): Editor {
  const editor = new Editor({
    extensions: [StarterKit, AuthorshipMark, RubyNode],
    content,
  });
  createdEditors.push(editor);
  return editor;
}

function renderInlineAiDiffHook(editor: Editor) {
  const rendered = renderHook(() => useInlineAiDiff(editor));
  hookUnmounts.push(rendered.unmount);
  return rendered;
}

function getText(editor: Editor): string {
  return editor.state.doc.textBetween(0, editor.state.doc.content.size, "\n");
}

function findAuthorshipAt(
  editor: Editor,
  pos: number,
): { source: string; model?: string; traceId?: string | null } | null {
  const $pos = editor.state.doc.resolve(pos);
  const marks = $pos.marks();
  const mark = marks.find((m) => m.type.name === "authorship");
  if (!mark) return null;
  return {
    source: mark.attrs.source as string,
    model: mark.attrs.model as string | undefined,
    traceId: mark.attrs.traceId as string | null | undefined,
  };
}

describe("useInlineAiDiff", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useInlineAiStore.getState().reset();
    useTreeStore.setState({ activeSceneId: "scene-1", projectId: "project-1" });
    // 作品はいったん空にし、末尾で全部許可の作品を置き直す。
    useProjectStore.setState({ currentProjectId: null, projects: [] });
    seedWritableProject();
  });

  afterEach(() => {
    useCodexStore.setState({ completionTargets: [] });
    usePhaseStore.setState({ phasesByEntry: {} });
    hookUnmounts.splice(0).forEach((unmount) => unmount());
    createdEditors.splice(0).forEach((editor) => {
      if (!editor.isDestroyed) editor.destroy();
    });
  });

  it("accept(replace): ルビを含む範囲を置き換えると、元の語は 1 回だけ残る", () => {
    // 範囲は「岬で」＋ルビ「霧（きり）」＋「が出た。」。生成文は元の語「霧」を含み、読みは含まない。
    const editor = makeRubyEditor(
      '<p>岬で<ruby data-base="霧" data-annotation="きり">霧</ruby>が出た。</p>',
    );
    const to = editor.state.doc.content.size - 1;
    const originalText = editor.state.doc.textBetween(1, to);
    const generated = "岬で霧が出た。";
    editor
      .chain()
      .focus()
      .command(({ tr }) => {
        tr.insertText(generated, to);
        return true;
      })
      .run();

    const { result } = renderInlineAiDiffHook(editor);
    useInlineAiStore.getState().startGeneration({
      commandId: "rewrite",
      mode: "replace",
      originalRange: { from: 1, to },
      originalText,
      insertPos: null,
      abortController: new AbortController(),
    });
    useInlineAiStore
      .getState()
      .setGeneratedRange({ from: to, to: to + generated.length });
    useInlineAiStore.getState().finishGeneration("claude-sonnet-4-6");

    act(() => result.current.accept());

    expect(getDocText(editor.state.doc)).toBe("岬で霧が出た。");
  });

  it("accept(replace): 範囲の外にあるルビは、採用の後も残る", () => {
    const editor = makeRubyEditor(
      '<p>岬で<ruby data-base="霧" data-annotation="きり">霧</ruby>が出た。</p>',
    );
    // 範囲は「岬で」だけ。ルビは範囲の外なので、採用の後も残る。
    const from = 1;
    const to = 3;
    const originalText = editor.state.doc.textBetween(from, to);
    const generated = "海で";
    editor
      .chain()
      .focus()
      .command(({ tr }) => {
        tr.insertText(generated, to);
        return true;
      })
      .run();

    const { result } = renderInlineAiDiffHook(editor);
    useInlineAiStore.getState().startGeneration({
      commandId: "rewrite",
      mode: "replace",
      originalRange: { from, to },
      originalText,
      insertPos: null,
      abortController: new AbortController(),
    });
    useInlineAiStore
      .getState()
      .setGeneratedRange({ from: to, to: to + generated.length });
    useInlineAiStore.getState().finishGeneration("claude-sonnet-4-6");

    act(() => result.current.accept());

    expect(getDocText(editor.state.doc)).toBe("海で霧が出た。");
    let rubyCount = 0;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "ruby") rubyCount += 1;
    });
    expect(rubyCount).toBe(1);
  });

  it("accept(insert): leaves generated text intact and adds authorship mark", () => {
    const editor = makeEditor("<p>hello world</p>");
    const { result } = renderInlineAiDiffHook(editor);

    // 模擬: 挿入モードの chunk が届いた直後の状態を再現する。
    // "hello world" → PM [1,12). insertPos=6 の直後に "BRAVE" を挿入し、
    // 結果は "hello BRAVEworld"（6文字目の前に空白があるのでPM pos 7 の後に挿入）
    // ここでは PM pos 7 に "BRAVE" を直挿入して再現する。
    editor
      .chain()
      .focus()
      .command(({ tr }) => {
        tr.insertText("BRAVE", 7);
        return true;
      })
      .run();

    const ac = new AbortController();
    useInlineAiStore.getState().startGeneration({
      commandId: "continue",
      mode: "insert",
      originalRange: null,
      originalText: "",
      insertPos: 7,
      abortController: ac,
    });
    useInlineAiStore.getState().setGeneratedRange({ from: 7, to: 12 });
    useInlineAiStore.getState().finishGeneration("claude-sonnet-4-6");

    act(() => result.current.accept());

    expect(getText(editor)).toBe("hello BRAVEworld");
    // 挿入範囲 "BRAVE" に authorship が付いている
    const mark = findAuthorshipAt(editor, 8);
    expect(mark?.source).toBe("ai");
    expect(mark?.model).toBe("claude-sonnet-4-6");
    // 範囲外（"hello "）には authorship が付いていない
    expect(findAuthorshipAt(editor, 2)).toBeNull();
    // ストアは idle に戻る
    expect(useInlineAiStore.getState().status).toBe("idle");
  });

  it("accept(replace): deletes original and marks only the new text", () => {
    // doc: "<p>hello world</p>" → PM [1,12), "hello"=[1,6), " world"=[6,12)
    // 模擬: "hello" が選択された状態で末尾（pos 6）に "BRAVE" が append 済み
    const editor = makeEditor("<p>hello world</p>");
    editor
      .chain()
      .focus()
      .command(({ tr }) => {
        tr.insertText("BRAVE", 6);
        return true;
      })
      .run();
    // doc は "helloBRAVE world"

    const { result } = renderInlineAiDiffHook(editor);
    const ac = new AbortController();
    useInlineAiStore.getState().startGeneration({
      commandId: "rewrite",
      mode: "replace",
      originalRange: { from: 1, to: 6 },
      originalText: "hello",
      insertPos: null,
      abortController: ac,
    });
    useInlineAiStore.getState().setGeneratedRange({ from: 6, to: 11 });
    useInlineAiStore.getState().finishGeneration("claude-sonnet-4-6");

    act(() => result.current.accept());

    // "hello" が削除され、"BRAVE" だけが残る
    expect(getText(editor)).toBe("BRAVE world");
    // 残った "BRAVE"（PM [1,6)）に authorship が付与されている
    const mark = findAuthorshipAt(editor, 2);
    expect(mark?.source).toBe("ai");
    expect(mark?.model).toBe("claude-sonnet-4-6");
    // 後続テキスト " world" には authorship が付いていない
    expect(findAuthorshipAt(editor, 7)).toBeNull();
    expect(useInlineAiStore.getState().status).toBe("idle");
  });

  it("reject(replace): removes generated text and keeps original intact", () => {
    const editor = makeEditor("<p>hello world</p>");
    editor
      .chain()
      .focus()
      .command(({ tr }) => {
        tr.insertText("BRAVE", 6);
        return true;
      })
      .run();

    const { result } = renderInlineAiDiffHook(editor);
    const ac = new AbortController();
    useInlineAiStore.getState().startGeneration({
      commandId: "rewrite",
      mode: "replace",
      originalRange: { from: 1, to: 6 },
      originalText: "hello",
      insertPos: null,
      abortController: ac,
    });
    useInlineAiStore.getState().setGeneratedRange({ from: 6, to: 11 });
    useInlineAiStore.getState().finishGeneration("claude-sonnet-4-6");

    act(() => result.current.reject());

    expect(getText(editor)).toBe("hello world");
    expect(findAuthorshipAt(editor, 2)).toBeNull();
    expect(useInlineAiStore.getState().status).toBe("idle");
  });

  it("accept: stamps traceId and writes a generation log", async () => {
    vi.mocked(generateInlineAi).mockImplementation(
      async (_command, _context, onChunk) => {
        onChunk("BRAVE");
        return {
          text: "BRAVE",
          model: "claude-sonnet-4-6",
          stopReason: "end_turn",
          promptText: "[system]\nSYS\n\n[user]\nUSR",
        };
      },
    );

    const editor = makeEditor("<p>hello </p>");
    editor.commands.setTextSelection(7);
    const { result } = renderInlineAiDiffHook(editor);

    await act(async () => {
      await result.current.generate(
        {
          id: "continue",
          label: "Continue",
          description: "",
          mode: "insert",
          needsSelection: false,
        },
        {
          projectTitle: "Project",
          sceneTitle: "Scene",
          sceneText: "hello ",
          codexSummaries: "",
          arg: "続きを書く",
        },
      );
    });

    act(() => result.current.accept());

    const mark = findAuthorshipAt(editor, 8);
    expect(mark?.source).toBe("ai");
    expect(mark?.traceId).toEqual(expect.any(String));
    expect(insertGenerationLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "inline-ai",
        commandId: "continue",
        instruction: "続きを書く",
        sceneNodeId: "scene-1",
        model: "claude-sonnet-4-6",
        traceId: mark?.traceId,
        promptFull: "[system]\nSYS\n\n[user]\nUSR",
      }),
    );
  });

  it.each(["Esc", "書込不可", "文書変更"])(
    "送信準備中の%sでは送らない",
    async (action) => {
      const editor = makeEditor("<p>本文</p>");
      const projection = {
        keyRef: { current: "n" },
        readyRef: { current: true },
        writableRef: { current: true },
        documentKeyRef: {
          current: {
            kind: "tree",
            storage: "database",
            id: "n",
          } as DocumentKey,
        },
      };
      const { result, unmount } = renderHook(() =>
        useInlineAiDiff(editor, null, projection),
      );
      hookUnmounts.push(unmount);
      getNode.mockImplementationOnce(async () => {
        if (action === "Esc") result.current.rejectOrAbort();
        else if (action === "書込不可") projection.writableRef.current = false;
        else projection.keyRef.current = "next";
      });
      await act(() =>
        result.current.generate(
          {
            id: "continue",
            label: "Continue",
            description: "",
            mode: "insert",
            needsSelection: false,
          },
          {
            projectTitle: "",
            sceneTitle: "",
            sceneText: "本文",
            codexSummaries: "",
          },
        ),
      );
      expect(generateInlineAi).not.toHaveBeenCalled();
      expect(useInlineAiStore.getState().status).toBe(
        action === "Esc" ? "diffShown" : "idle",
      );
      expect(insertGenerationLogMock).not.toHaveBeenCalled();
    },
  );

  it.each(["hidden", "error", "retry", "mentioned", "always", "suppress"])(
    "ノートのインライン生成は保存された設定に従う: %s",
    async (mode) => {
      const { toast } = await import("sonner");
      const { useTreeStore } = await import("@/features/tree/treeStore");
      const { makeNodeData } = await import("@/test-utils/nodeFixture");
      const node = makeNodeData({
        id: "n",
        nodeType: "note",
        contextMode: "always",
      });
      useTreeStore.setState({ nodes: [node] });
      const info = vi.spyOn(toast, "info");
      const editor = makeEditor("<p>本文</p>");
      const projection = {
        keyRef: { current: "tree:database:n" },
        readyRef: { current: true },
        documentKeyRef: {
          current: {
            kind: "tree",
            storage: "database",
            id: "n",
          } as DocumentKey,
        },
      };
      const { result, unmount } = renderHook(() =>
        useInlineAiDiff(editor, null, projection),
      );
      hookUnmounts.push(unmount);
      if (mode === "error") getNode.mockRejectedValueOnce(new Error());
      else
        getNode.mockResolvedValue({
          ...node,
          contextMode: mode === "retry" ? "always" : mode,
        });
      vi.mocked(generateInlineAi).mockResolvedValue({
        text: "",
        model: "test",
        stopReason: "end_turn",
        promptText: "本文",
      });
      try {
        await act(() =>
          result.current.generate(
            {
              id: "continue",
              label: "Continue",
              description: "",
              mode: "insert",
              needsSelection: false,
            },
            {
              projectTitle: "",
              sceneTitle: "",
              sceneText: "本文",
              codexSummaries: "",
            },
          ),
        );
        const blocked = mode === "error" || mode === "hidden";
        expect(generateInlineAi).toHaveBeenCalledTimes(blocked ? 0 : 1);
        if (mode === "retry") {
          getNode.mockResolvedValue({ ...node, contextMode: "hidden" });
          vi.useFakeTimers();
          await act(async () => {
            await result.current.retry();
            await vi.runAllTimersAsync();
          });
          expect(generateInlineAi).toHaveBeenCalledTimes(1);
        }
        if (blocked || mode === "retry") {
          expect(info).toHaveBeenCalledWith(expect.any(String), {
            id: "inlineAi.noteHidden",
          });
          expect(useInlineAiStore.getState().status).toBe("idle");
          expect(editor.getText()).toBe("本文");
        }
      } finally {
        vi.useRealTimers();
        info.mockRestore();
        getNode.mockReset();
      }
    },
  );

  describe("生成ブロック", () => {
    function setup(modified = false) {
      const editor = new Editor({
        extensions: [
          StarterKit,
          SceneBeatNode,
          GeneratedProseBlockNode,
          AuthorshipMark,
        ],
        content:
          '<div data-type="scene-beat" data-beat-id="b1">場面</div>' +
          `<div data-type="generated-prose-block" data-beat-id="b1" data-modified="${modified}"><p>本文</p></div><p>次</p>`,
      });
      createdEditors.push(editor);
      const { result } = renderInlineAiDiffHook(editor);
      const block = () => editor.state.doc.child(1);
      const from = editor.state.doc.child(0).nodeSize + 2;
      editor.commands.setTextSelection(from);
      expect(block().attrs.modified).toBe(modified);
      return { editor, block, from, ...result.current };
    }

    async function generateBlock(kind = "挿入") {
      const hook = setup(kind === "編集済み");
      const { editor, from, block } = hook;
      if (kind === "帰属の処理あり") {
        editor.registerPlugin(createAttributionPlugin());
        editor.registerPlugin(createAiEditedPlugin());
      }
      const replace = kind === "置換";
      if (replace) editor.commands.setTextSelection({ from, to: from + 1 });
      vi.mocked(generateInlineAi).mockImplementationOnce(
        async (_, __, onChunk) => {
          onChunk("生成文");
          if (kind === "途中停止") hook.rejectOrAbort();
          return {
            text: "生成文",
            model: "test",
            stopReason: "end_turn",
            promptText: "",
          };
        },
      );
      await hook.generate(
        getInlineAiCommands().find(
          (cmd) => cmd.id === (replace ? "tone" : "continue"),
        )!,
        {
          projectTitle: "",
          sceneTitle: "",
          sceneText: "本文",
          selectedText: replace ? "本" : undefined,
          codexSummaries: "",
        },
      );
      expect(useInlineAiStore.getState().status).toBe("diffShown");
      expect(block().textContent).toBe(replace ? "本生成文文" : "生成文本文");
      expect(block().attrs.modified).toBe(kind === "編集済み");
      return hook;
    }

    describe.each(["挿入", "置換", "帰属の処理あり"])("%s", (kind) => {
      it("却下の後、生成ブロックの印は変わらない", async () => {
        const { reject, block } = await generateBlock(kind);
        reject();
        expect(block().textContent).toBe("本文");
        expect(block().attrs.modified).toBe(false);
      });
    });

    it("差分の取り下げの後、生成ブロックの印は変わらない", async () => {
      const { rollback, block } = await generateBlock();
      rollback();
      expect(block().textContent).toBe("本文");
      expect(block().attrs.modified).toBe(false);
    });

    it.each([
      ["提供文の下書きの取り下げの後、生成ブロックの印は変わらない", false],
      ["下書きの表示中に本文が替わった取り下げでも、印は変わらない", true],
    ] as const)("%s", (_, changed) => {
      const { editor, block, showProvidedText, rollback } = setup();
      expect(
        showProvidedText("候補", {
          mode: "insert",
          captureStagedBase: () => true,
        }),
      ).toBe(true);
      const staged = getStagedProsePreview(
        editor,
        useInlineAiStore.getState().sessionId,
      )!;
      expect(staged.inverse.length).toBeGreaterThan(0);
      if (changed) {
        const to = editor.state.doc.content.size - 1;
        editor.view.dispatch(
          editor.state.tr
            .insertText("後", to - 1, to)
            .setMeta("foreshadowVersionRefresh", true),
        );
      }
      expect(editor.state.doc.eq(staged.doc)).toBe(!changed);
      expect(block().textContent).toBe("候補本文");
      expect(block().attrs.modified).toBe(false);
      rollback();
      expect(editor.state.doc.lastChild?.textContent).toBe(
        changed ? "後" : "次",
      );
      expect(block().textContent).toBe("本文");
      expect(block().attrs.modified).toBe(false);
    });

    it.each([
      ["採用すると印が付く", "挿入"],
      ["途中で止めて採用すると印が付く", "途中停止"],
    ])("%s", async (_, kind) => {
      const { accept, block } = await generateBlock(kind);
      accept();
      expect(block().textContent).toBe("生成文本文");
      expect(block().attrs.modified).toBe(true);
    });

    it("履歴の操作で生成文が入ると印が付く", async () => {
      const { editor, reject, block } = await generateBlock();
      reject();
      expect(editor.commands.undo()).toBe(true);
      expect(block().textContent).toBe("生成文本文");
      expect(block().attrs.modified).toBe(true);
    });

    it("付いていた印は却下の後も付いている", async () => {
      const { reject, block } = await generateBlock("編集済み");
      reject();
      expect(block().textContent).toBe("本文");
      expect(block().attrs.modified).toBe(true);
    });
  });

  describe("再試行", () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.mocked(generateInlineAi).mockReset();
      vi.restoreAllMocks();
    });

    async function start(
      outcome: "照合" | "提供元" | "成功" = "照合",
      caret = false,
      stop = false,
      selectedText = caret ? undefined : "本",
    ) {
      const editor = makeEditor("<p>本文</p>");
      editor.commands.setTextSelection(caret ? 1 : { from: 1, to: 2 });
      const projection = {
        keyRef: { current: "scene-1" },
        readyRef: { current: true },
      };
      const { result, unmount } = renderHook(() =>
        useInlineAiDiff(editor, null, projection),
      );
      hookUnmounts.push(unmount);
      const command = getInlineAiCommands().find(
        (cmd) => cmd.id === (caret ? "continue" : "tone"),
      )!;
      const context = {
        projectTitle: "",
        sceneTitle: "",
        sceneText: "本文",
        selectedText,
        codexSummaries: "",
        arg: "丁寧に",
      };
      let resume!: () => void;
      const pending = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const build = vi.fn(async () => {
        const { from, to } = editor.state.selection;
        const selectedText =
          from === to ? undefined : editor.state.doc.textBetween(from, to);
        await pending;
        return { ...context, selectedText };
      });
      const send = vi
        .mocked(generateInlineAi)
        .mockImplementation(async (_command, _context, onChunk) => {
          onChunk("生成文");
          return {
            text: "生成文",
            model: "test",
            stopReason: "end_turn",
            promptText: "",
          };
        });
      if (outcome !== "成功") {
        send.mockRejectedValueOnce(
          Object.assign(new Error(outcome), {
            aiVisibilityUnconfirmed: outcome === "照合",
          }),
        );
      }
      const generation = result.current.generate(command, context, undefined, {
        projectId: useTreeStore.getState().projectId,
        build,
      });
      if (stop) {
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
        result.current.rejectOrAbort();
      }
      await generation;
      send.mockClear();
      vi.useFakeTimers();
      const finish = async (...retries: Promise<void>[]) => {
        resume();
        await Promise.all(retries);
        await vi.advanceTimersByTimeAsync(50);
      };
      return {
        editor,
        projection,
        command,
        context,
        build,
        send,
        resume,
        finish,
        ...result.current,
      };
    }

    it.each([
      ["挿入", true, 4],
      ["置換", false, 5],
    ] as const)(
      "%s の生成完了後は生成文の末尾にカーソルがある",
      async (_, caret, end) => {
        const { editor } = await start("成功", caret);
        expect(getText(editor)).toBe(caret ? "生成文本文" : "本生成文文");
        expect(editor.state.selection).toMatchObject({ from: end, to: end });
      },
    );

    it("置換の再試行は、控えた範囲を置換する", async () => {
      const { editor, retry, finish, accept } = await start("成功");
      await finish(retry());
      expect.soft(useInlineAiStore.getState()).toMatchObject({
        mode: "replace",
        originalRange: { from: 1, to: 2 },
        generatedRange: { from: 2, to: 5 },
      });
      accept();
      expect(getText(editor)).toBe("生成文文");
    });

    it("AI に渡す選択の文字が範囲の文と違っても、再試行は控えた範囲を置換する", async () => {
      const { editor, retry, finish, accept, send } = await start(
        "成功",
        false,
        false,
        "本（ほん）",
      );
      await finish(retry());
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0][1].selectedText).toBe("本（ほん）");
      expect(useInlineAiStore.getState()).toMatchObject({
        mode: "replace",
        originalRange: { from: 1, to: 2 },
      });
      accept();
      expect(getText(editor)).toBe("生成文文");
    });

    it("控えた範囲の文が AI に渡した文字へ替わった時も、再試行は送らない", async () => {
      const { editor, retry, finish, send } = await start(
        "成功",
        false,
        false,
        "別",
      );
      const notice = vi.spyOn(toast, "error");
      editor.view.dispatch(
        editor.state.tr.insertText("別", 1, 2).setMeta("addToHistory", false),
      );
      await finish(retry());
      expect(send).not.toHaveBeenCalled();
      expect(notice).toHaveBeenCalledWith(
        i18next.t("inlineAi.splitStartFailed.changed"),
      );
    });

    it("提供文の差分の ↺ は、前の生成の指示を送らない", async () => {
      const { editor, accept, showProvidedText, retry, finish, send } =
        await start("成功", true);
      accept();
      editor.commands.setTextSelection(1);
      expect(showProvidedText("候補", { mode: "insert" })).toBe(true);
      const { sessionId } = useInlineAiStore.getState();
      await finish(retry());
      expect(send).not.toHaveBeenCalled();
      expect(useInlineAiStore.getState()).toMatchObject({
        status: "diffShown",
        sessionId,
      });
    });

    it("開始を待つ間に提供文を開いて閉じた時は送らない", async () => {
      const { showProvidedText, reject, retry, finish, send } = await start(
        "成功",
        true,
      );
      const notice = vi.spyOn(toast, "error");
      await retry();
      expect(showProvidedText("候補", { mode: "insert" })).toBe(true);
      reject();
      await finish();
      expect(send).not.toHaveBeenCalled();
      expect(notice).toHaveBeenCalledWith(
        i18next.t("inlineAi.splitStartFailed.busy"),
      );
    });

    it("続けて ↺ を押すと、新しい session の生成から再試行できる", async () => {
      const { retry, finish, send } = await start("成功", true);
      await finish(retry());
      const { sessionId } = useInlineAiStore.getState();
      await finish(retry());
      expect(send).toHaveBeenCalledTimes(2);
      expect(useInlineAiStore.getState().sessionId).not.toBe(sessionId);
      expect(useInlineAiStore.getState().status).toBe("diffShown");
    });

    it("置換の再試行は、別の文を選んでいても控えた範囲を置換する", async () => {
      const { editor, retry, finish, accept } = await start("成功");
      editor.commands.setTextSelection({ from: 5, to: 6 });
      await finish(retry());
      expect(useInlineAiStore.getState().originalRange).toEqual({
        from: 1,
        to: 2,
      });
      accept();
      expect(getText(editor)).toBe("生成文文");
    });

    it.each([
      ["控えた範囲の文が替わった時は送らず、知らせを出す", false],
      ["開始を待つ間に控えた範囲の文が替わった時は送らない", true],
    ] as const)("%s", async (_, waiting) => {
      const { editor, retry, finish, send } = await start("成功");
      const notice = vi.spyOn(toast, "error");
      if (waiting) await retry();
      editor.view.dispatch(
        editor.state.tr.insertText("別", 1, 2).setMeta("addToHistory", false),
      );
      if (!waiting) await retry();
      await finish();
      expect(send).not.toHaveBeenCalled();
      expect(notice).toHaveBeenCalledWith(
        i18next.t("inlineAi.splitStartFailed.changed"),
      );
      expect(useInlineAiStore.getState().status).toBe("idle");
    });

    it("提供元の失敗の後にカーソルだけにして再試行し、照合で止まった次の再試行は送らず知らせを出す", async () => {
      const { editor, retry, finish, send, build } = await start("提供元");
      editor.commands.setTextSelection(2);
      send.mockRejectedValueOnce(
        Object.assign(new Error("照合"), { aiVisibilityUnconfirmed: true }),
      );
      await finish(retry());
      expect(useInlineAiStore.getState()).toMatchObject({
        mode: "replace",
        originalRange: { from: 1, to: 2 },
        errorKind: "ai-visibility-unconfirmed",
      });
      expect(send.mock.calls[0][1].selectedText).toBe("本");
      const notice = vi.spyOn(toast, "error");
      await finish(retry());
      expect(build).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledOnce();
      expect(notice).toHaveBeenCalledWith(
        i18next.t("inlineAi.splitStartFailed.changed"),
      );
      expect(useInlineAiStore.getState().status).toBe("error");
    });

    it("選択を移した後の挿入の再試行は送らず、知らせを出す", async () => {
      const { editor, retry, finish, send } = await start("成功", true);
      const { sessionId, status } = useInlineAiStore.getState();
      const notice = vi.spyOn(toast, "error");
      editor.commands.setTextSelection(5);
      await finish(retry());
      expect(send).not.toHaveBeenCalled();
      expect(useInlineAiStore.getState()).toMatchObject({ status, sessionId });
      expect(getText(editor)).toBe("生成文本文");
      expect(notice).toHaveBeenCalledWith(
        i18next.t("inlineAi.splitStartFailed.changed"),
      );
    });

    it("挿入の開始を待つ間に選択が移った時は送らず、知らせを出す", async () => {
      const { editor, retry, finish, send } = await start("成功", true);
      const notice = vi.spyOn(toast, "error");
      await retry();
      editor.commands.setTextSelection(2);
      await finish();
      expect(send).not.toHaveBeenCalled();
      expect(notice).toHaveBeenCalledWith(
        i18next.t("inlineAi.splitStartFailed.changed"),
      );
    });

    describe.each(["完了", "提供元", "途中停止"])("%s", (outcome) => {
      it("選択がそのままの挿入の再試行は送る", async () => {
        vi.mocked(generateInlineAi).mockImplementationOnce(
          async (_, __, onChunk, signal) => {
            onChunk("生成文");
            if (outcome === "提供元") throw new Error("提供元");
            if (outcome === "途中停止") {
              await new Promise<void>((resolve) =>
                signal!.addEventListener("abort", () => resolve()),
              );
            }
            return {
              text: "生成文",
              model: "test",
              stopReason: "end_turn",
              promptText: "",
            };
          },
        );
        const { editor, retry, finish, send } = await start(
          "成功",
          true,
          outcome === "途中停止",
        );
        expect(getText(editor)).toBe("生成文本文");
        expect(useInlineAiStore.getState().status).toBe(
          outcome === "提供元" ? "error" : "diffShown",
        );
        await finish(retry());
        expect(send).toHaveBeenCalledOnce();
        expect(useInlineAiStore.getState().insertPos).toBe(1);
      });
    });

    describe.each(["却下", "場面の移動"])("%s", (action) => {
      it("組み直しの間に却下・場面の移動があれば、先の生成を挿し込まず、送らない", async () => {
        const { editor, projection, build, retry, reject, send, finish } =
          await start();
        const pending = retry();
        if (action === "却下") reject();
        else projection.keyRef.current = "scene-2";
        await finish(pending);
        expect(build).toHaveBeenCalledTimes(1);
        expect(send).not.toHaveBeenCalled();
        expect(getText(editor)).toBe("本文");
      });
    });

    it("組み直しの間に連打されても、送信は 1 回だけ", async () => {
      const { command, context, build, retry, send, finish } = await start();
      const source = { entryId: "entry", phaseId: "phase" };
      addInlineAiBodySources(context, [source]);
      await finish(retry(), retry());
      expect(build).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenCalledTimes(1);
      const [sentCommand, sentContext] = send.mock.calls[0];
      expect(sentCommand).toBe(command);
      expect(sentContext).toBe(await build.mock.results[0].value);
      expect(readInlineAiBodySources(sentContext)).toContainEqual(source);
    });

    it("止まった時に選択があった生成は、選択が無くなっていたら組み直しても送らない", async () => {
      const { editor, build, retry, send, finish } = await start();
      editor.commands.setTextSelection(1);
      await finish(retry());
      expect(build).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
      expect(useInlineAiStore.getState().status).toBe("error");
    });

    describe.each(["範囲選択", "caret"])("%s", (selection) => {
      it("選択を移した後の組み直しは送らず、知らせを出す", async () => {
        const caret = selection === "caret";
        const { editor, build, retry, send, finish } = await start(
          "照合",
          caret,
        );
        const { sessionId } = useInlineAiStore.getState();
        const notice = vi.spyOn(toast, "error");
        editor.commands.setTextSelection(caret ? 2 : { from: 2, to: 3 });
        await finish(retry());
        expect(build).toHaveBeenCalledTimes(1);
        expect(send).not.toHaveBeenCalled();
        expect(useInlineAiStore.getState()).toMatchObject({
          status: "error",
          sessionId,
        });
        expect(notice).toHaveBeenCalledWith(
          i18next.t("inlineAi.splitStartFailed.changed"),
        );
      });
    });

    it("組み直しに失敗した時は注意喚起を出す", async () => {
      const { build, retry, send, finish } = await start();
      const { attentionNonce, sessionId } = useInlineAiStore.getState();
      build.mockRejectedValueOnce(new Error("照合"));
      await finish(retry());
      expect(build).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
      expect(useInlineAiStore.getState()).toMatchObject({
        status: "error",
        sessionId,
        attentionNonce: attentionNonce + 1,
      });
    });

    describe.each([
      ["照合", "作品", "changed"],
      ["照合", "本文", "changed"],
      ["成功", "投影", "changed"],
      ["提供元", "別の生成", "busy"],
    ] as const)("%s・%s", (outcome, change, reason) => {
      it("却下の後に始められない時は、知らせを出す", async () => {
        const { editor, projection, retry, send, build, resume, finish } =
          await start(outcome);
        const notice = vi.spyOn(toast, "error");
        resume();
        await retry();
        expect(build).toHaveBeenCalledTimes(outcome === "照合" ? 1 : 0);
        expect(useInlineAiStore.getState().status).toBe("idle");
        if (change === "投影") projection.keyRef.current = "scene-2";
        else if (change === "作品")
          useTreeStore.setState({ projectId: "project-2" });
        else if (change === "本文") editor.commands.insertContent("追記");
        else useInlineAiStore.getState().setError("別の生成");
        await finish();
        expect(send).not.toHaveBeenCalled();
        expect(notice).toHaveBeenCalledWith(
          i18next.t(`inlineAi.splitStartFailed.${reason}`),
        );
      });
    });

    it("プロジェクトが変わったら、組み直さずに送らない", async () => {
      const { build, retry, send, finish } = await start();
      useTreeStore.setState({ projectId: "project-2" });
      await finish(retry());
      expect(build).toHaveBeenCalledTimes(0);
      expect(send).not.toHaveBeenCalled();
    });

    describe.each(["本文", "選択"])("%s", (change) => {
      it("組み直しの間に本文・選択が変わったら送らない", async () => {
        const { editor, build, retry, send, finish } = await start();
        const pending = retry();
        if (change === "本文") {
          editor.view.dispatch(
            editor.state.tr
              .insertText("追記", 3)
              .setMeta("addToHistory", false),
          );
        } else editor.commands.setTextSelection({ from: 2, to: 3 });
        await finish(pending);
        expect(build).toHaveBeenCalledTimes(1);
        expect(send).not.toHaveBeenCalled();
        expect(useInlineAiStore.getState().status).toBe("error");
      });
    });

    it("提供元の失敗の後の再試行は、控えた文脈のまま送る", async () => {
      const { context, build, retry, send, finish } = await start("提供元");
      await finish(retry());
      expect(build).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][1]).toBe(context);
    });

    it("照合で止まっていない再試行は、組み直さず控えた文脈で送る", async () => {
      const { context, build, retry, send, finish } = await start("成功");
      await finish(retry());
      expect(build).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][1]).toBe(context);
    });
  });

  it("公開 Phase を hidden に変えた後は再試行で保持済み本文を送らない", async () => {
    const editor = makeEditor("<p>Phase body</p>");
    const projection = {
      keyRef: { current: "codex:entry:phase:phase" },
      readyRef: { current: true },
      documentKeyRef: {
        current: {
          kind: "codex",
          id: "entry",
          phaseId: "phase",
        } as DocumentKey,
      },
    };
    const phase = {
      id: "phase",
      entryId: "entry",
      contextModeOverride: "mentioned",
    } as CodexEntryPhase;
    useCodexStore.setState({
      completionTargets: [
        {
          id: phase.entryId,
          name: "項目",
          type: "character",
          aliases: null,
          excludedAliases: null,
          contextMode: "always",
        },
      ],
    });
    usePhaseStore.setState({ phasesByEntry: { entry: [phase] } });
    vi.mocked(generateInlineAi).mockResolvedValue({
      text: "",
      model: "test",
      stopReason: "end_turn",
      promptText: "Phase body",
    });
    const { result, unmount } = renderHook(() =>
      useInlineAiDiff(editor, null, projection),
    );
    hookUnmounts.push(unmount);

    await act(() =>
      result.current.generate(
        {
          id: "continue",
          label: "Continue",
          description: "",
          mode: "insert",
          needsSelection: false,
        },
        {
          projectTitle: "",
          sceneTitle: "",
          sceneText: "Phase body",
          codexSummaries: "",
        },
      ),
    );
    expect(generateInlineAi).toHaveBeenCalledTimes(1);
    usePhaseStore.setState({
      phasesByEntry: { entry: [{ ...phase, contextModeOverride: "hidden" }] },
    });

    vi.useFakeTimers();
    try {
      await act(async () => {
        await result.current.retry();
        await vi.runAllTimersAsync();
      });
    } finally {
      vi.useRealTimers();
    }
    expect(generateInlineAi).toHaveBeenCalledTimes(1);
    expect(useInlineAiStore.getState().status).toBe("idle");
  });

  it("policy bypass: bodyWrite=off blocks generate before any API call", async () => {
    // slash / palette からの直接発火（UI の disabled を経由しない経路）を
    // 模す。defense が効いていれば generateInlineAi も startGeneration も
    // 走らない。
    useProjectStore.setState({
      currentProjectId: "project-1",
      projects: [
        {
          id: "project-1",
          aiPolicy: JSON.stringify({
            preset: "assist-off",
            toggles: { chat: true, bodyWrite: false, analysis: true },
          }),
        },
      ] as never,
    });

    const editor = makeEditor("<p>hello </p>");
    editor.commands.setTextSelection(7);
    const { result } = renderInlineAiDiffHook(editor);

    await act(async () => {
      await result.current.generate(
        {
          id: "continue",
          label: "Continue",
          description: "",
          mode: "insert",
          needsSelection: false,
        },
        {
          projectTitle: "Project",
          sceneTitle: "Scene",
          sceneText: "hello ",
          codexSummaries: "",
        },
      );
    });

    expect(generateInlineAi).not.toHaveBeenCalled();
    expect(useInlineAiStore.getState().status).toBe("idle");
  });

  // 末尾に追加する提案（propose_scene_body の既定）は、文書の末尾＝段落の外に
  // 挿入して段落が作られる。範囲を文字数で数えると末尾の 1 文字が外れる。
  it("showProvidedText at the document end: reject removes the whole proposal", () => {
    const editor = makeEditor("<p>本文。</p>");
    const { result } = renderInlineAiDiffHook(editor);

    act(() => {
      result.current.showProvidedText("追加の文。", {
        mode: "insert",
        insertPos: editor.state.doc.content.size,
      });
    });
    expect(useInlineAiStore.getState().status).toBe("diffShown");
    act(() => {
      result.current.reject();
    });

    expect(editor.getHTML()).toBe("<p>本文。</p>");
  });

  it("showProvidedText at the document end: accept marks the whole proposal as AI", () => {
    const editor = makeEditor("<p>本文。</p>");
    const { result } = renderInlineAiDiffHook(editor);

    act(() => {
      result.current.showProvidedText("追加の文。", {
        mode: "insert",
        insertPos: editor.state.doc.content.size,
      });
    });
    act(() => {
      result.current.accept();
    });

    const runs: Array<[string, boolean]> = [];
    editor.state.doc.descendants((node) => {
      if (!node.isText) return;
      runs.push([
        node.text ?? "",
        node.marks.some((mark) => mark.type.name === "authorship"),
      ]);
    });
    expect(runs).toEqual([
      ["本文。", false],
      ["追加の文。", true],
    ]);
  });
});

describe("useInlineAiDiff：確定の取り消し", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useInlineAiStore.getState().reset();
    useTreeStore.setState({ activeSceneId: "scene-1", projectId: "project-1" });
    useProjectStore.setState({ currentProjectId: null, projects: [] });
    seedWritableProject();
  });

  afterEach(() => {
    hookUnmounts.splice(0).forEach((unmount) => unmount());
    createdEditors.splice(0).forEach((editor) => {
      if (!editor.isDestroyed) editor.destroy();
    });
  });

  /** 生成した文を履歴に残さず入れ、ストアに「挿入済みの範囲」として覚えさせる。 */
  function generateAt(editor: Editor, pos: number, text: string) {
    useInlineAiStore.getState().startGeneration({
      commandId: "continue",
      mode: "insert",
      originalRange: null,
      originalText: "",
      insertPos: pos,
      abortController: new AbortController(),
    });
    useInlineAiStore.getState().appendChunk(text);
    editor.view.dispatch(
      editor.state.tr
        .insertText(text, pos)
        .setMeta("inlineAiInsert", true)
        .setMeta("programmaticInsert", true)
        .setMeta("addToHistory", false),
    );
    useInlineAiStore
      .getState()
      .setGeneratedRange({ from: pos, to: pos + text.length });
    useInlineAiStore.getState().finishGeneration("claude-sonnet-4-6");
  }

  it("範囲の文字が生成した文と同じなら、取り消し 1 回で確定の前に戻る", () => {
    const editor = makeEditor("<p>作者の文。</p>");
    const { result } = renderInlineAiDiffHook(editor);
    generateAt(editor, 6, "生成");

    act(() => result.current.accept());
    expect(getText(editor)).toBe("作者の文。生成");
    expect(findAuthorshipAt(editor, 7)?.source).toBe("ai");

    act(() => {
      editor.commands.undo();
    });
    expect(getText(editor)).toBe("作者の文。");
    act(() => {
      editor.commands.redo();
    });
    expect(getText(editor)).toBe("作者の文。生成");
    expect(findAuthorshipAt(editor, 7)?.source).toBe("ai");
  });

  it("別の書き込みで範囲が動いて文字が違う時は、取り消しても作者の文を失わない", () => {
    const editor = makeEditor("<p>作者の文。</p>");
    const { result } = renderInlineAiDiffHook(editor);
    generateAt(editor, 6, "生成");
    // 生成の途中で、範囲の前に別の書き込み（ビートの追記など）が入り、範囲が動く。
    editor.view.dispatch(
      editor.state.tr
        .insertText("前", 1)
        .setMeta("programmaticInsert", true)
        .setMeta("addToHistory", false),
    );
    expect(getText(editor)).toBe("前作者の文。生成");

    act(() => result.current.accept());
    act(() => {
      editor.commands.undo();
    });

    expect(getText(editor)).toBe("前作者の文。生成");
  });

  it("段落の外への挿入で範囲が 1 つずれても、取り消しで文を失わない", () => {
    const editor = makeEditor("<p>作者の文。</p>");
    const { result } = renderInlineAiDiffHook(editor);
    // 先頭（段落の外）への挿入は段落が作られ、挿入した範囲は文字数より後ろまで及ぶ。
    generateAt(editor, 0, "生成");
    expect(getText(editor)).toBe("生成\n作者の文。");

    act(() => result.current.accept());
    act(() => {
      editor.commands.undo();
    });

    expect(getText(editor)).toBe("生成\n作者の文。");
  });
});

describe("useInlineAiDiff：破棄した生成文を履歴から入れ直す", () => {
  const original = "原文";
  const generated = "生成した文";
  const start = 1 + original.length;
  const model = "test-model";
  const ai = useInlineAiStore.getState;

  beforeEach(() => {
    vi.clearAllMocks();
    ai().reset();
    useTreeStore.setState({ activeSceneId: "scene-1", projectId: "project-1" });
    seedWritableProject();
  });

  afterEach(() => {
    vi.useRealTimers();
    ai().reset();
    hookUnmounts.splice(0).forEach((unmount) => unmount());
    createdEditors.splice(0).forEach((editor) => editor.destroy());
  });

  function setup() {
    const editor = makeEditor(
      `<p><span data-authorship="human">${original}</span></p>`,
    );
    editor.commands.setTextSelection(start);
    const { result } = renderInlineAiDiffHook(editor);
    const generate = () =>
      result.current.generate(
        getInlineAiCommands().find((cmd) => cmd.id === "continue")!,
        {
          projectTitle: "",
          sceneTitle: "",
          sceneText: original,
          codexSummaries: "",
        },
      );
    return { editor, diff: result.current, generate };
  }

  function stream(text: string, stopReason = "end_turn") {
    vi.mocked(generateInlineAi).mockImplementationOnce(async (_, __, chunk) => {
      chunk(text);
      return { text, model, stopReason, promptText: "" };
    });
  }

  function expectMarks(editor: Editor, text = generated) {
    expect(getText(editor)).toBe(original + text);
    for (let pos = 1; pos < start + text.length; pos++) {
      const mark = editor.state.doc
        .nodeAt(pos)
        ?.marks.find((m) => m.type.name === "authorship");
      expect(mark?.attrs.source).toBe(pos < start ? "human" : "ai");
    }
  }

  it("破棄では印を履歴の外で付け、更新は削除の一度だけでゴミ箱には送らない", () => {
    const { editor, diff } = setup();
    editor.registerPlugin(createTrashBinCapturePlugin());
    editor.view.dispatch(
      editor.state.tr.setMeta(META_ORIGIN, { kind: "scene", id: "scene-1" }),
    );
    diff.showProvidedText(generated, { mode: "insert" });
    const changes: Transaction[] = [];
    const update = vi.fn();
    editor.on("transaction", ({ transaction }) => {
      if (transaction.docChanged) changes.push(transaction);
    });
    editor.on("update", update);
    const pending = useTrashBinStore.getState().pendingQueue.length;
    diff.reject();
    expect(getText(editor)).toBe(original);
    expect(update).toHaveBeenCalledTimes(1);
    expect(changes).toHaveLength(2);
    expect(changes[0].steps.some((step) => step instanceof AddMarkStep)).toBe(
      true,
    );
    expect(changes[0].getMeta("addToHistory")).toBe(false);
    expect(changes[0].getMeta("preventUpdate")).toBe(true);
    expect(collectQuiescenceParticipantRecovery()).not.toContainEqual(
      expect.objectContaining({ kind: "trash-capture" }),
    );
    expect(useTrashBinStore.getState().pendingQueue).toHaveLength(pending);
  });

  it("置換を破棄すると履歴は一段だけ増え、原文は人、生成文は AI の印になる", () => {
    const { editor, diff } = setup();
    diff.showProvidedText(generated, {
      mode: "replace",
      originalRange: { from: 1, to: start },
    });
    const depth = undoDepth(editor.state);
    diff.reject();
    expect(undoDepth(editor.state)).toBe(depth + 1);
    editor.commands.undo();
    expectMarks(editor);
  });

  it("人の文に続けて生成し、破棄した後に履歴から入れ直すと生成文の全字が AI になる", async () => {
    const { editor, diff, generate } = setup();
    stream(generated);
    await generate();
    diff.reject();
    editor.commands.undo();
    expectMarks(editor);
  });

  it("履歴から入れ直すと AI の印があり、やり直すと原文だけになる", () => {
    const { editor, diff } = setup();
    const before = editor.state.doc;
    diff.showProvidedText(generated, { mode: "insert" });
    diff.reject();
    editor.commands.undo();
    expectMarks(editor);
    editor.commands.redo();
    expect(editor.state.doc.eq(before)).toBe(true);
  });

  it("保存の入力に生成時のモデルと traceId があり、破棄ではログを書かない", async () => {
    const { editor, diff, generate } = setup();
    stream(generated);
    await generate();
    const depth = undoDepth(editor.state);
    diff.reject();
    expect(undoDepth(editor.state)).toBe(depth + 1);
    editor.commands.undo();
    const { authorshipSpans } = deriveSceneBodySnapshot(editor.state.doc, []);
    expect(authorshipSpans).toContainEqual(
      expect.objectContaining({
        fromPos: start,
        toPos: start + generated.length,
        source: "ai",
        model,
        traceId: expect.any(String),
      }),
    );
    expect(insertGenerationLogMock).not.toHaveBeenCalled();
  });

  it("直前の生成の traceId は次の提案を履歴から入れ直す時に使わない", async () => {
    const { editor, diff, generate } = setup();
    stream(generated);
    await generate();
    diff.reject();
    diff.showProvidedText("別案", { mode: "insert", insertPos: start });
    diff.reject();
    editor.commands.undo();
    expectMarks(editor, "別案");
    expect(findAuthorshipAt(editor, start + 1)?.traceId).toBeNull();
  });

  it("中止してから破棄した部分も履歴から入れ直すと AI の印になる", async () => {
    const { editor, diff, generate } = setup();
    stream("途中", "stopped");
    await generate();
    expect(ai().status).toBe("diffShown");
    diff.reject();
    editor.commands.undo();
    expectMarks(editor, "途中");
  });

  it("再試行の差分表示中は履歴を進めず、反映後の二段目で旧文に AI の印がある", async () => {
    vi.useFakeTimers();
    const { editor, diff, generate } = setup();
    stream(generated);
    stream("新案");
    await generate();
    await diff.retry();
    await vi.advanceTimersByTimeAsync(50);
    expect(ai().status).toBe("diffShown");
    expect(undoDepth(editor.state)).toBe(1);
    editor.commands.undo();
    expect(getText(editor)).toBe(original + "新案");
    expect(undoDepth(editor.state)).toBe(1);
    diff.accept();
    expect(undoDepth(editor.state)).toBe(2);
    editor.commands.undo();
    expect(getText(editor)).toBe(original);
    editor.commands.undo();
    expectMarks(editor);
    expect(editor.commands.undo()).toBe(false);
    expectMarks(editor);
  });

  it("画面を離れる時の rollback は破棄と違って履歴に加えない", () => {
    const { editor, diff } = setup();
    diff.showProvidedText(generated, { mode: "insert" });
    diff.rollback();
    expect(undoDepth(editor.state)).toBe(0);
    expect(getText(editor)).toBe(original);
    diff.showProvidedText(generated, { mode: "insert" });
    diff.reject();
    editor.commands.undo();
    expectMarks(editor);
  });
});
