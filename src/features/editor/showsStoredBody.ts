import type { Editor } from "@tiptap/core";

import { blankIfEmptyDoc } from "./document/blankIfEmptyDoc";
import { readStoredBody } from "./document/readStoredBody";
import type { EditorDocumentIdentity } from "./document/types";

/** 表示が、保存先の本文を読み込んだものと同じか。比べられない時は違うとする。 */
export function showsStoredBody(
  editor: Editor,
  raw: string | null | undefined,
  kind: EditorDocumentIdentity["kind"],
): boolean {
  try {
    const content = blankIfEmptyDoc(readStoredBody(raw, kind));
    if (content === "") return editor.isEmpty;
    return editor.schema.nodeFromJSON(content).eq(editor.state.doc);
  } catch {
    return false;
  }
}
