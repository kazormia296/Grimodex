import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  listMissingScenes,
  missingSceneActions,
  type MissingScene,
} from "../missingScenes";

const MissingScenesDialog = lazy(() => import("./MissingScenesDialog"));

export default function MissingScenesNotice() {
  const { t } = useTranslation();
  const [actions] = useState(missingSceneActions);
  const [scenes, setScenes] = useState<MissingScene[]>([]);
  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [busy, setBusy] = useState(false);
  const ids = useMemo(() => new Set(scenes.map((row) => row.id)), [scenes]);
  const restored = useTreeStore(
    (s) => ids.size > 0 && s.nodes.some((node) => ids.has(node.id)),
  );
  const nodeCount = useTreeStore((s) => s.nodes.length);
  const nextRedo = useGlobalHistoryStore((s) =>
    s.future[0]?.kind === "scenes" ? s.future[0] : null,
  );

  useEffect(() => {
    if (dismissed || busy || !actions.isCurrent()) return;
    let active = true;
    void listMissingScenes(actions.projectId).then(
      (rows) => {
        if (active && actions.isCurrent()) setScenes(rows);
      },
      () => {
        if (active && actions.isCurrent()) toast.error(t("common.error"));
      },
    );
    return () => {
      active = false;
    };
  }, [actions, busy, dismissed, open, restored, nodeCount, nextRedo, t]);

  async function act(target: MissingScene[] | MissingScene) {
    if (busy || !actions.isCurrent()) return;
    setBusy(true);
    const done = new Set<string>();
    try {
      if (Array.isArray(target)) {
        await actions.keep(target, (id) => done.add(id));
      } else if (await actions.remove(target)) {
        done.add(target.id);
      }
    } catch {
      if (actions.isCurrent()) toast.error(t("common.error"));
    } finally {
      if (actions.isCurrent() && done.size) {
        setScenes((rows) => rows.filter((row) => !done.has(row.id)));
        if (Array.isArray(target))
          toast.success(
            t("externalMount.missingScenes.kept", { count: done.size }),
          );
      }
      setBusy(false);
    }
  }

  if (dismissed || !actions.isCurrent()) return null;
  if (open)
    return (
      <Suspense fallback={null}>
        <MissingScenesDialog
          scenes={scenes}
          busy={busy}
          onKeep={(rows) => void act(rows)}
          onDelete={(scene) => void act(scene)}
          onClose={() => setOpen(false)}
        />
      </Suspense>
    );
  if (!scenes.length) return null;
  return (
    <aside className="fixed right-4 bottom-8 z-40 max-w-[min(26rem,90vw)] rounded-lg border bg-popover p-3 text-sm text-popover-foreground shadow-lg">
      <div className="flex items-start justify-between gap-2">
        <p role="status">
          {t("externalMount.missingScenes.notice", { count: scenes.length })}
        </p>
        <button
          type="button"
          aria-label={t("externalMount.missingScenes.dismiss")}
          disabled={busy}
          onClick={() => setDismissed(true)}
        >
          <X className="size-4" />
        </button>
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="xs" disabled={busy} onClick={() => setOpen(true)}>
          {t("externalMount.missingScenes.view")}
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={busy}
          onClick={() => void act(scenes)}
        >
          {t("externalMount.missingScenes.keep")}
        </Button>
      </div>
    </aside>
  );
}
