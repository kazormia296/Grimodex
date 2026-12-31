import i18next from "i18next";
import { toast } from "sonner";
import { debugLog, errorDetail } from "@/lib/debugLog";

/**
 * スレッドの削除が失敗したことを作者に知らせる。1 回の削除につき 1 回だけ出す。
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

/**
 * 削除の完了を待ち、失敗した時だけ onFailed（選択を戻す）を行い、知らせを 1 回出す。
 * 成功時は何もしない。呼び手は削除より前に選択を外しておくこと（二重の削除を防ぐ）。
 */
export function afterThreadDelete(
  pending: PromiseLike<unknown> | void,
  onFailed?: () => void,
): void {
  void Promise.resolve(pending).then(undefined, (error: unknown) => {
    try {
      onFailed?.();
    } finally {
      reportThreadDeleteFailure(error);
    }
  });
}
