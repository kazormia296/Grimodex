import { useTranslation } from "react-i18next";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/**
 * 「取り込みを有効にする」の確認。キャンセルでは何も送らない。送信の間は、
 * 閉じる操作も「有効にする」も押せないようにする（二重に送らない）。
 */
export function ChronicleEnableApplyDialog({
  open,
  busy,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!busy) onOpenChange(nextOpen);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="pe-8">
            {t(
              "chronicle.extract.enableApplyTitle",
              "年表への取り込みを有効にしますか",
            )}
          </DialogTitle>
          <DialogDescription>
            {t(
              "chronicle.extract.enableApplyBody",
              "有効にすると、承認した提案を年表や Codex へ取り込めるようになります。AI に送る内容は増えません。保守と汎用の取り込みは、それぞれの設定を入れている作業場だけ、同じように取り込めるようになります。この画面では、ほかの設定は変えません。",
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="gap-2 sm:justify-end">
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            disabled={busy}
            className="rounded-md border border-input px-3 py-1.5 text-sm hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t("common.cancel", "キャンセル")}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t("chronicle.extract.enableApplyConfirm", "有効にする")}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
