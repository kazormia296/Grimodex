/**
 * 削除の確認ゲートの本体（遅延 chunk。installDeleteConfirmGate が dynamic import で呼ぶ）。
 *
 * 件数を数え、開示場面にしている出来事が無ければ確認なしで続ける。1 件以上、または件数が読めない時だけ
 * 確認を出す。確認は既存の確認とは別の root で描く（起動時の graph を増やさない）。
 *
 * 確定の時に、件数を数え直す。開いた時の値と違えば削除せず、確認の中身を
 * 新しい値に更新する（利用者がもう一度確定する）。件数が 0 になった時は、確認なしの規則と同じく
 * 削除に進む（この例外だけ、確定の時に確認を閉じる）。
 */
import { Component, useState, type ReactNode } from "react";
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
import type { DeleteConfirmRequest } from "./deleteConfirmGate";
import { countRevealEvents } from "./deleteRevealCount";
import type { RevealCount } from "./deleteRevealText";

export async function askDeleteConfirm(
  request: DeleteConfirmRequest,
): Promise<boolean> {
  const shown = await countRevealEvents(request.projectId, request.ids);
  // 数えている間に作品が変わった（古い要求）。確認は開かず、削除もしない。
  if (shown === null) return false;
  if (shown.kind === "count" && shown.count === 0) return true;
  return openRevealConfirm(request, shown);
}

function sameReveal(a: RevealCount, b: RevealCount): boolean {
  if (a.kind === "unknown" || b.kind === "unknown") return a.kind === b.kind;
  return a.count === b.count;
}

function openRevealConfirm(
  request: DeleteConfirmRequest,
  shown: RevealCount,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    // 閉じた後にフォーカスを移す先（確認を開く直前の要素）。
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
      <RevealBoundary onError={() => finish(false)}>
        <RevealConfirm
          request={request}
          initial={shown}
          opener={opener}
          onResult={finish}
        />
      </RevealBoundary>,
    );
  });
}

/** 確認の描画で例外が出たら、削除せずに閉じる（保留の確認を残さない）。 */
class RevealBoundary extends Component<
  { children: ReactNode; onError: () => void },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    this.props.onError();
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

function RevealConfirm({
  request,
  initial,
  opener,
  onResult,
}: {
  request: DeleteConfirmRequest;
  initial: RevealCount;
  opener: HTMLElement | null;
  onResult: (ok: boolean) => void;
}) {
  const [shown, setShown] = useState<RevealCount>(initial);
  const [checking, setChecking] = useState(false);

  async function confirm() {
    if (checking) return;
    setChecking(true);
    try {
      // 確定の時に、件数を数え直す。違えば削除せず、中身を新しい値にする。
      const now = await countRevealEvents(request.projectId, request.ids);
      // 作品が変わっていたら、この確認では消さない。
      if (now === null) {
        onResult(false);
        return;
      }
      // 件数が 0 になったら、確認なしの規則（0 件は確認しない）と同じく削除に進む。
      if (sameReveal(now, shown) || (now.kind === "count" && now.count === 0)) {
        onResult(true);
        return;
      }
      setShown(now);
    } finally {
      setChecking(false);
    }
  }

  const body = revealBody(shown);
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
          // 閉じた後のフォーカスは、確認を開いた直前の要素に置く。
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
