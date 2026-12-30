import { useRef, useState, type DragEvent } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { applyStoryTimeWrites } from "@/features/timeline/storyTimeDrop";
import type { TreeNodeData } from "@/features/tree/types";
import { planChronicleSceneDrop } from "./chronicleSceneDrop";

type Scene = Pick<TreeNodeData, "id" | "title" | "storyTimeOrder">;

export interface ChronicleSceneOrderProps {
  sceneOrder: { visible: readonly Scene[]; all: readonly Scene[] };
  updateStoryTime?: Parameters<typeof applyStoryTimeWrites>[1];
}

export function ChronicleSceneOrder({
  sceneOrder,
  updateStoryTime,
}: ChronicleSceneOrderProps) {
  const { t } = useTranslation();
  const dragged = useRef<string | null>(null);
  const [position, setPosition] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const disabled = !updateStoryTime || saving;
  const { visible } = sceneOrder;
  const unset = visible.findIndex((scene) => scene.storyTimeOrder === null);
  const end = unset < 0 ? visible.length : unset;

  async function move(id: string, at: number) {
    if (!updateStoryTime || saving) return;
    try {
      const writes = planChronicleSceneDrop(sceneOrder, id, at);
      if (!writes.length) return;
      setSaving(true);
      await applyStoryTimeWrites(writes, updateStoryTime);
    } catch {
      toast.error(t("chronicle.actionFailed", "操作に失敗しました"));
    } finally {
      setSaving(false);
    }
  }

  function clearDrag() {
    dragged.current = null;
    setPosition(null);
  }

  function target(index: number) {
    const at = (event: DragEvent) => {
      if (index < 0) return 0;
      if (index === end) return end;
      const rect = event.currentTarget.getBoundingClientRect();
      return event.clientY > rect.top + rect.height / 2 ? index + 1 : index;
    };
    return {
      onDragOver(event: DragEvent) {
        if (!dragged.current || disabled) return;
        event.preventDefault();
        setPosition(at(event));
      },
      onDrop(event: DragEvent) {
        if (!dragged.current || disabled) return;
        event.preventDefault();
        void move(dragged.current, at(event));
        clearDrag();
      },
    };
  }

  return (
    <section
      data-testid="chronicle-scene-order"
      className="w-48 max-w-[40%] shrink-0 overflow-y-auto border-e border-border text-xs"
    >
      <h3
        className={`sticky top-0 border-b bg-card p-2 font-medium ${position === 0 ? "border-primary" : "border-border"}`}
        {...target(-1)}
      >
        {t("chronicle.sceneOrder", "場面の順")}
      </h3>
      <ol>
        {visible.map(({ id, title }, index) => (
          <li key={id}>
            {index === unset && (
              <div
                className="border-t border-border p-2 text-muted-foreground"
                {...target(end)}
              >
                {t("chronicle.sceneOrderUnset", "作中順未設定")}
              </div>
            )}
            <div
              draggable={!disabled}
              tabIndex={disabled ? -1 : 0}
              aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
              className={`truncate border-b px-2 py-1.5 ${position === index + 1 ? "border-primary" : "border-transparent"} ${disabled ? "" : "cursor-grab hover:bg-accent"}`}
              title={title}
              onDragStart={() => {
                if (!disabled) dragged.current = id;
              }}
              onDragEnd={clearDrag}
              {...(index < end ? target(index) : {})}
              onKeyDown={(event) => {
                if (
                  !event.altKey ||
                  !["ArrowUp", "ArrowDown"].includes(event.key)
                )
                  return;
                event.preventDefault();
                if (event.key === "ArrowUp")
                  void move(id, index < end ? index - 1 : end);
                else if (index < end) void move(id, index + 2);
              }}
            >
              {title || t("chronicle.untitledScene", "無題のシーン")}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
