/**
 * 分割の相手の本文を受けた editor の、元に戻す・やり直しの記録を空にする。
 *
 * 相手の本文を当てた transaction が記録に積まれると、受け手の Mod-z が相手の打った文を
 * 消し、受け手の保存で DB からも消える。受けた後の打鍵は、空の記録に改めて積まれる。
 *
 * prosemirror-history の内部の形（history plugin の key に `{ historyState }` を meta として
 * 付けた transaction は、記録がその値に差し替わる）に依存する。形が変わると
 * historyReset.test.ts が落ちる。`resetEditorHistory`（editorDocumentLoad）は state を
 * 作り直して他の plugin の状態も捨てるので、読込みの後でしか使えない。
 */
import { history } from "@tiptap/pm/history";
import type { Transaction } from "@tiptap/pm/state";

/**
 * 記録を空にした transaction の印。history の meta を持つので `isHistoryTransaction` や
 * `history$` を読む側には undo と同じに見える。undo として扱ってはいけない読み手は、
 * この印で除く。
 */
export const HISTORY_RESET_META = "grimodexHistoryReset";

/** この transaction で記録を空にする。TipTap の command にそのまま渡せる。 */
export function resetHistory(tr: Transaction): boolean {
  const { key, state } = history().spec;
  const empty = (state!.init as () => unknown)();
  tr.setMeta(key!, { historyState: empty });
  tr.setMeta(HISTORY_RESET_META, true);
  return true;
}
