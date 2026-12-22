import type { Editor } from "@tiptap/core";
import { isReorderActiveInEditor } from "../reorder/ReorderInteractionExtension";
import { sameDocumentEditors } from "./editorDocumentRegistry";

/**
 * 同じ本文を映す画面（分割の相手を含む）のどれかで、並べ替えが途中なら true。
 * 生成・提案の判定はこの関数を通す（自分の画面だけを見ると、相手の並べ替えを取り逃がす）。
 */
export function isReorderActiveInSameDocument(editor: Editor): boolean {
  return sameDocumentEditors(editor).some((ed) => isReorderActiveInEditor(ed));
}
