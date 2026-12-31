import { useTranslation } from "react-i18next";
import { useTreeStore } from "./treeStore";
import type { TreeNodeData } from "./treeStore";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { CONFIRMED_IN_EXISTING_DIALOG } from "./deleteConfirmGate";
import { hasSceneDeleteContent } from "./sceneDeleteConfirmation";
import { revealNotice, type RevealCount } from "./deleteRevealText";

interface DeleteConfirmDialogProps {
  ids: string[];
  nonEmpty?: ReadonlySet<string>;
  childMap: Record<string, string[]>;
  nodeMap: Record<string, TreeNodeData>;
  onCancel: () => void;
  onConfirm: () => void;
  /** 開示場面にしている出来事の件数（確認を開く前に数えたもの）。無ければ行を出さない。 */
  reveal?: RevealCount | null;
  /** 確認を開いた時の作品。確定の時に今の作品と違えば消さない。 */
  projectId: string;
}

/** Modal shown when deleting non-empty nodes (or folders containing them).
 *  Counts the leaves that have content/synopsis and asks the user to confirm. */
export function DeleteConfirmDialog({
  ids,
  nonEmpty,
  childMap,
  nodeMap,
  onCancel,
  onConfirm,
  reveal,
  projectId,
}: DeleteConfirmDialogProps) {
  const { t } = useTranslation();
  const charCounts = useTreeStore((s) => s.charCounts);
  const nodePreviews = useTreeStore((s) => s.nodePreviews);

  const count = (() => {
    function collectAll(id: string): string[] {
      return [id, ...(childMap[id] ?? []).flatMap(collectAll)];
    }
    return [...new Set(ids.flatMap(collectAll))].filter((id) => {
      if (nonEmpty?.has(id)) return true;
      const node = nodeMap[id];
      if (!node || node.nodeType === "folder") return false;
      return hasSceneDeleteContent(
        charCounts[id] ?? node.charCount ?? 0,
        node.synopsis,
        nodePreviews[id]?.placed,
      );
    }).length;
  })();

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent className="max-w-xs" data-blocking-confirm="data-delete">
        <DialogHeader>
          <DialogTitle>{t("scenes.deleteConfirmTitle")}</DialogTitle>
          <DialogDescription>
            {t("scenes.deleteConfirmBody", { count })}
            {revealNotice(reveal, t) ? <> {revealNotice(reveal, t)}</> : null}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="outline" size="xs" onClick={onCancel}>
            {t("common.cancel")}
          </Button>
          <Button
            type="button"
            variant="default"
            size="xs"
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            onClick={() => {
              // 件数の行を見せた確認の確定。ゲートは通さない（確認は 1 回）。
              useTreeStore
                .getState()
                .deleteNodes(ids, {
                  confirmed: CONFIRMED_IN_EXISTING_DIALOG,
                  projectId,
                })
                .catch(() => {});
              onConfirm();
            }}
          >
            {t("common.deleteConfirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
