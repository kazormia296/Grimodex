import { Schema, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import {
  insertGeneratedChunk,
  startGeneratedInsertCursor,
} from "./generatedInsertCursor";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "text*" },
    text: { group: "inline" },
  },
});
const paragraphType = schema.nodes["paragraph"]!;

const paragraph = (text: string) =>
  schema.node("paragraph", null, text ? [schema.text(text)] : []);

/** 位置 pos から chunk を順に入れ、結果の文書と最後のカーソルを返す。 */
function insertChunks(doc: ProseMirrorNode, pos: number, chunks: string[]) {
  const tr = EditorState.create({ doc, schema }).tr;
  let cursor = startGeneratedInsertCursor(pos);
  for (const chunk of chunks) {
    cursor = insertGeneratedChunk(tr, cursor, chunk, paragraphType);
  }
  return { doc: tr.doc, cursor };
}

describe("生成文の挿入の位置（insertGeneratedChunk）", () => {
  it("段落の外（文書の末尾）から入る時、続けた chunk は 1 つの段落の中に入り、範囲は段落の閉じまで", () => {
    const doc = schema.node("doc", null, [paragraph("一文目")]);
    const start = doc.content.size;
    const { doc: out, cursor } = insertChunks(doc, start, ["甲乙丙", "丁戊己"]);
    expect(out.childCount).toBe(2);
    expect(out.child(1).textContent).toBe("甲乙丙丁戊己");
    expect(cursor.wrapped).toBe(true);
    expect(out.textBetween(start, cursor.rangeEnd, "", "")).toBe(
      "甲乙丙丁戊己",
    );
    expect(cursor.rangeEnd).toBe(out.content.size);
  });

  it("段落の中から入る時は段落を作らず、範囲の終わりは入れた字の後ろ", () => {
    const doc = schema.node("doc", null, [paragraph("一文目")]);
    const { doc: out, cursor } = insertChunks(doc, 2, ["甲乙"]);
    expect(out.childCount).toBe(1);
    expect(out.textContent).toBe("一甲乙文目");
    expect(cursor.wrapped).toBe(false);
    expect(cursor.rangeEnd).toBe(4);
  });
});
