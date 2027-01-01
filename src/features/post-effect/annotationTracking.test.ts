// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { seedWritableProject } from "@/test-utils/writableProject";
import { AnnotationMark } from "./AnnotationMark";
import { applyAnnotationsToEditor } from "./applyAnnotationsToEditor";
import { useAnnotationStore } from "./annotationStore";
import { applyTypoFixAndResolve } from "./typoFix";
import { deriveSceneBodySnapshot } from "@/features/editor/sceneBodySnapshot";
import type { PostEffectAnnotation } from "./types";

vi.mock("./api", () => ({
  updateAnnotationStatus: vi.fn().mockResolvedValue(undefined),
}));

function makeEditor(paragraphs: string[]): Editor {
  return new Editor({
    extensions: [StarterKit, AuthorshipMark, AnnotationMark],
    content: {
      type: "doc",
      content: paragraphs.map((text) => ({
        type: "paragraph",
        content: [{ type: "text", text }],
      })),
    },
  });
}

/** 注釈の下線が付いている文字（id ごと）。 */
function underlined(editor: Editor, id: string): string {
  let out = "";
  editor.state.doc.descendants((node) => {
    if (
      node.isText &&
      node.marks.some(
        (m) => m.type.name === "peAnnotation" && m.attrs.annotationId === id,
      )
    )
      out += node.text;
    return true;
  });
  return out;
}

/**
 * 誤字の注釈。保存位置（UTF-8 バイト）は、AI が見た平文（段落の区切りは改行 1 バイト）の位置。
 * 「会う」は 6 バイト、空白は 1 バイト。
 */
function typoAnn(
  id: string,
  found: string,
  suggestion: string,
  rangeStart: number,
  rangeEnd: number,
): PostEffectAnnotation {
  return {
    id,
    projectId: "p",
    runId: "r",
    anchorType: "scene_range",
    sceneId: "s1",
    rangeStart,
    rangeEnd,
    textSnapshot: found,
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
        found_text: found,
        found_context: "",
        suggestion,
        confidence: "high",
        llm_reason: "",
        dismiss_key: "k",
      },
    }),
    createdAt: "2025-01-01",
    updatedAt: "2025-01-01",
  } as unknown as PostEffectAnnotation;
}

/** 開いている間に注釈を追う（編集の後の位置で、適用と下線が正しく決まるか）。 */
function setAnnotations(anns: PostEffectAnnotation[]): void {
  useAnnotationStore.setState({
    annotationsByScene: new Map([["s1", anns]]),
    focusedAnnotationId: null,
  });
}

beforeEach(() => {
  seedWritableProject();
});

afterEach(() => {
  useAnnotationStore.setState({
    annotationsByScene: new Map(),
    focusedAnnotationId: null,
  });
  vi.clearAllMocks();
});

describe("annotation position tracking while the editor is open", () => {
  it("keeps the 2nd and 3rd of three identical words on the right spots after the 1st is fixed to a longer word", async () => {
    const editor = makeEditor(["会う 会う 会う"]);
    const a1 = typoAnn("a1", "会う", "会ってみる", 0, 6);
    const a2 = typoAnn("a2", "会う", "会える", 7, 13);
    const a3 = typoAnn("a3", "会う", "会える", 14, 20);
    setAnnotations([a1, a2, a3]);
    applyAnnotationsToEditor(editor, [a1, a2, a3]);
    expect(underlined(editor, "a2")).toBe("会う");
    expect(underlined(editor, "a3")).toBe("会う");

    const first = await applyTypoFixAndResolve(editor, a1);
    expect(first.applied).toBe(true);
    expect(editor.state.doc.textContent).toBe("会ってみる 会う 会う");
    // 1 つ目の修正で長さが変わったので、保存位置（7・14 バイト）は合わなくなる。
    expect(underlined(editor, "a2")).toBe("会う");
    expect(underlined(editor, "a3")).toBe("会う");

    const second = await applyTypoFixAndResolve(editor, a2);
    expect(second.applied).toBe(true);
    expect(editor.state.doc.textContent).toBe("会ってみる 会える 会う");
    expect(underlined(editor, "a3")).toBe("会う");

    const third = await applyTypoFixAndResolve(editor, a3);
    expect(third.applied).toBe(true);
    expect(editor.state.doc.textContent).toBe("会ってみる 会える 会える");
    editor.destroy();
  });

  it("still applies the right occurrence after an edit in an earlier paragraph", async () => {
    // 2 段落目の 2 つ目の「会う」が対象。保存位置は 14 バイト（前の段落の 7 バイト＋段落の 7 バイト）。
    const editor = makeEditor(["前。", "会う 会う"]);
    const a1 = typoAnn("a1", "会う", "会える", 7, 13);
    const a2 = typoAnn("a2", "会う", "会える", 14, 20);
    setAnnotations([a1, a2]);
    applyAnnotationsToEditor(editor, [a1, a2]);

    // 前の段落に字を足す（保存位置は、この 6 バイトの分だけずれる）。
    editor.chain().insertContentAt(1, "追加").run();
    expect(underlined(editor, "a2")).toBe("会う");

    const result = await applyTypoFixAndResolve(editor, a2);
    expect(result.applied).toBe(true);
    expect(editor.state.doc.textContent).toBe("追加前。会う 会える");
    editor.destroy();
  });

  it("finds the right occurrence again after undoing an earlier-paragraph edit", async () => {
    const editor = makeEditor(["前。", "会う 会う"]);
    const a1 = typoAnn("a1", "会う", "会える", 7, 13);
    const a2 = typoAnn("a2", "会う", "会える", 14, 20);
    setAnnotations([a1, a2]);
    applyAnnotationsToEditor(editor, [a1, a2]);

    editor.chain().insertContentAt(1, "追加").run();
    editor.commands.undo();
    expect(editor.state.doc.textContent).toBe("前。会う 会う");
    expect(underlined(editor, "a2")).toBe("会う");

    const result = await applyTypoFixAndResolve(editor, a2);
    expect(result.applied).toBe(true);
    expect(editor.state.doc.textContent).toBe("前。会う 会える");
    editor.destroy();
  });

  it("does not apply a tracked position whose text has changed, and underlines nothing for it", async () => {
    const editor = makeEditor(["会う 会う"]);
    const a1 = typoAnn("a1", "会う", "会える", 0, 6);
    setAnnotations([a1]);
    applyAnnotationsToEditor(editor, [a1]);
    expect(underlined(editor, "a1")).toBe("会う");

    // 追っている「会う」の文字を書き換える（位置は残るが文字が引用と一致しない）。
    editor.chain().insertContentAt({ from: 2, to: 3 }, "会").run();
    applyAnnotationsToEditor(editor, [a1]);
    expect(underlined(editor, "a1")).toBe("");

    const result = await applyTypoFixAndResolve(editor, a1);
    expect(result.applied).toBe(false);
    editor.destroy();
  });
});

describe("locate vs replaceable", () => {
  it("underlines a place that crosses a paragraph break, but refuses to apply to it", async () => {
    // 「段\n落」の一致。場所は 1 つに決まるので下線は出す。段落をまたぐので、適用は断る。
    const editor = makeEditor(["前の段", "落の後"]);
    const a = typoAnn("a", "段\n落", "段落", 6, 13);
    setAnnotations([a]);
    applyAnnotationsToEditor(editor, [a]);
    expect(underlined(editor, "a")).toBe("段落");

    const result = await applyTypoFixAndResolve(editor, a);
    expect(result.applied).toBe(false);
    expect(editor.state.doc.textContent).toBe("前の段落の後");
    editor.destroy();
  });
});

describe("隣の字・打ち消し・自動保存の往復", () => {
  it("still applies the annotation after a character is typed right after it", async () => {
    const editor = makeEditor(["会う 会う"]);
    const a1 = typoAnn("a1", "会う", "会える", 0, 6);
    setAnnotations([a1]);
    applyAnnotationsToEditor(editor, [a1]);

    editor.chain().insertContentAt(3, "字").run();
    expect(editor.state.doc.textContent).toBe("会う字 会う");

    const result = await applyTypoFixAndResolve(editor, a1);
    expect(result.applied).toBe(true);
    expect(editor.state.doc.textContent).toBe("会える字 会う");
    editor.destroy();
  });

  it("keeps the same place after an autosave and a reopen, when the quote crosses paragraphs", () => {
    const editor = makeEditor(["段", "落"]);
    const a = typoAnn("a1", "段\n落", "段落", 0, 7);
    setAnnotations([a]);
    applyAnnotationsToEditor(editor, [a]);
    expect(underlined(editor, "a1")).toBe("段落");

    // 自動保存は、下線の範囲の引用と位置を書く。
    const anchor = deriveSceneBodySnapshot(
      editor.state.doc,
      [],
    ).annotationAnchors.find((x) => x.id === "a1")!;
    expect(anchor.textSnapshot).toBe("段\n落");

    // 開き直し：保存された引用と位置で、もう一度付ける。
    const reopened = new Editor({
      extensions: [StarterKit, AuthorshipMark, AnnotationMark],
      content: editor.getJSON(),
    });
    const saved = {
      ...a,
      rangeStart: anchor.rangeStart,
      rangeEnd: anchor.rangeEnd,
      textSnapshot: anchor.textSnapshot,
    };
    applyAnnotationsToEditor(reopened, [saved]);
    expect(underlined(reopened, "a1")).toBe("段落");
    reopened.destroy();
    editor.destroy();
  });
});

describe("段落をまたぐ同じ引用が二か所ある時の開き直し", () => {
  it("reopens the second of two cross-paragraph quotes at its own place", () => {
    // 「段\n落」が二か所ある。二つ目は二段落目の「段」と三段落目の「落」。
    const editor = makeEditor(["前の段", "落の段", "落の後"]);
    const anchor = {
      id: "a2",
      rangeStart: 8,
      rangeEnd: 12,
      textSnapshot: "段\n落",
    };
    const saved = {
      ...typoAnn("a2", "段", "段落", 8, 12),
      ...anchor,
    } as PostEffectAnnotation;
    applyAnnotationsToEditor(editor, [saved]);

    const marked: number[] = [];
    editor.state.doc.descendants((node, pos) => {
      if (node.isText && node.marks.some((m) => m.type.name === "peAnnotation"))
        marked.push(pos);
      return true;
    });
    // 二段落目の「段」は PM の 8、三段落目の「落」は PM の 11（ここでは二つの文字の位置）。
    expect(marked[0]).toBe(8);
    editor.destroy();
  });

  it("reopens a cross-paragraph quote saved before the paragraph break was kept (no newline in the saved text)", () => {
    // 改行を入れる前に保存された記録は、段落の境を改行なしで持つ。その記録も開き直しで同じ場所に付く。
    const editor = makeEditor(["会う", "約束"]);
    const saved = {
      ...typoAnn("a3", "会う", "会う約束", 1, 7),
      textSnapshot: "会う約束",
    } as PostEffectAnnotation;
    applyAnnotationsToEditor(editor, [saved]);

    const marked: number[] = [];
    editor.state.doc.descendants((node, pos) => {
      if (node.isText && node.marks.some((m) => m.type.name === "peAnnotation"))
        marked.push(pos);
      return true;
    });
    expect(marked[0]).toBe(1);
    editor.destroy();
  });
});
