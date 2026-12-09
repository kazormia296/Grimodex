// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { SceneBeatNode } from "@/features/editor/SceneBeatNode";
import { GeneratedProseBlockNode } from "@/features/editor/GeneratedProseBlockNode";
import {
  appendBeatChunk,
  beginBeatStream,
  ensureGeneratedBlock,
} from "../beat/insertBeatStream";

vi.mock("./inlineAiApi", () => ({ generateInlineAi: vi.fn() }));
vi.mock("@/features/attribution/generationLogApi", () => ({
  insertGenerationLog: vi.fn(),
}));
vi.mock("@/features/project/api", () => ({
  getProject: vi.fn(() => Promise.resolve({ language: "ja" })),
}));
vi.mock("sonner", () => ({
  toast: { info: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { generateInlineAi } from "./inlineAiApi";
import { findUniqueText } from "./inlineAiDrift";
import { useInlineAiDiff } from "./useInlineAiDiff";
import { useInlineAiStore } from "./inlineAiStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useProjectStore } from "@/features/project/projectStore";
import { seedWritableProject } from "@/test-utils/writableProject";

const editors: Editor[] = [];
const unmounts: Array<() => void> = [];
const AUTHOR = "作者の文。";
const BEAT = { model: "m", traceId: "t" };

function makeEditorWithBeat(): Editor {
  const editor = new Editor({
    extensions: [
      StarterKit,
      AuthorshipMark,
      SceneBeatNode,
      GeneratedProseBlockNode,
    ],
    content: {
      type: "doc",
      content: [
        {
          type: "sceneBeat",
          attrs: { id: "b1", beatType: "free", pov: null, collapsed: false },
          content: [{ type: "text", text: "ビート" }],
        },
        { type: "paragraph", content: [{ type: "text", text: AUTHOR }] },
      ],
    },
  });
  editors.push(editor);
  ensureGeneratedBlock(editor, "b1");
  return editor;
}

function docText(editor: Editor): string {
  return editor.state.doc.textBetween(0, editor.state.doc.content.size, "|");
}

/** AI の印が付いている文字だけを集める。 */
function aiMarkedText(editor: Editor): string {
  let text = "";
  editor.state.doc.descendants((node) => {
    const marked = node.marks.some(
      (mark) =>
        mark.type.name === "authorship" && mark.attrs["source"] === "ai",
    );
    if (node.isText && marked) text += node.text;
  });
  return text;
}

/** 作者の文の末尾に生成文を履歴に残さず入れ、差分の表示まで進める。replace なら「者の文」が元の文。 */
function showDiff(editor: Editor, text: string, mode: "insert" | "replace") {
  let start = -1;
  editor.state.doc.descendants((node, pos) => {
    if (start < 0 && node.isText && node.text === AUTHOR) start = pos;
  });
  const end = start + AUTHOR.length;
  const originalRange =
    mode === "replace" ? { from: start + 1, to: end - 1 } : null;
  useInlineAiStore.getState().startGeneration({
    commandId: "continue",
    mode,
    originalRange,
    originalText: mode === "replace" ? "者の文" : "",
    insertPos: mode === "replace" ? null : end,
    abortController: new AbortController(),
    activeEditor: editor,
  });
  useInlineAiStore.getState().appendChunk(text);
  const at = mode === "replace" ? end - 1 : end;
  editor.view.dispatch(
    editor.state.tr
      .insertText(text, at)
      .setMeta("inlineAiInsert", true)
      .setMeta("programmaticInsert", true)
      .setMeta("addToHistory", false),
  );
  useInlineAiStore
    .getState()
    .setGeneratedRange({ from: at, to: at + text.length });
  useInlineAiStore.getState().finishGeneration("claude-sonnet-4-6");
}

function mountHook(editor: Editor) {
  const rendered = renderHook(() => useInlineAiDiff(editor));
  unmounts.push(rendered.unmount);
  return rendered;
}

describe("インライン AI の差分の間のビート", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useInlineAiStore.getState().reset();
    useTreeStore.setState({ activeSceneId: "scene-1", projectId: "project-1" });
    useProjectStore.setState({ currentProjectId: null, projects: [] });
    seedWritableProject();
  });

  afterEach(() => {
    unmounts.splice(0).forEach((unmount) => unmount());
    editors.splice(0).forEach((editor) => {
      if (!editor.isDestroyed) editor.destroy();
    });
  });

  describe("入口で止める", () => {
    it("差分の間は、同じ画面へのビートの追記も、ビートの枠の作成も通さない", () => {
      const editor = makeEditorWithBeat();
      mountHook(editor);
      showDiff(editor, "生成", "insert");
      const before = docText(editor);

      expect(appendBeatChunk(editor, "b1", "追記", BEAT)).toBe(false);
      expect(docText(editor)).toBe(before);
      expect(ensureGeneratedBlock(editor, "b2")).toBeNull();
    });

    it("差分が閉じたら、ビートの追記は通る", () => {
      const editor = makeEditorWithBeat();
      expect(appendBeatChunk(editor, "b1", "追記", BEAT)).toBe(true);
    });

    it("ビートの生成中は、インライン AI を始めず知らせる", async () => {
      const editor = makeEditorWithBeat();
      const { result } = mountHook(editor);
      const endStream = beginBeatStream(editor);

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
            projectTitle: "P",
            sceneTitle: "S",
            sceneText: AUTHOR,
            codexSummaries: "",
            arg: "続き",
          },
        );
      });
      endStream();

      expect(useInlineAiStore.getState().status).toBe("idle");
      expect(generateInlineAi).not.toHaveBeenCalled();
      expect(toast.info).toHaveBeenCalledWith(
        i18next.t("inlineAi.beatGeneratingBlocked"),
      );
    });
  });

  describe("範囲がずれた時の最後の受け皿（入口をすり抜けた書き込み）", () => {
    function drift(editor: Editor) {
      // 入口の門をすり抜けた書き込みを、生成の範囲の手前へ直接入れる。
      let blockEnd = -1;
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === "generatedProseBlock")
          blockEnd = pos + node.nodeSize - 1;
      });
      editor.view.dispatch(
        editor.state.tr
          .insertText("追記", blockEnd)
          .setMeta("addToHistory", false)
          .setMeta("inlineAiInsert", true),
      );
    }

    it("反映：何も消さず、作者の文に AI の印を付けず、生成した文に付ける（挿入）", () => {
      const editor = makeEditorWithBeat();
      const { result } = mountHook(editor);
      showDiff(editor, "生成", "insert");
      drift(editor);
      const before = docText(editor);

      act(() => result.current.accept());

      expect(docText(editor)).toBe(before);
      expect(aiMarkedText(editor)).toBe("生成");
      expect(toast.warning).toHaveBeenCalledWith(
        i18next.t("inlineAi.driftStopped"),
      );
    });

    it("破棄：何も消さず、生成した文に AI の印を付けて残す（挿入）", () => {
      const editor = makeEditorWithBeat();
      const { result } = mountHook(editor);
      showDiff(editor, "生成", "insert");
      drift(editor);
      const before = docText(editor);

      act(() => result.current.reject());

      expect(docText(editor)).toBe(before);
      expect(aiMarkedText(editor)).toBe("生成");
      expect(toast.warning).toHaveBeenCalledWith(
        i18next.t("inlineAi.driftStopped"),
      );
    });

    it("置換：元の文は消えず、生成した文と両方が残る。知らせは両方残る文", () => {
      const editor = makeEditorWithBeat();
      const { result } = mountHook(editor);
      showDiff(editor, "生成", "replace");
      drift(editor);
      const before = docText(editor);
      expect(before).toContain("の文");

      act(() => result.current.accept());

      expect(docText(editor)).toBe(before);
      expect(aiMarkedText(editor)).toBe("生成");
      expect(toast.warning).toHaveBeenCalledWith(
        i18next.t("inlineAi.driftStoppedReplace"),
      );
    });

    it("ずれていない時は従来どおり、元の文を消して生成した文を残す", () => {
      const editor = makeEditorWithBeat();
      const { result } = mountHook(editor);
      showDiff(editor, "生成", "replace");

      act(() => result.current.accept());

      expect(docText(editor)).toContain("作生成。");
      expect(aiMarkedText(editor)).toBe("生成");
      expect(toast.warning).not.toHaveBeenCalled();
    });
  });

  describe("findUniqueText", () => {
    it("1 か所だけなら範囲を返し、複数・無いときは null", () => {
      const editor = makeEditorWithBeat();
      const found = findUniqueText(editor, "者の");
      expect(editor.state.doc.textBetween(found!.from, found!.to, "")).toBe(
        "者の",
      );
      editor.commands.insertContent(" 者の");
      expect(findUniqueText(editor, "者の")).toBeNull();
      expect(findUniqueText(editor, "ない文")).toBeNull();
      expect(findUniqueText(editor, "")).toBeNull();
    });
  });
});
