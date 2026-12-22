// 取り消しの処理は、軽い stagedProsePreview（時間記録の経路が読み込む）に置かない。
// ゴミ箱の plugin を読むと、作品の店までの読み込みが連なる。
import type { Editor } from "@tiptap/core";
import {
  Selection,
  type EditorState,
  type Transaction,
} from "@tiptap/pm/state";
import { closeHistory } from "@tiptap/pm/history";

import { META_SKIP } from "../TrashBinCapturePlugin";
import { TIMELAPSE_STEPS } from "./stagedProsePreview";

/** 試しに当てる。plugin の追記と拒否は見るが、ゴミ箱には取り込ませない。 */
function dryRun(state: EditorState, transaction: Transaction) {
  const skip: unknown = transaction.getMeta(META_SKIP);
  transaction.setMeta(META_SKIP, true);
  try {
    return state.applyTransaction(transaction);
  } finally {
    transaction.setMeta(META_SKIP, skip);
  }
}

/** `strip` で戻した状態と、そこから確定する操作。`acceptance` と同じ本文にならなければ null。 */
function planOneUndoStep(
  state: EditorState,
  strip: Transaction,
  acceptance: Transaction,
  meta: Record<string, unknown>,
): { stripped: EditorState; forward: Transaction } | null {
  try {
    const stripped = dryRun(state, strip).state;
    const direct = dryRun(state, acceptance);
    const forward = stripped.tr;
    for (let i = strip.steps.length - 1; i >= 0; i -= 1) {
      forward.step(strip.steps[i].invert(strip.docs[i]));
    }
    acceptance.steps.forEach((step) => forward.step(step));
    forward.setSelection(
      Selection.fromJSON(forward.doc, acceptance.selection.toJSON()),
    );
    closeHistory(forward)
      .setMeta("programmaticInsert", true)
      // 戻した挿入は生成の時に記録済み。確定の分は plugin の追記も記録する。
      .setMeta(
        TIMELAPSE_STEPS,
        direct.transactions.flatMap((tr) => tr.steps),
      );
    for (const [key, value] of Object.entries(meta)) {
      forward.setMeta(key, value);
    }
    const planned = dryRun(stripped, forward).state.doc;
    return planned.eq(direct.state.doc) ? { stripped, forward } : null;
  } catch {
    return null;
  }
}

/**
 * 差分で入れた文は取り消しの履歴の外にある。一旦戻してから、その挿入と確定を
 * 1 つの段で当て直し、取り消し 1 回で確定の前の本文に戻るようにする。
 * 戻しは dispatch せず画面の状態を差し替える。戻しだけの本文は、保存・時間記録などの
 * 購読者に渡らず、購読者がその間に割り込むこともない。組み立てられないか当てられなければ
 * `acceptance` をそのまま当てる（文は失わない）。
 */
export function dispatchAsOneUndoStep(
  editor: Editor,
  strip: Transaction,
  acceptance: Transaction,
  meta: Record<string, unknown> = {},
): void {
  // 戻しは画面の状態を差し替えるだけで、作者の削除ではない（文字の消えるアニメーションを出さない）。
  strip
    .setMeta("addToHistory", false)
    .setMeta("preventUpdate", true)
    .setMeta("programmaticInsert", true);
  const preview = editor.state;
  const plan = planOneUndoStep(preview, strip, acceptance, meta);
  if (plan) {
    editor.view.updateState(plan.stripped);
    editor.view.dispatch(plan.forward);
    if (!editor.state.doc.eq(plan.stripped.doc)) {
      // 確定の直後の打鍵を、同じ取り消しの段に混ぜない。
      editor.view.dispatch(closeHistory(editor.state.tr));
      return;
    }
    editor.view.updateState(preview);
  }
  for (const [key, value] of Object.entries(meta)) {
    acceptance.setMeta(key, value);
  }
  editor.view.dispatch(acceptance);
}
