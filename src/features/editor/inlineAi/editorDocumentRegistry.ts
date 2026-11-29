import type { Editor } from "@tiptap/core";
import type { EncodedDocumentKey } from "../document/documentKey";

const editorDocuments = new WeakMap<Editor, () => EncodedDocumentKey | null>();

export function registerEditorDocument(
  editor: Editor,
  getDocumentKey: () => EncodedDocumentKey | null,
): () => void {
  editorDocuments.set(editor, getDocumentKey);
  return () => {
    if (editorDocuments.get(editor) === getDocumentKey) {
      editorDocuments.delete(editor);
    }
  };
}

export function getEditorDocumentKey(
  editor: Editor | null | undefined,
): EncodedDocumentKey | null {
  return editor ? (editorDocuments.get(editor)?.() ?? null) : null;
}
