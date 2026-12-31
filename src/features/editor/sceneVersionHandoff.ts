/**
 * 画面の保存を通らずに場面を書いた後（Grid のビートの追加と編集、AI の本文提案の自動反映）、
 * 開いている画面に新しい版を引き継ぐ。引き継がないと、その画面の次の保存は古い版で
 * 拒まれ続ける。
 */
import { toInlineBeats } from "@/features/editor/beat/inlineBeatContent";
import { getUnreadableBeatBasis } from "./beat/unplacedBeatBasis";
import type { Editor } from "@tiptap/core";
import { useUnplacedBeatsStore } from "@/features/editor/beat/unplacedBeatsStore";
import type { ForeshadowRow } from "@/features/foreshadow/types";

export interface SceneVersionHandoff {
  /** 書き手が基点にした版。受け手の版がこれと違えば引き継がない。 */
  from: number;
  /** 書いた後の版。 */
  to: number;
  /** 本文も書いた時の本文。受け手は版より先に（同じ同期区間で）これを当てる。 */
  contentJson?: string;
  /** 本文と一緒に確定した伏線行。 */
  foreshadowRows?: readonly ForeshadowRow[];
  /** 書き手が DB に書いた未配置ビートの列。 */
  unplacedBeatsDoc: string;
  /**
   * 置き場が書いた列に、書いている間の行単位の編集（追加・編集・削除・並べ替え）だけを
   * 重ねている時に true。書いた列と違っても引き継ぐ。丸ごとの入れ替えは呼び手が除く。
   */
  storeEdited?: boolean;
}

type Receiver = (handoff: SceneVersionHandoff) => void;
type BodyReader = () => {
  editor: Editor;
  version: number;
  dirty: boolean;
} | null;

const receivers = new Map<string, Map<Receiver, BodyReader | undefined>>();

export function readOpenSceneBodies(sceneId: string) {
  return [...(receivers.get(sceneId)?.values() ?? [])].flatMap((read) => {
    const body = read?.();
    return body && !body.editor.isDestroyed ? [body] : [];
  });
}

export function onSceneVersionHandoff(
  sceneId: string,
  receiver: Receiver,
  readBody?: BodyReader,
): () => void {
  const members = receivers.get(sceneId) ?? new Map();
  members.set(receiver, readBody);
  receivers.set(sceneId, members);
  return () => {
    members.delete(receiver);
    if (members.size === 0 && receivers.get(sceneId) === members) {
      receivers.delete(sceneId);
    }
  };
}

export function handOffSceneVersion(
  sceneId: string,
  handoff: SceneVersionHandoff,
): void {
  // 置き場が書いた内容と違えば引き継がない。書込みより前の読込みが置き場を戻した
  // 画面の版を進めると、次の保存が書いた分を通知なく消す。
  if (handoff.contentJson === undefined) {
    // 読めない列が同じ原文なら、未保存の編集は beatsForBodySave が守る。
    const unreadable = getUnreadableBeatBasis(sceneId);
    const matches = unreadable
      ? unreadable.raw === handoff.unplacedBeatsDoc
      : handoff.storeEdited ||
        hasWrittenBeats(sceneId, handoff.unplacedBeatsDoc);
    if (!matches) return;
  }
  for (const receiver of receivers.get(sceneId)?.keys() ?? [])
    receiver(handoff);
}

export function hasWrittenBeats(sceneId: string, doc: string): boolean {
  const beats = useUnplacedBeatsStore.getState().getBeats(sceneId);
  const unreadable = getUnreadableBeatBasis(sceneId);
  if (unreadable) {
    return unreadable.raw === doc && unreadable.shown === JSON.stringify(beats);
  }
  try {
    // 置き場は読込みで以前の欄の block を文字に直す。DB の列をそのまま運ぶ書き手（自動反映）の
    // 列も、同じ形にしてから比べる。
    const written = toInlineBeats(JSON.parse(doc));
    return JSON.stringify(beats) === JSON.stringify(written);
  } catch {
    return false;
  }
}
