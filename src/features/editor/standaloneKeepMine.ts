/**
 * Codex パネルの広い表示の中央 editor の「自分の版を残す」。詳細欄は本文を
 * 書かないので、詳細欄の帯で選ばれた時は中央に版を取り直させて保存させる。
 */
import {
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";

const handlers = new Map<string, () => Promise<void>>();

/** 戻り値は登録の解除。 */
export function registerStandaloneKeepMine(
  documentKey: DocumentKey,
  handler: () => Promise<void>,
): () => void {
  const encoded = encodeDocumentKey(documentKey);
  handlers.set(encoded, handler);
  return () => {
    if (handlers.get(encoded) === handler) handlers.delete(encoded);
  };
}

/** その本文を持つ中央が無ければ何もしない。 */
export async function keepMineInStandaloneEditor(
  documentKey: DocumentKey,
): Promise<void> {
  await handlers.get(encodeDocumentKey(documentKey))?.();
}
