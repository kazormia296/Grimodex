import type { DocumentKey } from "@/features/editor/document/documentKey";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { allowBeatDiscard } from "./unplacedBeatsStore";

/**
 * 「保存せずに閉じる」で、その場面に未保存の画面がもう無ければ、次の読込みが未配置の列を置き換えてよいと
 * 印を付ける。置き場は場面で共有するので、別の画面が未保存の間は付けない。
 */
export function allowBeatDiscardOnClose(key: DocumentKey): void {
  if (key.kind !== "tree") return;
  if (useEditorSessionStore.getState().isDocumentDirty(key)) return;
  allowBeatDiscard(key.id, true);
}
