// @vitest-environment happy-dom
/**
 * Lint Fix による自動クローズの判定を、本文の注釈の印（正本）に合わせる試験。
 * 同じ引用が本文に二か所あるとき、保存位置（読み込み時のまま）は古くなり、
 * 探索はそれに近い方を選ぶ。その取り違えが起きないことを確かめる。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { AnnotationMark } from "./AnnotationMark";
import { applyAnnotationsToEditor } from "./applyAnnotationsToEditor";
import { markSpansOf } from "./annotationSpans";
import { collectTypoAnnotationsResolvedByFix } from "./autoResolveOnLintFix";
import { useAnnotationStore } from "./annotationStore";
import { extractAnnotationMarks } from "./syncAnnotations";
import type { PostEffectAnnotation } from "./types";

vi.mock("./api", () => ({
  updateAnnotationStatus: vi.fn().mockResolvedValue(undefined),
}));

const SCENE = "s1";
const QUOTE = "シュミレーション";
const SUGGESTION = "シミュレーション";
// 段落の中の位置（PM）: 一つ目の引用 1..9、二つ目の引用 16..24
const TEXT = `${QUOTE}。文章の続き。${QUOTE}。`;
const FIRST = { from: 1, to: 9 };
const SECOND = { from: 16, to: 24 };

function typo(id: string, start: number, end: number): PostEffectAnnotation {
  return {
    id,
    projectId: "p",
    runId: "r",
    anchorType: "scene_range",
    sceneId: SCENE,
    rangeStart: start,
    rangeEnd: end,
    textSnapshot: QUOTE,
    category: "typo_anchor",
    persona: null,
    severity: "warning",
    content: "",
    authorRole: "ai",
    parentId: null,
    status: "open",
    metadata: JSON.stringify({
      typo_ref: {
        category: "homophone",
        found_text: QUOTE,
        found_context: "",
        suggestion: SUGGESTION,
        confidence: "high",
        llm_reason: "",
        dismiss_key: "k",
      },
    }),
    createdAt: "2025-01-01",
    updatedAt: "2025-01-01",
  } as unknown as PostEffectAnnotation;
}

function editorWith(text: string): Editor {
  return new Editor({
    extensions: [StarterKit, AnnotationMark],
    content: {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    },
  });
}

/** 注釈の一覧を store に置き、Fix 前の文書で判定する。 */
function closedBy(
  editor: Editor,
  list: PostEffectAnnotation[],
  fix: { from: number; to: number },
): string[] {
  useAnnotationStore.getState().setAnnotations(SCENE, list);
  return collectTypoAnnotationsResolvedByFix(
    SCENE,
    editor.state.doc,
    fix.from,
    fix.to,
    SUGGESTION,
  );
}

afterEach(() => {
  useAnnotationStore.setState({
    annotationsByScene: new Map(),
    focusedAnnotationId: null,
  });
});

describe("Lint Fix の自動クローズは本文の印に従う", () => {
  it("一か所だけの引用は、前で打って保存位置が古くても閉じる", () => {
    const editor = editorWith("前置き。" + QUOTE + "。");
    const a1 = typo("a1", 5, 13);
    applyAnnotationsToEditor(editor, [a1]);
    editor.view.dispatch(editor.state.tr.insertText("あ".repeat(40), 1));
    // 引用は 45..53 に移った。store は古い 5..13 のまま。
    expect(closedBy(editor, [a1], { from: 45, to: 53 })).toEqual(["a1"]);
    editor.destroy();
  });

  it("同じ引用が二か所あり、印のある方の前で打つと、印のある方の直しで閉じる", () => {
    const editor = editorWith(TEXT);
    const a1 = typo("a1", SECOND.from, SECOND.to);
    applyAnnotationsToEditor(editor, [a1]);
    editor.view.dispatch(editor.state.tr.insertText("あ".repeat(40), 16));
    // 印は 56..64 に移った。保存位置 16..24 は、一つ目の引用に近い。
    expect(closedBy(editor, [a1], { from: 56, to: 64 })).toEqual(["a1"]);
    editor.destroy();
  });

  it("同じ引用が二か所あり、印の無い方の直しでは閉じない", () => {
    const editor = editorWith(TEXT);
    const a1 = typo("a1", SECOND.from, SECOND.to);
    applyAnnotationsToEditor(editor, [a1]);
    editor.view.dispatch(editor.state.tr.insertText("あ".repeat(40), 16));
    expect(closedBy(editor, [a1], FIRST)).toEqual([]);
    editor.destroy();
  });

  it("二つの注釈が同じ引用のとき、それぞれの印のある所の直しだけで閉じる", () => {
    const editor = editorWith(TEXT);
    const a1 = typo("a1", FIRST.from, FIRST.to);
    const a2 = typo("a2", SECOND.from, SECOND.to);
    applyAnnotationsToEditor(editor, [a1, a2]);
    editor.view.dispatch(editor.state.tr.insertText("あ".repeat(40), 16));
    expect(closedBy(editor, [a1, a2], { from: 56, to: 64 })).toEqual(["a2"]);
    expect(closedBy(editor, [a1, a2], FIRST)).toEqual(["a1"]);
    editor.destroy();
  });

  it("引用を貼り付けた写しの直しでは閉じず、印のある原文の直しで閉じる", () => {
    const editor = editorWith(TEXT);
    const a1 = typo("a1", SECOND.from, SECOND.to);
    applyAnnotationsToEditor(editor, [a1]);
    // 印のある引用の直前に、同じ文字を貼る（写しの印は外れる）。
    const tr = editor.state.tr.replaceWith(
      16,
      16,
      editor.state.doc.slice(16, 24).content,
    );
    tr.setMeta("uiEvent", "paste");
    tr.setMeta("paste", true);
    editor.view.dispatch(tr);
    // 原文は 24..32 に移った。写しは 16..24 で、保存位置と一致する。
    expect(closedBy(editor, [a1], { from: 16, to: 24 })).toEqual([]);
    expect(closedBy(editor, [a1], { from: 24, to: 32 })).toEqual(["a1"]);
    editor.destroy();
  });

  it("末尾の一字を消して打ち直すと、印は一字短いまま、引用の直しで閉じる", () => {
    const editor = editorWith(TEXT);
    const a1 = typo("a1", SECOND.from, SECOND.to);
    applyAnnotationsToEditor(editor, [a1]);
    // 印の末尾の「ン」（23..24）を消し、同じ位置に打ち直す。印は 16..23 のまま。
    editor.view.dispatch(editor.state.tr.delete(23, 24));
    editor.view.dispatch(editor.state.tr.insertText("ン", 23));
    expect(closedBy(editor, [a1], SECOND)).toEqual(["a1"]);
    editor.destroy();
  });

  it("同じ印が二区間あり、引用が二か所あるときは、どちらの直しでも閉じない", () => {
    const mark = {
      type: "peAnnotation",
      attrs: {
        annotationId: "a1",
        category: "typo_anchor",
        severity: "warning",
        status: "open",
        live: false,
      },
    };
    const editor = new Editor({
      extensions: [StarterKit, AnnotationMark],
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: QUOTE, marks: [mark] },
              { type: "text", text: "。文章の続き。" },
              { type: "text", text: QUOTE, marks: [mark] },
              { type: "text", text: "。" },
            ],
          },
        ],
      },
    });
    expect(markSpansOf(editor.state.doc, "a1")).toHaveLength(2);
    const a1 = typo("a1", FIRST.from, FIRST.to);
    expect(closedBy(editor, [a1], FIRST)).toEqual([]);
    expect(closedBy(editor, [a1], SECOND)).toEqual([]);
    editor.destroy();
  });

  it("印が引用より長くなった（文字が挿入された）時は、閉じない", () => {
    const editor = editorWith(TEXT);
    const a1 = typo("a1", SECOND.from, SECOND.to);
    applyAnnotationsToEditor(editor, [a1]);
    editor.view.dispatch(editor.state.tr.insertText("あ", 20));
    expect(closedBy(editor, [a1], { from: 16, to: 25 })).toEqual([]);
    editor.destroy();
  });

  it("保存して開き直した後（store が印の位置に直った後）は、印の所の直しで閉じる", () => {
    const editor = editorWith(TEXT);
    const a1 = typo("a1", FIRST.from, FIRST.to);
    const a2 = typo("a2", SECOND.from, SECOND.to);
    applyAnnotationsToEditor(editor, [a1, a2]);
    editor.view.dispatch(editor.state.tr.insertText("あ".repeat(40), 16));
    const anchors = extractAnnotationMarks(SCENE, editor.state.doc);
    const reloaded = [a1, a2].map((a) => {
      const anchor = anchors.find((x) => x.id === a.id)!;
      return {
        ...a,
        rangeStart: anchor.rangeStart,
        rangeEnd: anchor.rangeEnd,
      };
    });
    expect(closedBy(editor, reloaded, { from: 56, to: 64 })).toEqual(["a2"]);
    expect(closedBy(editor, reloaded, FIRST)).toEqual(["a1"]);
    editor.destroy();
  });

  it("印の無い注釈で、引用が一か所だけなら、従来どおり閉じる", () => {
    const editor = editorWith("前置き。" + QUOTE + "。");
    const a1 = typo("a1", 5, 13);
    // 印を付けない（未配置）。引用は本文に一か所だけ。
    expect(closedBy(editor, [a1], { from: 5, to: 13 })).toEqual(["a1"]);
    editor.destroy();
  });

  it("印の無い注釈で、同じ引用が二か所あるときは、どちらの直しでも閉じない", () => {
    const editor = editorWith(TEXT);
    const a1 = typo("a1", FIRST.from, FIRST.to);
    // 印を付けない（未配置）。引用は本文に二か所ある。
    expect(closedBy(editor, [a1], FIRST)).toEqual([]);
    expect(closedBy(editor, [a1], SECOND)).toEqual([]);
    editor.destroy();
  });
});
