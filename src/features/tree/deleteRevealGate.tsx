/**
 * 削除の確認ゲートの本体（遅延 chunk。main.tsx が dynamic import で登録する）。
 *
 * 件数を数え、開示場面にしている出来事が無ければ確認なしで続ける。1 件以上、または件数が読めない時だけ
 * 確認を出す。確認は既存の確認とは別の root で描く（起動時の graph を増やさない）。
 */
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
import { countRevealEvents, type RevealCount } from "./deleteRevealCount";

export async function askDeleteConfirm(
  request: DeleteConfirmRequest,
): Promise<boolean> {
  const nodes = useTreeStore.getState().nodes;
  const reveal = await countRevealEvents(request.projectId, request.ids, nodes);
  if (reveal.kind === "count" && reveal.count === 0) return true;
  return openRevealConfirm(reveal);
}

function openRevealConfirm(reveal: RevealCount): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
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
      }, 0);
    };
    root.render(<RevealConfirm reveal={reveal} onResult={finish} />);
  });
}

function RevealConfirm({
  reveal,
  onResult,
}: {
  reveal: RevealCount;
  onResult: (ok: boolean) => void;
}) {
  const body =
    reveal.kind === "count"
      ? i18next.t("scenes.deleteRevealCount", { count: reveal.count })
      : i18next.t("scenes.deleteRevealUnknown");
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onResult(false);
      }}
    >
      <DialogContent className="max-w-xs">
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
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            onClick={() => onResult(true)}
          >
            {i18next.t("common.deleteConfirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
