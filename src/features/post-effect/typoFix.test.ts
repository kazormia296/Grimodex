// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import { SceneBeatNode } from "@/features/editor/SceneBeatNode";
import { markSpansOf, removeAnnotationMarks } from "./annotationSpans";
import { collectTypoAnnotationsResolvedByFix } from "./autoResolveOnLintFix";
import {
  allAnnotationOccurrences,
  resolveAnnotationRange,
} from "./resolveAnnotationRange";
import StarterKit from "@tiptap/starter-kit";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { AnnotationMark } from "./AnnotationMark";
import { applyAnnotationsToEditor } from "./applyAnnotationsToEditor";
import { useAnnotationStore } from "./annotationStore";
import { applyTypoFixAndResolve } from "./typoFix";
import type { PostEffectAnnotation } from "./types";
import { seedWritableProject } from "@/test-utils/writableProject";

vi.mock("./api", () => ({
  updateAnnotationStatus: vi.fn().mockResolvedValue(undefined),
}));

function makeEditor(text: string): Editor {
  const editor = new Editor({
    extensions: [StarterKit, AuthorshipMark, AnnotationMark],
    content: {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    },
  });
  return editor;
}

function ann(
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

afterEach(() => {
  useAnnotationStore.setState({
    annotationsByScene: new Map(),
    focusedAnnotationId: null,
  });
  vi.clearAllMocks();
});

const quote = "会う";
const block = (text: string, type = "paragraph"): JSONContent => ({
  type,
  content: text ? [{ type: "text", text }] : [],
});
const beat = (text = quote) => block(text, "sceneBeat");
const issue = (category: PostEffectAnnotation["category"], from = 99) => ({
  ...ann("a1", quote, "合う", from, from + quote.length),
  category,
});

function scene(...content: JSONContent[]) {
  const editor = new Editor({
    extensions: [StarterKit, AuthorshipMark, AnnotationMark, SceneBeatNode],
    content: { type: "doc", content },
  });
  const spans = () => markSpansOf(editor.state.doc, "a1");
  const apply = (a: PostEffectAnnotation) => {
    applyAnnotationsToEditor(editor, [a]);
    return spans();
  };
  return { editor, apply, spans };
}

const first = { from: 1, to: 3 };
const second = { from: 5, to: 7 };

it.each([
  ["整合", "consistency_anchor"],
  ["場面内の矛盾", "consistency_anchor"],
  ["レビュー", "review"],
  ["意図のずれ", "intent_anchor"],
  ["時系列", "timeline_anchor"],
  ["影響", "impact_review_anchor"],
] as const)("従来の下線：%s はビートも数える", (_, category) => {
  for (const content of [
    [beat(), block(quote)],
    [block(quote), beat()],
  ]) {
    const { editor, apply } = scene(...content);
    expect(apply(issue(category))).toEqual([]);
    expect(apply(issue(category, 1))).toEqual([first]);
    editor.destroy();
  }
  const { editor, apply } = scene(block("別語"), beat());
  expect(apply(issue(category))).toEqual([second]);
  editor.destroy();
});

describe.each(["typo_anchor", "pseudo_comment"] as const)(
  "読者の下線：%s",
  (category) => {
    beforeEach(() => {
      seedWritableProject();
    });

    it.each([true, false])(
      "同じ語は本文だけに付く（ビートが先=%s）",
      async (before) => {
        const { editor, apply } = before
          ? scene(beat(), block(quote))
          : scene(block(quote), beat());
        const a = issue(category);
        expect(apply(a)).toEqual([before ? second : first]);
        if (category === "typo_anchor") {
          expect((await applyTypoFixAndResolve(editor, a)).applied).toBe(true);
          expect(editor.state.doc.child(before ? 0 : 1).textContent).toBe(
            quote,
          );
          expect(editor.state.doc.child(before ? 1 : 0).textContent).toBe(
            "合う",
          );
        }
        editor.destroy();
      },
    );

    it("本文から消えた語はビートに移さない", async () => {
      const { editor, apply } = scene(block("別語"), beat());
      const a = issue(category, 1);
      expect(apply(a)).toEqual([]);
      expect((await applyTypoFixAndResolve(editor, a)).applied).toBe(false);
      editor.destroy();
    });

    it.each(["", "メモ"])(
      "ビート（%s）をまたいで探さず、短い印も広げない",
      (memo) => {
        const { editor, apply } = scene(block("会"), beat(memo), block("う"));
        const a = {
          ...issue(category, 1),
          rangeEnd: 7 + memo.length,
          textSnapshot: "会\nう",
        };
        expect(apply(a)).toEqual([]);
        editor.commands.setTextSelection({ from: 1, to: 2 });
        editor.commands.setMark("peAnnotation", {
          annotationId: a.id,
          category,
        });
        expect(apply(a)).toEqual([{ from: 1, to: 2 }]);
        editor.destroy();
      },
    );

    it("初回だけは保存位置が偶然ビートに当たっても本文を優先する", () => {
      const { editor, apply } = scene(beat("go"), block("go"));
      const a = { ...ann("a1", "go", "do", 1, 3), category };
      expect(apply(a)).toEqual([second]);
      const tr = editor.state.tr;
      removeAnnotationMarks(tr, "a1");
      editor.view.dispatch(tr);
      expect(apply(a)).toEqual([]);
      expect(apply({ ...a, rangeStart: 5, rangeEnd: 7 })).toEqual([second]);
      editor.destroy();
    });

    it("日本語の文書位置 [1,3] はビートに残る", () => {
      const { editor, apply } = scene(beat(), block(quote));
      expect(apply(issue(category, 1))).toEqual([first]);
      editor.destroy();
    });

    it("日本語の指摘は無視して元に戻してもビートに残る", async () => {
      const { editor, spans } = scene(beat(), block(quote));
      const a = issue(category, 1);
      editor.commands.setTextSelection(first);
      editor.commands.setMark("peAnnotation", { annotationId: a.id, category });
      const sync = () => {
        const list = useAnnotationStore
          .getState()
          .annotationsByScene.get("s1")!;
        applyAnnotationsToEditor(editor, list);
        return spans();
      };
      const store = useAnnotationStore.getState();
      store.setAnnotations("s1", [a]);
      expect(sync()).toEqual([first]);
      store.updateAnnotationStatus(a.id, "dismissed");
      expect(sync()).toEqual([]);
      store.updateAnnotationStatus(a.id, "open");
      expect(sync()).toEqual([first]);
      if (category === "typo_anchor") {
        expect((await applyTypoFixAndResolve(editor, a)).applied).toBe(true);
        expect(editor.state.doc.textContent).toBe("合う会う");
      }
      editor.destroy();
    });

    it("古い保存位置だけが一致するビートは付け直しでも残す", () => {
      const { editor, apply } = scene(beat(), block("別語"));
      const a = issue(category, 1);
      expect(apply(a)).toEqual([first]);
      const tr = editor.state.tr;
      removeAnnotationMarks(tr, a.id);
      editor.view.dispatch(tr);
      expect(apply(a)).toEqual([first]);
      editor.destroy();
    });

    it.each([1, 2])(
      "ビートに残る%d字の印を動かさず、直し・閉じる操作を保つ",
      async (length) => {
        const { editor, apply, spans } = scene(beat(), block(quote));
        const a = issue(category, 5);
        editor.commands.setTextSelection({ from: 1, to: 1 + length });
        editor.commands.setMark("peAnnotation", {
          annotationId: a.id,
          category,
        });
        expect(apply(a)).toEqual([first]);
        if (category === "typo_anchor") {
          useAnnotationStore.getState().setAnnotations("s1", [a]);
          expect(
            collectTypoAnnotationsResolvedByFix(
              "s1",
              editor.state.doc,
              2,
              3,
              "合う",
            ),
          ).toEqual([a.id]);
          expect((await applyTypoFixAndResolve(editor, a)).applied).toBe(true);
          expect(editor.state.doc.textContent).toBe("合う会う");
        } else {
          apply({ ...a, status: "resolved" });
        }
        expect(spans()).toEqual([]);
        editor.destroy();
      },
    );
  },
);

it("短い本文の印はビート末尾とつながる候補を数えずに閉じて直せる", async () => {
  seedWritableProject();
  const { editor } = scene(beat("あ"), block("ああ"));
  const a = ann("a1", "ああ", "あ", 99, 101);
  editor.commands.setTextSelection({ from: 4, to: 5 });
  editor.commands.setMark("peAnnotation", {
    annotationId: a.id,
    category: a.category,
  });
  useAnnotationStore.getState().setAnnotations("s1", [a]);
  expect(
    collectTypoAnnotationsResolvedByFix("s1", editor.state.doc, 5, 6, "あ"),
  ).toEqual([a.id]);
  expect(await applyTypoFixAndResolve(editor, a)).toEqual({
    applied: true,
    range: { from: 4, to: 6 },
  });
  expect(editor.state.doc.child(0).textContent).toBe("あ");
  editor.destroy();
});

it("印のない誤字の自動解決は本文の一致だけを数え、古い保存位置は尊重する", () => {
  const { editor } = scene(beat(), block(quote));
  const ids = (from: number, pos: number) => {
    useAnnotationStore
      .getState()
      .setAnnotations("s1", [issue("typo_anchor", from)]);
    return collectTypoAnnotationsResolvedByFix(
      "s1",
      editor.state.doc,
      pos,
      pos + 2,
      "合う",
    );
  };
  expect(ids(0, 5)).toEqual(["a1"]);
  expect(ids(0, 1)).toEqual([]);
  expect(ids(1, 5)).toEqual([]);
  expect(ids(1, 1)).toEqual([]);
  editor.destroy();
});

it("ビートを除く指定は保存位置と探索の両方に効き、省略時は従来通り", () => {
  const { editor } = scene(beat(), block(quote));
  const { doc } = editor.state;
  const a = issue("typo_anchor", 1);
  expect(resolveAnnotationRange(doc, a)).toEqual(first);
  expect(resolveAnnotationRange(doc, a, true)).toEqual(second);
  expect(allAnnotationOccurrences(doc, quote, true)).toEqual([second]);
  editor.destroy();
});

describe("applyTypoFixAndResolve", () => {
  beforeEach(() => {
    seedWritableProject();
  });

  it("replaces text and marks annotation as resolved", async () => {
    const editor = makeEditor("シュミレーションを実行");
    // 範囲は文書の印から読むので、先に印を付ける（シーン読み込みと同じ経路）。
    applyAnnotationsToEditor(editor, [
      ann("a1", "シュミレーション", "シミュレーション", 0, 8),
    ]);
    useAnnotationStore
      .getState()
      .setAnnotations("s1", [
        ann("a1", "シュミレーション", "シミュレーション", 0, 8),
      ]);

    const result = await applyTypoFixAndResolve(
      editor,
      ann("a1", "シュミレーション", "シミュレーション", 0, 8),
    );

    expect(result.applied).toBe(true);
    expect(editor.getText()).toBe("シミュレーションを実行");
    const stored = useAnnotationStore.getState().annotationsByScene.get("s1");
    expect(stored?.find((a) => a.id === "a1")?.status).toBe("resolved");
    editor.destroy();
  });

  it("置換テキストに source='ai' の authorship mark を付与する", async () => {
    const editor = makeEditor("シュミレーションを実行");
    applyAnnotationsToEditor(editor, [
      ann("a1", "シュミレーション", "シミュレーション", 0, 8),
    ]);
    useAnnotationStore
      .getState()
      .setAnnotations("s1", [
        ann("a1", "シュミレーション", "シミュレーション", 0, 8),
      ]);

    const result = await applyTypoFixAndResolve(
      editor,
      ann("a1", "シュミレーション", "シミュレーション", 0, 8),
    );
    expect(result.applied).toBe(true);

    let aiMark: { attrs: Record<string, unknown> } | null = null;
    editor.state.doc.descendants((node) => {
      if (node.isText) {
        const m = node.marks.find(
          (mk) => mk.type.name === "authorship" && mk.attrs.source === "ai",
        );
        if (m) aiMark = m as unknown as { attrs: Record<string, unknown> };
      }
    });
    expect(aiMark).not.toBeNull();
    expect(aiMark!.attrs.source).toBe("ai");
    editor.destroy();
  });

  it("returns applied=false when textSnapshot cannot be located", async () => {
    const editor = makeEditor("別の本文");
    const result = await applyTypoFixAndResolve(
      editor,
      ann("a1", "シュミレーション", "シミュレーション", 0, 8),
    );
    expect(result.applied).toBe(false);
    expect(editor.getText()).toBe("別の本文");
    editor.destroy();
  });

  it("returns applied=false when suggestion is empty", async () => {
    const editor = makeEditor("シュミレーション");
    const result = await applyTypoFixAndResolve(
      editor,
      ann("a1", "シュミレーション", "", 0, 8),
    );
    expect(result.applied).toBe(false);
    editor.destroy();
  });

  it("returns applied=false for non-typo annotation", async () => {
    const editor = makeEditor("シュミレーション");
    const consistencyAnn = {
      ...ann("a1", "シュミレーション", "シミュレーション", 0, 8),
      category: "consistency_anchor",
      metadata: JSON.stringify({
        codex_ref: { entry_id: "e", dismiss_key: "k" },
      }),
    } as unknown as PostEffectAnnotation;
    const result = await applyTypoFixAndResolve(editor, consistencyAnn);
    expect(result.applied).toBe(false);
    editor.destroy();
  });

  it("returns applied=false when editor is null", async () => {
    const result = await applyTypoFixAndResolve(
      null,
      ann("a1", "シュミレーション", "シミュレーション", 0, 8),
    );
    expect(result.applied).toBe(false);
  });
});
