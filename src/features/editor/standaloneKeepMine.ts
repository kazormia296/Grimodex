/**
 * 詳細欄が本文を書かない間の「自分の版を残す」。本文を持つ中央の editor（Codex
 * パネルの広い表示と、Codex のタブ）が登録し、詳細欄の帯で選ばれた時は中央に版を
 * 取り直させて保存させる。同じ本文を持つ面が複数あれば、最後に登録した面に届き、
 * その面が外れたら残る面に戻る。
 */
import {
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";

const handlers = new Map<string, (() => Promise<void>)[]>();

/** 戻り値は登録の解除。 */
export function registerStandaloneKeepMine(
  documentKey: DocumentKey,
  handler: () => Promise<void>,
): () => void {
  const encoded = encodeDocumentKey(documentKey);
  handlers.set(encoded, [...(handlers.get(encoded) ?? []), handler]);
  return () => {
    const left = (handlers.get(encoded) ?? []).filter((it) => it !== handler);
    if (left.length > 0) handlers.set(encoded, left);
    else handlers.delete(encoded);
  };
}

/** その本文を持つ中央が無ければ何もしない。 */
export async function keepMineInStandaloneEditor(
  documentKey: DocumentKey,
): Promise<void> {
  await handlers.get(encodeDocumentKey(documentKey))?.at(-1)?.();
}
