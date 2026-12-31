import { create } from "zustand";

export type EntityTextEdit = {
  readonly value: string;
  readonly status: "draft" | "saving" | "failed";
};

type EntityDecision = {
  inputs: ReadonlyMap<string, EntityTextEdit>;
  revisionId: string | null;
};

// タブやダイアログの寿命ではなく、同じ抽出を確認している間だけ提案ごとに持つ。
export const useEntityTextEdits = create(
  () => new Map<string, EntityTextEdit>(),
);
export const usePendingEntityDecisions = create(
  () => new Map<string, EntityDecision>(),
);

// 一括の保存待ちやタブの開き直しをまたいでも、押した時の対象と個別判断中の行を区別する。
export const useBulkEntityDecision = create<{
  ids: ReadonlySet<string>;
  pending: ReadonlySet<string>;
} | null>(() => null);

export function beginEntityDecision(
  proposalId: string,
  revisionId: string | null,
) {
  const pending = usePendingEntityDecisions.getState();
  if (
    pending.has(proposalId) ||
    useBulkEntityDecision.getState()?.ids.has(proposalId)
  ) {
    return;
  }
  const decision = { inputs: useEntityTextEdits.getState(), revisionId };
  usePendingEntityDecisions.setState(
    new Map(pending).set(proposalId, decision),
    true,
  );
  return decision;
}

export function finishEntityDecision(
  proposalId: string,
  decision: EntityDecision,
) {
  const pending = usePendingEntityDecisions.getState();
  // 前の抽出の応答で、開き直した後の同じ ID の判断を解除しない。
  if (pending.get(proposalId) !== decision) return;
  const next = new Map(pending);
  next.delete(proposalId);
  usePendingEntityDecisions.setState(next, true);
}

export function hasUnsavedEntityText(proposalId?: string) {
  const edits = useEntityTextEdits.getState();
  return proposalId === undefined
    ? edits.size > 0
    : edits.has(`canonicalName:${proposalId}`) ||
        edits.has(`summary:${proposalId}`);
}
