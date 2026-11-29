/**
 * 分割表示などで同じ文書を開いた editor どうしの live mirror を、版で守る。
 *
 * 版の古い送り手の全文を当てると、受け手が保存済みの本文が画面から消え、受け手の次の保存で
 * DB からも消える。判定は受け手が当てる時点で行う（送り手の保存の応答待ちに打った分の写しは、
 * 保存が確定すると送り手の版も進むので、その時点で比べれば通る）。
 */
import { documentKeyFromBinding, encodeDocumentKey } from "./documentKey";
import type { EditorMutationGate } from "./mutationGate";

/** 呼んだ時点の、送り手の基準の版。 */
export type LiveMirrorVersionReader = () => number | undefined;

type BindingSource = Pick<EditorMutationGate, "captureSave">;

function loadedKey(gate: BindingSource) {
  const binding = gate.captureSave()?.binding;
  if (!binding) return null;
  return {
    key: encodeDocumentKey(documentKeyFromBinding(binding)),
    version: binding.loadedVersion,
  };
}

/**
 * 発行する時点で作る。送り手が同じ文書を持っていれば今の版を、別の文書へ移った・
 * 読込み中なら発行した時点の版を返す。
 */
export function createSenderVersionReader(
  sender: BindingSource,
): LiveMirrorVersionReader {
  const published = loadedKey(sender);
  return () => {
    const current = loadedKey(sender);
    return current && current.key === published?.key
      ? current.version
      : published?.version;
  };
}

/** 送り手の版が受け手の版より古い写しは当てない。版を持たない送り手の写しは当てる。 */
export function isStaleLiveMirror(
  senderVersion: LiveMirrorVersionReader | undefined,
  receiver: BindingSource,
): boolean {
  const sent = senderVersion?.();
  const own = receiver.captureSave()?.binding.loadedVersion;
  return sent !== undefined && own !== undefined && sent < own;
}
