/**
 * 分割表示の相手の本文（写し・保存の通知）を受け手の editor に当てる。分割の相手の本文は
 * 受け手の undo の記録を空にして当てる（resetUndo）。版の読み手の無い写し（AI の反映、
 * 改名、小さい編集欄）は記録に積み、判定も今までどおり受け手で行う。
 */
import type { Editor } from "@tiptap/core";
import { BEAT_STREAM_META } from "@/features/editor/GeneratedProseBlockNode";
import { resetHistory } from "./historyReset";
import { recordShownForeshadowMarks } from "./shownForeshadowMarks";

/**
 * asSent：分割の相手の画面の本文と保存の通知。生成ブロックの「利用者が直した」の判定は
 * 送り手が済ませているので、受け手では判定しない（BEAT_STREAM_META）。判定すると、AI の
 * 流し込みを受けただけで modified が立ち、送り手と本文が食い違う。
 */
export function applyPeerDocument(
  editor: Editor,
  content: object,
  {
    strict,
    resetUndo,
    asSent,
  }: { strict?: boolean; resetUndo: boolean; asSent: boolean },
): void {
  const chain = editor.chain();
  if (asSent) chain.setMeta(BEAT_STREAM_META, true);
  chain.setContent(content, {
    emitUpdate: false,
    ...(strict && { errorOnInvalidContent: true }),
  });
  if (resetUndo) chain.command(({ tr }) => resetHistory(tr));
  chain.run();
  recordShownForeshadowMarks(editor);
}

/**
 * 同じ本文を持っていて当てない時も、相手が打っていれば記録を空にする。残すと、相手が
 * 打ち直した文を受け手の undo が戻せる。本文と caret は変えない。
 */
export function resetPeerUndo(editor: Editor): void {
  editor.commands.command(({ tr }) => resetHistory(tr));
}
