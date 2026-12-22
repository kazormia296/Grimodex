/**
 * 詳細欄が本文を書かない間の「自分の版を残す」。本文を持つ中央の editor（Codex
 * パネルの広い表示と、Codex のタブ）が登録し、詳細欄の帯で選ばれた時は中央に版を
 * 取り直させて保存させる。届くのは 1 面：未保存の面があればその中から、無ければ
 * 全部の面から選ぶ。どちらの場合も広い表示の中央を優先し、同じ種類の面が複数あれば
 * 最後に登録した面。打っていない面に届くと、打った面は古い版のまま取り残される。
 */
import {
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";

interface Face {
  /** true は中央で本文の選択が必要なことを示す。 */
  handler: (draftOnly?: true) => Promise<boolean | void>;
  wide: boolean;
  unsaved: () => boolean;
}

const faces = new Map<string, Face[]>();

/** `unsaved` は呼ぶ時点の状態を返すこと。戻り値は登録の解除。 */
export function registerStandaloneKeepMine(
  documentKey: DocumentKey,
  handler: Face["handler"],
  wide = false,
  unsaved: () => boolean = () => false,
): () => void {
  const encoded = encodeDocumentKey(documentKey);
  const face = { handler, wide, unsaved };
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
  draftOnly?: boolean,
): Promise<boolean | void> {
  const all = faces.get(encodeDocumentKey(documentKey)) ?? [];
  const dirty = all.filter((it) => it.unsaved());
  const pool = dirty.length > 0 ? dirty : all;
  const face = pool.filter((it) => it.wide).at(-1) ?? pool.at(-1);
  return draftOnly ? face?.handler(true) : face?.handler();
}
