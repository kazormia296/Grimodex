import { useEffect, useMemo, useRef, type ReactElement } from "react";
import { atom, getDefaultStore, useAtom } from "jotai";
import { useTranslation } from "react-i18next";
import { Diamond, Plus } from "lucide-react";
import { toast } from "sonner";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import type { PlotThreadPlan } from "@/db/schema";
import { usePlotThreadStore } from "@/features/plot-threads/plotThreadStore";
import {
  LANE_HEIGHT,
  type PlotLane,
} from "@/features/plot-threads/plotThreadLaneModel";
import { generateKeyBetween } from "@/features/tree/fractionalIndex";
import { useTimelineStore } from "./timelineStore";

// 予定は選択した筋の中の一件。同じ筋を選び直した場合も前の予定を復活させない。
export const selectionAtom = atom<{
  id: string;
  generation: number;
  confirming: boolean;
} | null>(null);

// 今の世代の予定が選ばれているか（パネルの Delete が筋の削除に落ちないように見る）。
export function hasActivePlanSelection(): boolean {
  const selection = getDefaultStore().get(selectionAtom);
  return (
    selection !== null &&
    selection.generation === useTimelineStore.getState().selectionGen
  );
}

export function usePlanSelection() {
  const [selection, setSelection] = useAtom(selectionAtom);
  const generation = useTimelineStore((s) => s.selectionGen);
  const threadId = useTimelineStore((s) => s.selectedPlotThreadId);
  const current = selection?.generation === generation ? selection : null;
  const plan = usePlotThreadStore((s) =>
    current && s.plansReadable
      ? s.plans.find((p) => p.threadId === threadId && p.id === current.id)
      : undefined,
  );
  useEffect(() => {
    if (
      current &&
      !plan &&
      useTimelineStore.getState().selectionGen === generation
    ) {
      useTimelineStore.getState().clearSelection();
    }
  }, [current, plan, generation]);
  return {
    plan,
    confirming: current?.confirming,
    confirm: (confirming: boolean) =>
      current && setSelection({ ...current, confirming }),
    select: (next: PlotThreadPlan) => {
      const timeline = useTimelineStore.getState();
      timeline.setSelectedPlotLinkId(null);
      timeline.setSelectedPlotThreadId(next.threadId);
      setSelection({
        id: next.id,
        generation: useTimelineStore.getState().selectionGen,
        confirming: false,
      });
      if (!timeline.inspectorOpen) timeline.toggleInspector();
    },
  };
}

export function usePlanShelves() {
  const { t } = useTranslation();
  const plans = usePlotThreadStore((s) => (s.plansReadable ? s.plans : null));
  const byThread = useMemo(() => {
    if (!plans) return null;
    const groups = new Map<string, PlotThreadPlan[]>();
    for (const plan of plans) {
      const group = groups.get(plan.threadId) ?? [];
      group.push(plan);
      groups.set(plan.threadId, group);
    }
    return groups;
  }, [plans]);
  const add = async (threadId: string) => {
    try {
      const last = byThread?.get(threadId)?.at(-1);
      await usePlotThreadStore.getState().addPlan(threadId, {
        note: "",
        phaseType: null,
        sortOrder: generateKeyBetween(last?.sortOrder ?? null, null),
      });
    } catch {
      toast.error(t("plotThread.planSaveFailed"));
    }
  };
  return { byThread, add };
}

export function PlanLaneMenu({
  children,
  onAdd,
}: {
  children: ReactElement;
  onAdd?: () => void;
}) {
  const { t } = useTranslation();
  if (!onAdd) return children;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={onAdd}>
          {t("plotThread.addPlan")}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

interface Props {
  lane: PlotLane;
  end: number;
  plans: PlotThreadPlan[];
  onAdd: () => void;
  selection: ReturnType<typeof usePlanSelection>;
  reducedMotion: boolean;
  isActive: boolean;
}

export function TimelinePlanShelf({
  lane,
  end,
  plans,
  onAdd,
  selection,
  reducedMotion,
  isActive,
}: Props) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const ids = useMemo(() => new Set(plans.map((plan) => plan.id)), [plans]);
  const previous = useRef(ids);
  useEffect(() => {
    previous.current = ids;
  }, [ids]);
  const { thread } = lane;
  const selected =
    selection.plan?.threadId === thread.id ? selection.plan : null;
  const atEnd = useTimelineStore(
    (s) =>
      plans.length > 0 &&
      (lane.markers.length
        ? s.selectedPlotLinkId === lane.markers.at(-1)?.linkId
        : !s.selectedPlotLinkId && s.selectedPlotThreadId === thread.id),
  );
  const name = thread.name || t("plotThread.unnamed");
  const color = thread.color ?? "var(--primary)";
  const width = Math.min(244, end, plans.length ? 24 * plans.length + 36 : 24);
  const height = 16;

  useEffect(() => {
    if (isActive && selected)
      ref.current
        ?.querySelector('[aria-pressed="true"]')
        ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [isActive, selected]);

  useEffect(() => {
    if (!isActive || (!selected && !atEnd)) return;
    const panel = ref.current?.closest<HTMLElement>(
      '[data-testid="timeline-panel"]',
    );
    const viewport = ref.current?.closest(
      '[data-testid="timeline-scroll-container"]',
    );
    // パネルの通常の Delete（筋の削除）より先に、予定の操作だけを受け取る。
    function onKey(event: KeyboardEvent) {
      if (
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.isComposing ||
        event.defaultPrevented ||
        (event.target !== panel &&
          event.target !== viewport &&
          !(
            event.target instanceof HTMLButtonElement &&
            ref.current?.contains(event.target)
          ))
      )
        return;
      if (!selected) {
        if (event.key !== "ArrowRight") return;
        selection.select(plans[0]);
      } else if (event.key === "Delete") {
        if (!event.repeat) {
          const timeline = useTimelineStore.getState();
          if (!timeline.inspectorOpen) timeline.toggleInspector();
          selection.confirm(true);
        }
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        const index = plans.indexOf(selected);
        const next = plans[index + (event.key === "ArrowRight" ? 1 : -1)];
        if (next) {
          selection.select(next);
          panel?.focus();
        } else if (event.key === "ArrowLeft" && lane.markers.length) return;
      } else return;
      event.preventDefault();
      event.stopPropagation();
    }
    panel?.addEventListener("keydown", onKey);
    return () => panel?.removeEventListener("keydown", onKey);
  }, [isActive, atEnd, lane.markers, plans, selected, selection]);

  return (
    <foreignObject
      x={end - width}
      y={lane.y + LANE_HEIGHT / 2 - height}
      width={width}
      height={height}
      pointerEvents="none"
    >
      <div
        ref={ref}
        role="group"
        aria-label={`${name}: ${t("plotThread.planShelf")}`}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ")
            event.stopPropagation();
        }}
        className={
          plans.length
            ? "flex h-full items-center gap-1 rounded-md bg-card px-1 ring-1 ring-inset ring-border"
            : "h-full"
        }
      >
        {plans.length > 0 && (
          <div className="flex min-w-0 flex-1 items-center overflow-x-auto [scrollbar-width:none]">
            {plans.map((plan, i) => {
              const phase = plan.phaseType
                ? t(`plotThread.phaseType.${plan.phaseType}`)
                : t("plotThread.phaseUndecided");
              const label =
                `${name}: ${t("plotThread.plan")} ${i + 1} · ${phase} ${plan.note}`.trim();
              const active = plan === selected;
              return (
                <button
                  key={plan.id}
                  type="button"
                  aria-label={label}
                  title={label}
                  aria-pressed={active}
                  onClick={() => selection.select(plan)}
                  className="pointer-events-auto flex h-4 w-6 shrink-0 items-center justify-center rounded hover:bg-accent focus-visible:outline-offset-[-2px] aria-pressed:ring-2 aria-pressed:ring-inset aria-pressed:ring-foreground"
                >
                  <Diamond
                    aria-hidden
                    size={14}
                    color={color}
                    strokeWidth={active ? 3 : 2}
                    style={{
                      filter: active
                        ? `drop-shadow(0 0 5px ${color})`
                        : undefined,
                    }}
                    className={
                      !reducedMotion && !previous.current.has(plan.id)
                        ? "plot-marker-in"
                        : undefined
                    }
                  />
                </button>
              );
            })}
          </div>
        )}
        <button
          type="button"
          onClick={onAdd}
          aria-label={t("plotThread.addPlan")}
          title={t("plotThread.addPlan")}
          className={`pointer-events-auto flex h-4 w-6 shrink-0 items-center justify-center rounded hover:bg-accent focus-visible:outline-offset-[-2px] ${plans.length ? "text-foreground" : "text-muted-foreground/60 group-hover/lane:text-foreground focus:text-foreground"}`}
        >
          <Plus size={14} />
        </button>
      </div>
    </foreignObject>
  );
}
