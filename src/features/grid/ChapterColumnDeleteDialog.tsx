import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  revealNotice,
  type RevealCount,
} from "@/features/tree/deleteRevealText";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Interpolated into deleteDescription as {{title}}. */
  folderTitle: string;
  /** Disables both footer buttons while the delete is in flight. */
  busy: boolean;
  /** 開示場面にしている出来事の件数（確認を開く前に数えたもの）。 */
  reveal?: RevealCount | null;
  onConfirm: () => void;
}

/**
 * Confirmation dialog for deleting a chapter column. Shared by the
 * `GridChapterColumnMenu` / `GridChapterColumnContextMenu` mirror pair.
 */
export function ChapterColumnDeleteDialog({
  open,
  onOpenChange,
  folderTitle,
  busy,
  reveal,
  onConfirm,
}: Props) {
  const { t } = useTranslation();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-sm"
        data-blocking-confirm="data-delete"
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>
            {t("grid.column.dialog.deleteTitle", "章を削除")}
          </DialogTitle>
          <DialogDescription>
            {t(
              "grid.column.dialog.deleteDescription",
              "「{{title}}」と配下のすべてのシーンを削除します。元に戻せません。",
              { title: folderTitle },
            )}
            {revealNotice(reveal, t) ? ` ${revealNotice(reveal, t)}` : null}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="ghost"
            onClick={() => onOpenChange(false)}
            disabled={busy}
          >
            {t("common.cancel", "キャンセル")}
          </Button>
          <Button variant="destructive" onClick={onConfirm} disabled={busy}>
            {t("common.delete", "削除")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
