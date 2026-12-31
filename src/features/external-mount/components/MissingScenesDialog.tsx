import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useSettingBoolean } from "@/features/settings/useSettingControl";
import type { MissingScene } from "../missingScenes";

interface MissingScenesDialogProps {
  scenes: MissingScene[];
  busy: boolean;
  onKeep: (scenes: MissingScene[]) => void;
  onDelete: (scene: MissingScene) => void;
  onClose: () => void;
}

export default function MissingScenesDialog({
  scenes,
  busy,
  onKeep,
  onDelete,
  onClose,
}: MissingScenesDialogProps) {
  const { t } = useTranslation(undefined, {
    keyPrefix: "externalMount.missingScenes",
  });
  const { value: trash } = useSettingBoolean("trashBin.enabled", true);
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent showClose={false} className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>
            {t(trash ? "trash" : "noTrash")}
          </DialogDescription>
        </DialogHeader>
        {scenes.length ? (
          <ul className="max-h-[55vh] divide-y overflow-y-auto">
            {scenes.map((scene) => (
              <li
                key={scene.id}
                className="flex flex-wrap items-center gap-2 py-2"
              >
                <div className="min-w-32 flex-1 break-all text-sm">
                  <div>{scene.title}</div>
                  <div className="text-xs text-muted-foreground">
                    {scene.relPath}
                  </div>
                </div>
                <Button
                  size="xs"
                  disabled={busy}
                  onClick={() => onKeep([scene])}
                >
                  {t("keep")}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  className="text-destructive"
                  disabled={busy}
                  onClick={() => onDelete(scene)}
                >
                  {t("delete")}
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p role="status" className="text-sm">
            {t("empty")}
          </p>
        )}
        <DialogFooter>
          <Button size="xs" variant="outline" disabled={busy} onClick={onClose}>
            {t("close")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
