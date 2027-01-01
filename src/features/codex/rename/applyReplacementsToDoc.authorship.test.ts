// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";
import { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { getEditorExtensions } from "@/features/editor/extensions";
import { flattenDocForCodex } from "@/features/editor/codexDocFlatten";
import {
  applyReplacementsToDoc,
  type FlatSpan,
} from "./applyReplacementsToDoc";

type Source = "human" | "ai" | "unknown";

const auth = (source: Source) => [{ type: "authorship", attrs: { source } }];
const h = (text: string) => ({ type: "text", text, marks: auth("human") });
const a = (text: string) => ({ type: "text", text, marks: auth("ai") });
const u = (text: string) => ({ type: "text", text, marks: auth("unknown") });
const n = (text: string) => ({ type: "text", text });
const bold = (text: string) => ({
  type: "text",
  text,
  marks: [{ type: "bold" }],
});
const code = (text: string) => ({
  type: "text",
  text,
  marks: [{ type: "code" }],
});
const authed = (source: Source, text: string) => ({
  type: "text",
  text,
  marks: auth(source),
});
/** 全属性を持つ AI の印（属性の引き継ぎを確かめる）。 */
const aiFull = (text: string) => ({
  type: "text",
  text,
  marks: [
    {
      type: "authorship",
      attrs: {
        source: "ai",
        timestamp: "2026-12-31T00:00:00Z",
        model: "model-x",
        chatMessageId: "msg-1",
        traceId: "trace-1",
        toolName: "tool-1",
        toolVersion: "v1",
        manualOverride: false,
        originalLength: 3,
      },
    },
  ],
});
const para = (...content: object[]) => ({
  type: "doc",
  content: [{ type: "paragraph", content }],
});

function editorWith(content: object): Editor {
  const editor = new Editor({
    extensions: getEditorExtensions({ setMentionPopup: vi.fn() }),
  });
  editor.commands.setContent(content);
  return editor;
}

function spansOf(doc: ProseMirrorNode, needle: string): FlatSpan[] {
  const { text } = flattenDocForCodex(doc);
  const spans: FlatSpan[] = [];
  let i = text.indexOf(needle);
  while (i !== -1) {
    spans.push({ from: i, to: i + needle.length });
    i = text.indexOf(needle, i + needle.length);
  }
  return spans;
}

interface Char {
  ch: string;
  source: string | null;
  bold: boolean;
  code: boolean;
  /** 作者の印の全属性（印が無ければ null）。 */
  mark: Record<string, unknown> | null;
}

/** 文字ごとの、作者の印・太字・code。 */
function charsOf(doc: ProseMirrorNode): Char[] {
  const out: Char[] = [];
  doc.descendants((node) => {
    if (!node.isText) return true;
    const mark = node.marks.find((m) => m.type.name === "authorship");
    const has = (name: string) => node.marks.some((m) => m.type.name === name);
    for (const ch of node.text ?? "") {
      out.push({
        ch,
        source: mark ? String(mark.attrs.source) : null,
        bold: has("bold"),
        code: has("code"),
        mark: mark ? { ...mark.attrs } : null,
      });
    }
    return false;
  });
  return out;
}

interface Outcome {
  chars: Char[];
  text: string;
  applied: number;
}

/** 改名し、結果の本文が schema に合うこと（doc.check）を必ず確かめる。 */
function rename(content: object, oldName: string, newName: string): Outcome {
  const editor = editorWith(content);
  const doc = editor.state.doc;
  const res = applyReplacementsToDoc(doc, spansOf(doc, oldName), newName);
  expect(() => res.doc.check()).not.toThrow();
  const outcome: Outcome = {
    chars: charsOf(res.doc),
    text: flattenDocForCodex(res.doc).text,
    applied: res.applied,
  };
  editor.destroy();
  return outcome;
}

describe("改名で置き換えた文字の作者の印（覆う範囲の出どころで決める）", () => {
  it("覆う範囲に AI が 1 字でもあれば、新しい名前の全体が AI", () => {
    const r = rename(para(h("アキ"), a("ラ"), n("は")), "アキラ", "アキト");
    expect(r.applied).toBe(1);
    expect(r.text).toBe("アキトは");
    expect(r.chars.map((c) => c.source)).toEqual(["ai", "ai", "ai", null]);
  });

  it("AI が無く不明があれば、新しい名前の全体が不明", () => {
    const r = rename(para(h("アキ"), u("ラ"), n("は")), "アキラ", "アキト");
    expect(r.applied).toBe(1);
    expect(r.text).toBe("アキトは");
    expect(r.chars.map((c) => c.source)).toEqual([
      "unknown",
      "unknown",
      "unknown",
      null,
    ]);
  });

  it("どちらも無く人だけなら、新しい名前の全体が人", () => {
    const r = rename(para(h("アキ"), h("ラ"), n("は")), "アキラ", "アキト");
    expect(r.applied).toBe(1);
    expect(r.text).toBe("アキトは");
    expect(r.chars.map((c) => c.source)).toEqual([
      "human",
      "human",
      "human",
      null,
    ]);
  });

  it("1 文字目が人でも、後ろに AI があれば AI（1 文字目だけで決めない）", () => {
    const r = rename(para(h("ア"), a("キラ")), "アキラ", "アキト");
    expect(r.applied).toBe(1);
    expect(r.chars.map((c) => c.source)).toEqual(["ai", "ai", "ai"]);
  });

  it("覆う範囲に作者の印が無ければ、新しい名前に作者の印を足さない", () => {
    const r = rename(para(n("アキラは")), "アキラ", "アキト");
    expect(r.applied).toBe(1);
    expect(r.text).toBe("アキトは");
    expect(r.chars.map((c) => c.source)).toEqual([null, null, null, null]);
  });

  it("覆う範囲の外の隣の印は、新しい名前に移らない", () => {
    const r = rename(para(a("前"), h("アキラ"), a("後")), "アキラ", "アキト");
    expect(r.applied).toBe(1);
    expect(r.text).toBe("前アキト後");
    expect(r.chars.map((c) => c.source)).toEqual([
      "ai",
      "human",
      "human",
      "human",
      "ai",
    ]);
  });

  it("AI の印の全属性（model・chatMessageId など）は、新しい名前にそのまま移る", () => {
    const r = rename(para(aiFull("アキラ")), "アキラ", "アキト");
    expect(r.applied).toBe(1);
    expect(r.chars[0]?.mark).toEqual({
      source: "ai",
      timestamp: "2026-12-31T00:00:00Z",
      model: "model-x",
      chatMessageId: "msg-1",
      traceId: "trace-1",
      toolName: "tool-1",
      toolVersion: "v1",
      manualOverride: false,
      originalLength: 3,
    });
    expect(r.chars.every((c) => c.mark?.model === "model-x")).toBe(true);
  });

  it("出どころ以外の書式は、置換位置の 1 文字目のまま（太字は 1 文字目が太字なら太字）", () => {
    const boldFirst = rename(para(bold("ア"), a("キラ")), "アキラ", "アキト");
    expect(boldFirst.chars.map((c) => c.bold)).toEqual([true, true, true]);
    expect(boldFirst.chars.map((c) => c.source)).toEqual(["ai", "ai", "ai"]);

    const plainFirst = rename(para(n("ア"), bold("キラ")), "アキラ", "アキト");
    expect(plainFirst.chars.map((c) => c.bold)).toEqual([false, false, false]);
  });
});

describe("同居できない書式（inline code）と作者の印", () => {
  // code が名前の先頭・途中・末尾のどこにあるか × 作者の印の出どころ。
  // 組み合わせの全部で、結果の本文は schema に合い（doc.check）、名前は作者の印だけを持つ。
  const positions = [
    { where: "先頭", codeAt: 0 },
    { where: "途中", codeAt: 1 },
    { where: "末尾", codeAt: 2 },
  ] as const;
  const sources = ["ai", "unknown", "human"] as const;

  for (const { where, codeAt } of positions) {
    for (const src of sources) {
      it(`code が${where}・印が ${src} の時、改名後の本文は schema に合い、名前は作者の印だけを持つ`, () => {
        const chars = ["ア", "キ", "ラ"].map((ch, i) =>
          i === codeAt ? code(ch) : authed(src, ch),
        );
        const r = rename(para(...chars), "アキラ", "アキト");
        expect(r.applied).toBe(1);
        expect(r.text).toBe("アキト");
        expect(r.chars.map((c) => c.code)).toEqual([false, false, false]);
        expect(r.chars.map((c) => c.source)).toEqual([src, src, src]);
      });
    }
  }

  it("範囲の全部が code で作者の印が無ければ、名前の code はそのまま残す", () => {
    const r = rename(para(code("アキラ")), "アキラ", "アキト");
    expect(r.applied).toBe(1);
    expect(r.text).toBe("アキト");
    expect(r.chars.map((c) => c.code)).toEqual([true, true, true]);
    expect(r.chars.map((c) => c.source)).toEqual([null, null, null]);
  });

  it("範囲の外の code は変えない（外側の文字の書式は動かさない）", () => {
    const r = rename(
      para(code("前"), a("アキラ"), code("後")),
      "アキラ",
      "アキト",
    );
    expect(r.applied).toBe(1);
    expect(r.text).toBe("前アキト後");
    expect(r.chars.map((c) => c.code)).toEqual([
      true,
      false,
      false,
      false,
      true,
    ]);
    expect(r.chars.map((c) => c.source)).toEqual([
      null,
      "ai",
      "ai",
      "ai",
      null,
    ]);
  });

  it("先頭が code で、残りに作者の印が無ければ、名前の code は残す（作者の印は付けない）", () => {
    const r = rename(para(code("ア"), n("キラ")), "アキラ", "アキト");
    expect(r.applied).toBe(1);
    expect(r.text).toBe("アキト");
    expect(r.chars.map((c) => c.code)).toEqual([true, true, true]);
    expect(r.chars.map((c) => c.source)).toEqual([null, null, null]);
  });

  it("code の続きが名前の境界をまたぐ時も、外の code は残し、名前からは外す", () => {
    const r = rename(para(code("前ア"), a("キラ")), "アキラ", "アキト");
    expect(r.applied).toBe(1);
    expect(r.text).toBe("前アキト");
    expect(r.chars.map((c) => c.code)).toEqual([true, false, false, false]);
    expect(r.chars.map((c) => c.source)).toEqual([null, "ai", "ai", "ai"]);
  });
});
