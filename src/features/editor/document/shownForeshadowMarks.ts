import type { Editor } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import {
  MAX_REMOVED_FORESHADOW_ID_LENGTH,
  MAX_REMOVED_FORESHADOW_MARKS,
  type RemovedForeshadowMarks,
} from "@/../electron/shared/removedForeshadowMarks";

type MarkIds = Record<keyof RemovedForeshadowMarks, Set<string>>;

/**
 * 本文が画面に入った時（読込み・相手の写し）にあった伏線の印のうち、消したとまだ伝えて
 * いないもの。行の位置から付けた印は保存済みの本文に無いので、消したことを本文の比較だけ
 * では見分けられない。
 */
const shown = new WeakMap<Editor, MarkIds>();

function markIdsIn(doc: Node): MarkIds {
  const ids: MarkIds = { setupIds: new Set(), foreshadowIds: new Set() };
  doc.descendants((node) => {
    for (const { type, attrs } of node.marks) {
      if (type.name === "foreshadowSetup") ids.setupIds.add(attrs.setupId);
      else if (type.name === "foreshadowPayoff")
        ids.foreshadowIds.add(attrs.foreshadowId);
    }
  });
  return ids;
}

export function recordShownForeshadowMarks(editor: Editor) {
  shown.set(editor, markIdsIn(editor.state.doc));
}

/** 本文を入れ替える前に作者が消し、まだ保存で伝えていない印だけを引き継ぐ。 */
export function carryRemovedForeshadowMarks(
  editor: Editor,
  removed: RemovedForeshadowMarks,
) {
  const ids = shown.get(editor);
  if (!ids) return;
  for (const id of removed.setupIds) ids.setupIds.add(id);
  for (const id of removed.foreshadowIds) ids.foreshadowIds.add(id);
}

/** 保存で伝えた印を外す。保存を待つ間に足した印・消した印は、次の保存で伝える。 */
export function forgetRemovedForeshadowMarks(
  editor: Editor,
  removed: RemovedForeshadowMarks | undefined,
) {
  const ids = removed && shown.get(editor);
  if (!ids) return;
  for (const id of removed.setupIds) ids.setupIds.delete(id);
  for (const id of removed.foreshadowIds) ids.foreshadowIds.delete(id);
}

/** 行を先に書いてから画面に付けた設置の印を足す。保存の前に消されても伝えるため。 */
export function addShownForeshadowSetup(editor: Editor, setupId: string) {
  const ids = shown.get(editor) ?? markIdsIn(editor.state.doc);
  ids.setupIds.add(setupId);
  shown.set(editor, ids);
}

/** 画面にあった印のうち、今の本文に無いもの。 */
export function removedForeshadowMarks(
  editor: Editor | null,
  doc: Node,
): RemovedForeshadowMarks {
  const before = editor && shown.get(editor);
  if (!before || before.setupIds.size + before.foreshadowIds.size === 0)
    return { setupIds: [], foreshadowIds: [] };
  const now = markIdsIn(doc);
  // 送り先の上限を超える分は外す。印の一覧のために本文の保存を断らせない。
  const gone = (key: keyof RemovedForeshadowMarks) =>
    [...before[key]]
      .filter(
        (id) =>
          !now[key].has(id) &&
          typeof id === "string" &&
          id.length > 0 &&
          id.length <= MAX_REMOVED_FORESHADOW_ID_LENGTH,
      )
      .slice(0, MAX_REMOVED_FORESHADOW_MARKS);
  return { setupIds: gone("setupIds"), foreshadowIds: gone("foreshadowIds") };
}
