/**
 * 詳細欄が本文を書かない間の「自分の版を残す」。本文を持つ中央の editor（Codex
 * パネルの広い表示と、Codex のタブ）が登録し、詳細欄の帯で選ばれた時は中央に版を
 * 取り直させて保存させる。広い表示の中央があればそちらに、無ければタブに届く。
 * 同じ種類の面が複数あれば、最後に登録した面に届き、その面が外れたら残る面に戻る。
 */
import {
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";

interface Face {
  handler: () => Promise<void>;
  wide: boolean;
}

const faces = new Map<string, Face[]>();

/** 戻り値は登録の解除。 */
export function registerStandaloneKeepMine(
  documentKey: DocumentKey,
  handler: () => Promise<void>,
  wide = false,
): () => void {
  const encoded = encodeDocumentKey(documentKey);
  const face = { handler, wide };
  faces.set(encoded, [...(faces.get(encoded) ?? []), face]);
  return () => {
    const left = (faces.get(encoded) ?? []).filter((it) => it !== face);
    if (left.length > 0) faces.set(encoded, left);
    else faces.delete(encoded);
  };
}

/** その本文を持つ中央が無ければ何もしない。 */
export async function keepMineInStandaloneEditor(
  documentKey: DocumentKey,
): Promise<void> {
  const all = faces.get(encodeDocumentKey(documentKey));
  await (all?.filter((it) => it.wide).at(-1) ?? all?.at(-1))?.handler();
}
