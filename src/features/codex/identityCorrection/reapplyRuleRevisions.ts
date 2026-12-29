import { captureWorkspaceWriteScope } from "@/features/concurrency/mutationAuthority";
import { useCodexStructureExtractionStore } from "../codexStructureExtractionStore";
import { reapplyIdentityCorrectionRule } from "../identityCorrectionApi";
import {
  useReapplyLedgerStore,
  type PendingReapply,
  type PendingReapplyKind,
} from "./reapplyLedgerStore";
import { mergeReapplySummaries, summarizeReapply } from "./reapplySummary";
import type { ReapplySummary } from "./reapplySummary";

export interface ReapplyRuleRevisionsResult {
  /** 全部の当て直しが成功した時だけ、操作の種類ごとの合計。 */
  readonly summaries: Partial<Record<PendingReapplyKind, ReapplySummary>>;
  /** 1 つでも失敗したか（失敗した版は控えに残してある）。 */
  readonly failed: boolean;
  /** 確認画面の読み直しだけが失敗して、画面の控えを捨てたか（呼び手が知らせる）。 */
  readonly reloadFailed: boolean;
}

/**
 * 渡した規則の版の当て直しを 1 本ずつ行う。成功した版は控えから消し、失敗した版は残す。
 * 実行中の印は store に立て（画面を離れても続く）、終わったら必ず下ろす。
 *
 * 開いたままの確認画面は、当て直しの後に古い結び先のまま残してはならない。
 * - 撤回：捨てる（次に開く時に読み直される）。
 * - 覚える：確認画面から呼ぶので、画面を閉じずに読み直して差し替える（`refreshReview`。確認画面の
 *   API を追跡タブの遅延 chunk に引き込まないよう、呼び手から渡す）。読み直しに失敗した時は、
 *   当て直し自体は成功しているので件数は返し、同じ作品・同じ解析の画面の控えを捨てる側に倒す。
 */
export async function reapplyRuleRevisions(
  projectId: string,
  entries: readonly PendingReapply[],
  options: {
    readonly refreshReview?: () => Promise<void>;
    readonly isCurrent?: () => boolean;
  } = {},
): Promise<ReapplyRuleRevisionsResult> {
  const {
    refreshReview,
    isCurrent = captureWorkspaceWriteScope(projectId).isCurrent,
  } = options;
  const learning = entries.every(({ kind }) => kind === "learn");
  const before = useCodexStructureExtractionStore.getState().projection;
  const sameReview = () => {
    const now = useCodexStructureExtractionStore.getState().projection;
    return (
      before &&
      now?.projectId === projectId &&
      before.projectId === projectId &&
      now.runId === before.runId &&
      now.workspacePath === before.workspacePath &&
      now.openRevision === before.openRevision
    );
  };
  const canContinue = () => isCurrent() && (!refreshReview || sameReview());
  const skipped = { summaries: {}, failed: false, reloadFailed: false };
  const ledger = useReapplyLedgerStore.getState();
  ledger.setBusy(projectId, true);
  const byKind = new Map<PendingReapplyKind, ReapplySummary[]>();
  let learnOutcome: "deferred" | "completed" | undefined = learning
    ? "deferred"
    : undefined;
  let failed = false;
  let reloadFailed = false;
  try {
    for (const { id, kind } of entries) {
      if (!canContinue()) return skipped;
      try {
        const result = await reapplyIdentityCorrectionRule(projectId, id);
        if (!canContinue()) return skipped;
        byKind.set(kind, [
          ...(byKind.get(kind) ?? []),
          summarizeReapply(result.counts),
        ]);
        await ledger.remove(projectId, id);
      } catch {
        failed = true;
      }
    }
    if (!canContinue()) return skipped;
    if (refreshReview && learning) {
      try {
        await refreshReview();
      } catch {
        reloadFailed = true;
      }
      if (!canContinue()) return skipped;
      if (reloadFailed)
        useCodexStructureExtractionStore.getState().clearProjection();
    } else if (sameReview()) {
      useCodexStructureExtractionStore.getState().clearProjection();
    }
    if (learning) learnOutcome = "completed";
  } finally {
    ledger.setBusy(projectId, false, learnOutcome);
  }
  const summaries: Partial<Record<PendingReapplyKind, ReapplySummary>> = {};
  if (!failed) {
    for (const [kind, list] of byKind) {
      summaries[kind] = mergeReapplySummaries(list);
    }
  }
  return { summaries, failed, reloadFailed };
}
