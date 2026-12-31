import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { PanelLoadingSkeleton } from "@/features/layout/PanelLoadingSkeleton";
import type { SlotPanelProps } from "@/features/layout/layoutTypes";

type Scenes = typeof import("./ScenesPanel");
let loaded: Scenes | undefined;
let pending: Promise<Scenes | null> | undefined;

function loadScenes() {
  return (pending ??= import("./ScenesPanel").then(
    (mod) => (loaded = mod),
    () => {
      pending = undefined;
      return null;
    },
  ));
}

export function Sidebar({ isActive = true }: SlotPanelProps) {
  const { t } = useTranslation();
  const [scenes, setScenes] = useState<Scenes | null | undefined>(() => loaded);

  // keepalive では閉じても unmount されない。失敗だけを捨て、入力中の一覧は保つ。
  if (!isActive && scenes === null) setScenes(undefined);
  useEffect(() => {
    if (!isActive || scenes !== undefined) return;
    let current = true;
    void loadScenes().then((mod) => {
      if (current) setScenes(mod);
    });
    return () => {
      current = false;
    };
  }, [isActive, scenes]);

  if (scenes) return <scenes.ScenesPanel />;
  if (scenes === undefined) return <PanelLoadingSkeleton />;
  return (
    <Button
      type="button"
      variant="outline"
      onClick={() => setScenes(undefined)}
    >
      {t("common.retry")}
    </Button>
  );
}
