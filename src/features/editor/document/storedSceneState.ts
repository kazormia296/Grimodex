import { getSchema } from "@tiptap/core";
import type { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { getEditorExtensions } from "@/features/editor/extensions";

let schema: Schema | null = null;

/** 開いていない場面の保存済みの本文。空か読めない時は undefined。 */
export function readStoredSceneState(content: string): EditorState | undefined {
  // 言及の node は、受け口を渡した時だけ schema に入る。
  schema ??= getSchema(getEditorExtensions({ setMentionPopup: () => {} }));
  try {
    const doc = schema.nodeFromJSON(JSON.parse(content));
    doc.check();
    return EditorState.create({ doc });
  } catch {
    return undefined;
  }
}
