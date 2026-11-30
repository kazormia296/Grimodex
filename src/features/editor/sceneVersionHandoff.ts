/**
 * 画面の保存を通らずに場面を書いた後（Grid のビートの追加と編集、AI の本文提案の自動反映）、
 * 開いている linear の画面に新しい版を引き継ぐ。引き継がないと、その画面の次の保存は古い版で
 * 拒まれ続ける。
 */
export interface SceneVersionHandoff {
  /** 書き手が基点にした版。受け手の版がこれと違えば引き継がない。 */
  from: number;
  /** 書いた後の版。 */
  to: number;
  /** 本文も書いた時の本文。受け手は版より先に（同じ同期区間で）これを当てる。 */
  content?: object;
}

type Receiver = (handoff: SceneVersionHandoff) => void;

const receivers = new Map<string, Set<Receiver>>();

export function onSceneVersionHandoff(
  sceneId: string,
  receiver: Receiver,
): () => void {
  const members = receivers.get(sceneId) ?? new Set<Receiver>();
  members.add(receiver);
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
  for (const receiver of receivers.get(sceneId) ?? []) receiver(handoff);
}
