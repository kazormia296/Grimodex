/**
 * 削除の確認ゲートの本体（遅延 chunk。installDeleteConfirmGate が dynamic import で呼ぶ）。
 *
 * 件数を数え、開示場面にしている出来事が無ければ確認なしで続ける。1 件以上、または件数が読めない時だけ
 * 確認を出す。確認は既存の確認とは別の root で描く（起動時の graph を増やさない）。
 *
 * 確定の時に、対象の集合（配下を含む）と件数を数え直す。開いた時の値と違えば削除せず、確認の中身を
 * 新しい値に更新する（利用者がもう一度確定する）。
 */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import i18next from "@/lib/i18n";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useTreeStore } from "./treeStore";
import type { DeleteConfirmRequest } from "./deleteConfirmGate";
import { snapshotForDelete, type DeleteSnapshot } from "./deleteRevealCount";
import type { RevealCount } from "./deleteRevealText";

export async function askDeleteConfirm(
  request: DeleteConfirmRequest,
): Promise<boolean> {
  const shown = await snapshotForDelete(
    request.projectId,
    request.ids,
    useTreeStore.getState().nodes,
  );
  if (shown.reveal.kind === "count" && shown.reveal.count === 0) return true;
  return openRevealConfirm(request, shown);
}

function sameSnapshot(a: DeleteSnapshot, b: DeleteSnapshot): boolean {
  if (a.key !== b.key) return false;
  if (a.reveal.kind === "unknown" || b.reveal.kind === "unknown") {
    return a.reveal.kind === b.reveal.kind;
  }
  return a.reveal.count === b.reveal.count;
}

function openRevealConfirm(
  request: DeleteConfirmRequest,
  shown: DeleteSnapshot,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    // 閉じた後にフォーカスを戻す先（確認を開く直前の要素）。
    const opener =
      typeof document !== "undefined"
        ? (document.activeElement as HTMLElement | null)
        : null;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
      setTimeout(() => {
        root.unmount();
        host.remove();
        opener?.focus?.();
      }, 0);
    };
    root.render(
      <RevealConfirm
        request={request}
        initial={shown}
        opener={opener}
        onResult={finish}
      />,
    );
  });
}

function RevealConfirm({
  request,
  initial,
  opener,
  onResult,
}: {
  request: DeleteConfirmRequest;
  initial: DeleteSnapshot;
  opener: HTMLElement | null;
  onResult: (ok: boolean) => void;
}) {
  const [shown, setShown] = useState<DeleteSnapshot>(initial);
  const [checking, setChecking] = useState(false);

  async function confirm() {
    if (checking) return;
    setChecking(true);
    try {
      // 確定の時に、対象と件数を数え直す。違えば削除せず、中身を新しい値にする。
      const now = await snapshotForDelete(
        request.projectId,
        request.ids,
        useTreeStore.getState().nodes,
      );
      if (sameSnapshot(now, shown)) {
        onResult(true);
        return;
      }
      setShown(now);
    } finally {
      setChecking(false);
    }
  }

  const body = revealBody(shown.reveal);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onResult(false);
      }}
    >
      <DialogContent
        className="max-w-xs"
        data-blocking-confirm="data-delete"
        onCloseAutoFocus={(event) => {
          // 閉じた後のフォーカスは、確認を開いた直前の要素へ戻す。
          if (opener) {
            event.preventDefault();
            opener.focus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{i18next.t("scenes.deleteConfirmTitle")}</DialogTitle>
          <DialogDescription>{body}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => onResult(false)}
          >
            {i18next.t("common.cancel")}
          </Button>
          <Button
            type="button"
            variant="default"
            size="xs"
            disabled={checking}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            onClick={() => void confirm()}
          >
            {i18next.t("common.deleteConfirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 件数の行。件数が 0 になった時は行を出さない（確認の本文だけ）。 */
function revealBody(reveal: RevealCount): string {
  if (reveal.kind === "unknown") return i18next.t("scenes.deleteRevealUnknown");
  if (reveal.count === 0) return "";
  return i18next.t("scenes.deleteRevealCount", { count: reveal.count });
}
