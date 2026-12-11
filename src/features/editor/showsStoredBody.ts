import { isNodeEmpty, type Editor } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";

import { blankIfEmptyDoc } from "./document/blankIfEmptyDoc";
import { readStoredBody } from "./document/readStoredBody";

/** 表示が、保存先の本文を読み込んだものと同じか。比べられない時は違うとする。 */
export function showsStoredBody(
  editor: Editor,
  raw: string | null | undefined,
  shown?: Node,
): boolean {
  try {
    const content = blankIfEmptyDoc(readStoredBody(raw));
    if (content === "") return shown ? isNodeEmpty(shown) : editor.isEmpty;
    return editor.schema.nodeFromJSON(content).eq(shown ?? editor.state.doc);
  } catch {
    return false;
  }
}
