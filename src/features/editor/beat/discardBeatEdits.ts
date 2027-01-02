import {
  documentIdFromKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { discardBeatEdits } from "./unplacedBeatLoad";

/**
 * 「保存せずに閉じる」で、その場面に未保存の画面がもう無ければ、未配置の列の編集も捨てる。置き場は場面で
 * 共有するので、別の画面が未保存の間は捨てない。
 */
export function discardBeatEditsOnClose(key: DocumentKey): void {
  if (key.kind !== "tree") return;
  if (useEditorSessionStore.getState().isDocumentDirty(key)) return;
  discardBeatEdits(documentIdFromKey(key));
}
