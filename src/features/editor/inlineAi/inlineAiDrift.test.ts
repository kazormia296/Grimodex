import { Schema, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { markDriftedInlineAiText } from "./inlineAiDrift";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "text*" },
    text: { group: "inline" },
  },
  marks: {
    authorship: {
      attrs: {
        source: {},
        model: { default: null },
        traceId: { default: null },
      },
    },
  },
});
const authorship = schema.marks["authorship"]!;

/** 段落。each は [字, 帰属の source]。source が null なら印は無い。 */
function paragraph(...runs: Array<[string, string | null]>) {
  return schema.node(
    "paragraph",
    null,
    runs.map(([text, source]) =>
      schema.text(text, source === null ? [] : [authorship.create({ source })]),
    ),
  );
}

/** 本文の字を順に、その字の帰属の source（印が無ければ null）で並べる。 */
function charSources(doc: ProseMirrorNode) {
  const out: Array<{ char: string; source: string | null }> = [];
  doc.descendants((node) => {
    if (!node.isText) return;
    const mark = node.marks.find((m) => m.type === authorship);
    for (const char of node.text!) {
      out.push({ char, source: (mark?.attrs.source as string) ?? null });
    }
  });
  return out;
}

const sourcesOf = (doc: ProseMirrorNode, char: string) =>
  charSources(doc)
    .filter((c) => c.char === char)
    .map((c) => c.source);

describe("範囲が本文と一致しない時の帰属の印（markDriftedInlineAiText）", () => {
  it("範囲の始まりが段落の外（文書の末尾）でも、範囲の中の生成文の字に不明の印を付け、前の段落は変えない", () => {
    // 同じ文が前の段落にもあるので一意に見つからない。範囲は後ろの段落（段落の外から始まる）。
    const doc = schema.node("doc", null, [
      paragraph(["甲乙丙", null]),
      paragraph(["甲乙丙", null]),
    ]);
    const tr = EditorState.create({ doc, schema }).tr;
    markDriftedInlineAiText(tr, {
      generatedText: "甲乙丙",
      staleRange: { from: doc.firstChild!.nodeSize, to: doc.content.size },
      model: "test-model",
      traceId: null,
    });
    expect(sourcesOf(tr.doc, "甲")).toEqual([null, "unknown"]);
    expect(sourcesOf(tr.doc, "丙")).toEqual([null, "unknown"]);
  });

  it("一意に見つけられない時、不明の印は生成文の字だけに付き、範囲の中の生成文でない字や範囲の外の人の字には付かない", () => {
    // 本文: 人 甲 乙 丙 人。古い範囲は 甲乙丙。生成文は 甲乙丁（丁は本文に無い）。
    const doc = schema.node("doc", null, [paragraph(["人甲乙丙人", null])]);
    const tr = EditorState.create({ doc, schema }).tr;
    markDriftedInlineAiText(tr, {
      generatedText: "甲乙丁",
      staleRange: { from: 2, to: 5 },
      model: "test-model",
      traceId: null,
    });
    expect(sourcesOf(tr.doc, "人")).toEqual([null, null]);
    expect(sourcesOf(tr.doc, "甲")).toEqual(["unknown"]);
    expect(sourcesOf(tr.doc, "乙")).toEqual(["unknown"]);
    expect(sourcesOf(tr.doc, "丙")).toEqual([null]);
  });

  it("生成文の字の間に画面の外からの字が入っても、生成文の字は順に拾って不明の印を付ける", () => {
    // 本文: 甲 外 乙 丙（生成文は 甲乙丙。古い範囲は 甲外乙 の 3 字）
    const doc = schema.node("doc", null, [paragraph(["甲外乙丙", null])]);
    const tr = EditorState.create({ doc, schema }).tr;
    markDriftedInlineAiText(tr, {
      generatedText: "甲乙丙",
      staleRange: { from: 1, to: 4 },
      model: "test-model",
      traceId: null,
    });
    expect(sourcesOf(tr.doc, "甲")).toEqual(["unknown"]);
    expect(sourcesOf(tr.doc, "外")).toEqual([null]);
    expect(sourcesOf(tr.doc, "乙")).toEqual(["unknown"]);
    expect(sourcesOf(tr.doc, "丙")).toEqual(["unknown"]);
  });

  it("不明の印は、既にある印（人の文の印）を置き換えない", () => {
    const doc = schema.node("doc", null, [
      paragraph(["甲", "human"], ["乙丙", null]),
    ]);
    const tr = EditorState.create({ doc, schema }).tr;
    markDriftedInlineAiText(tr, {
      generatedText: "甲乙丁",
      staleRange: { from: 1, to: 4 },
      model: "test-model",
      traceId: null,
    });
    expect(sourcesOf(tr.doc, "甲")).toEqual(["human"]);
    expect(sourcesOf(tr.doc, "乙")).toEqual(["unknown"]);
  });

  it("一意に見つけた生成文には AI の印を付ける（印の無い字だけ）", () => {
    const doc = schema.node("doc", null, [
      paragraph(["一文目", null], ["甲乙丙", null]),
    ]);
    const tr = EditorState.create({ doc, schema }).tr;
    markDriftedInlineAiText(tr, {
      generatedText: "甲乙丙",
      staleRange: { from: 1, to: 4 },
      model: "test-model",
      traceId: null,
    });
    expect(sourcesOf(tr.doc, "甲")).toEqual(["ai"]);
    expect(sourcesOf(tr.doc, "一")).toEqual([null]);
  });

  it("一意に見つけた生成文に既にある印（人の文の印）があれば、その印を置き換えない", () => {
    const doc = schema.node("doc", null, [
      paragraph(["二文目", "human"], ["甲乙丙", null]),
    ]);
    const tr = EditorState.create({ doc, schema }).tr;
    markDriftedInlineAiText(tr, {
      generatedText: "二文目",
      staleRange: { from: 1, to: 4 },
      model: "test-model",
      traceId: null,
    });
    expect(sourcesOf(tr.doc, "二")).toEqual(["human"]);
    expect(sourcesOf(tr.doc, "甲")).toEqual([null]);
  });
});

describe("字の単位で印を付け、サロゲート対を割らない（markDriftedInlineAiText）", () => {
  it("生成文の字と同じ上位サロゲートを持つ画面外の字が隣にあっても、字の単位で不明の印を付け、対を割らない", () => {
    // 段落 1 の 😁 と 😀 は上位サロゲートが同じ。生成文 😀 は段落 2 にもあるので一意に見つからない。
    const doc = schema.node("doc", null, [
      paragraph(["😁😀", null]),
      paragraph(["😀", null]),
    ]);
    const tr = EditorState.create({ doc, schema }).tr;
    expect(
      markDriftedInlineAiText(tr, {
        generatedText: "😀",
        staleRange: { from: 1, to: 5 },
        model: "test-model",
        traceId: null,
      }),
    ).toBe(true);
    const runs: Array<{ text: string; source: string | null }> = [];
    tr.doc.child(0).forEach((node) => {
      const mark = node.marks.find((m) => m.type === authorship);
      runs.push({
        text: node.text!,
        source: (mark?.attrs.source as string | undefined) ?? null,
      });
    });
    expect(runs).toEqual([
      { text: "😁", source: null },
      { text: "😀", source: "unknown" },
    ]);
    expect(tr.doc.child(1).firstChild?.marks ?? []).toEqual([]);
  });
});
