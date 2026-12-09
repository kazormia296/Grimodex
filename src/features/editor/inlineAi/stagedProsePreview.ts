import type { Editor } from "@tiptap/core";
import type { Transaction } from "@tiptap/pm/state";
import type { Step } from "@tiptap/pm/transform";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

import { useInlineAiStore } from "./inlineAiStore";

export const STAGED_PROSE_PREVIEW = "stagedProsePreview";
export const STAGED_PROSE_COMMITTED = "stagedProseCommitted";
/** 執筆の時間記録に、この操作の steps の代わりに記録する steps。 */
export const TIMELAPSE_STEPS = "timelapseSteps";

interface Preview {
  sessionId: string;
  baseDoc: ProseMirrorNode;
  doc: ProseMirrorNode;
  steps: Step[];
  inverse: Step[];
}

const previews = new WeakMap<Editor, Preview>();
const previewTransactions = new WeakMap<Transaction, Transaction[]>();

export function captureStagedPreviewTransaction(transaction: Transaction) {
  // ProseMirror tags structural steps appended to the initial preview transaction.
  const root = transaction.getMeta("appendedTransaction") ?? transaction;
  previewTransactions.get(root)?.push(transaction);
}

export function dispatchStagedProsePreview(
  editor: Editor,
  sessionId: string,
  transaction: Transaction,
): boolean {
  const applied: Transaction[] = [];
  previewTransactions.set(transaction, applied);
  try {
    editor.view.dispatch(transaction.setMeta(STAGED_PROSE_PREVIEW, true));
  } finally {
    previewTransactions.delete(transaction);
  }
  if (applied.length === 0) return false;
  previews.set(editor, {
    sessionId,
    baseDoc: transaction.before,
    doc: applied[applied.length - 1].doc,
    steps: applied.flatMap((tr) => tr.steps),
    inverse: applied
      .flatMap((tr) => tr.steps.map((step, i) => step.invert(tr.docs[i])))
      .reverse(),
  });
  return true;
}

export function getStagedProsePreview(
  editor: Editor,
  sessionId: string | null,
) {
  const preview = previews.get(editor);
  return preview?.sessionId === sessionId ? preview : undefined;
}

export function hasStagedProsePreview(editor: Editor): boolean {
  const { sessionId } = useInlineAiStore.getState();
  return getStagedProsePreview(editor, sessionId) !== undefined;
}

export function clearStagedProsePreview(
  editor: Editor,
  sessionId: string | null,
): void {
  if (getStagedProsePreview(editor, sessionId)) previews.delete(editor);
}

export function writeInlineAiAcceptance(
  tr: Transaction,
  ranges: {
    generatedRange: { from: number; to: number };
    originalRange: { from: number; to: number } | null;
  },
  model: string,
  traceId: string | null,
): void {
  const { generatedRange, originalRange } = ranges;
  if (originalRange) tr.delete(originalRange.from, originalRange.to);
  const shift = originalRange ? originalRange.to - originalRange.from : 0;
  const from = generatedRange.from - shift;
  const to = generatedRange.to - shift;
  const authorship = tr.doc.type.schema.marks.authorship;
  if (authorship && from < to) {
    tr.addMark(from, to, authorship.create({ source: "ai", model, traceId }));
  }
}
