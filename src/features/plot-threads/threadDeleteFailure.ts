import i18next from "i18next";
import { toast } from "sonner";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { useTimelineStore } from "@/features/timeline/timelineStore";

/**
 * スレッドの削除が失敗したことを作者に知らせる。1 回の削除につき 1 回だけ出す。
 * 文は問881 の答え（A）のまま。
 */
export function reportThreadDeleteFailure(error: unknown): void {
  debugLog.error("plot-thread", "Thread delete failed", errorDetail(error));
  toast.error(
    i18next.t(
      "plotThread.deleteThreadFailed",
      "スレッドを削除できませんでした。作品を開き直してから、もう一度お試しください。",
    ),
  );
}

export type TimelineSelectionSnapshot = {
  selectedNodeIds: string[];
  selectedPlotLinkId: string | null;
  selectedPlotThreadId: string | null;
};

/** 削除の前に、消す選択の内容を取っておく。 */
export function snapshotTimelineSelection(): TimelineSelectionSnapshot {
  const s = useTimelineStore.getState();
  return {
    selectedNodeIds: s.selectedNodeIds,
    selectedPlotLinkId: s.selectedPlotLinkId,
    selectedPlotThreadId: s.selectedPlotThreadId,
  };
}

/**
 * 削除が失敗した時に選択を戻す。削除を待つ間に作者が別の選択をしていた時は、
 * その新しい選択を上書きしない（何も選ばれていない時だけ戻す）。
 */
export function restoreTimelineSelectionIfCleared(
  kept: TimelineSelectionSnapshot,
): void {
  const s = useTimelineStore.getState();
  if (
    s.selectedNodeIds.length === 0 &&
    s.selectedPlotLinkId === null &&
    s.selectedPlotThreadId === null
  ) {
    useTimelineStore.setState(kept);
  }
}

/**
 * 削除の完了を待ち、失敗した時だけ onFailed（選択を戻す）を行い、知らせを 1 回出す。
 * 成功時は何もしない。呼び手は削除より前に選択を外しておくこと（二重の削除を防ぐ）。
 */
export function afterThreadDelete(
  pending: PromiseLike<unknown> | void,
  onFailed?: () => void,
): void {
  void Promise.resolve(pending).then(undefined, (error: unknown) => {
    onFailed?.();
    reportThreadDeleteFailure(error);
  });
}
