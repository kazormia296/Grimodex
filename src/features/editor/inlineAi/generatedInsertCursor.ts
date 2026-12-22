import type { NodeType } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";

/**
 * 生成文を本文へ順に入れていく時の位置。
 * `pos` は次の字を入れる位置で、段落の中にある。`rangeEnd` は生成文の範囲の終わり。
 * 段落を作った時は、その閉じの後ろ（pos + 1）になる。
 */
export type GeneratedInsertCursor = {
  pos: number;
  rangeEnd: number;
  /** 段落の外から入り、作った段落の中に生成文がある時 true。 */
  wrapped: boolean;
};

export function startGeneratedInsertCursor(pos: number): GeneratedInsertCursor {
  return { pos, rangeEnd: pos, wrapped: false };
}

/**
 * chunk を tr に積み、進めたカーソルを返す。pos が段落の中ならそのまま入れる。
 * 段落の外（全選択の置換で文書の末尾に入る時など）なら、先に空の段落を作り、その中に入れる。
 * 段落を作らずに入れると、ProseMirror は字の周りに段落を作り、次の位置が 1 つずれる。
 */
export function insertGeneratedChunk(
  tr: Transaction,
  cursor: GeneratedInsertCursor,
  chunk: string,
  paragraphType: NodeType,
): GeneratedInsertCursor {
  let pos = cursor.pos;
  let wrapped = cursor.wrapped;
  if (!tr.doc.resolve(pos).parent.isTextblock) {
    tr.insert(pos, paragraphType.create());
    pos += 1;
    wrapped = true;
  }
  tr.insertText(chunk, pos);
  pos += chunk.length;
  return { pos, rangeEnd: wrapped ? pos + 1 : pos, wrapped };
}
