import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ChronicleTemporalLayoutResult } from "@/application/narrative-extraction/temporal/chronicleTemporalLayout";
import type { EventRow } from "./api";
import type { LayoutLane } from "./chronicleLayout";
import {
  buildChronicleTemporalViewLayout,
  TEMPORAL_ROW_HEIGHT,
  TEMPORAL_STAGE_WIDTH,
} from "./chronicleTemporalViewLayout";

interface ChronicleTemporalViewProps {
  events: readonly EventRow[];
  layout: ChronicleTemporalLayoutResult;
  lanes: readonly LayoutLane[];
  selectedEventId: string | null;
  onSelectEvent: (id: string) => void;
}

export function ChronicleTemporalView({
  events,
  layout,
  lanes,
  selectedEventId,
  onSelectEvent,
}: ChronicleTemporalViewProps) {
  const { t } = useTranslation();
  const [viewport, setViewport] = useState({ left: 0, width: 1200 });
  const view = useMemo(
    () => buildChronicleTemporalViewLayout(events, layout, lanes, viewport),
    [events, layout, lanes, viewport],
  );

  return (
    <div
      data-testid="chronicle-temporal-view"
      className="min-h-0 flex-1 overflow-auto"
      onScroll={(event) =>
        setViewport({
          left: event.currentTarget.scrollLeft,
          width: event.currentTarget.clientWidth || 1200,
        })
      }
    >
      <div
        className="relative min-h-full"
        style={{ minWidth: view.stageWidth }}
      >
        <div className="sticky top-0 z-10 flex h-8 border-b border-border bg-card/95 text-[11px] text-muted-foreground">
          {Array.from({ length: view.stageCount }, (_, index) => (
            <div
              key={view.minStage + index}
              className="flex-none border-e border-border/50 px-3 py-2"
              style={{ width: TEMPORAL_STAGE_WIDTH }}
            >
              {view.minStage + index + 1}
            </div>
          ))}
        </div>
        <div
          className="relative"
          style={{ minHeight: view.contentHeight + 12 }}
        >
          {view.laneIds.map((id, index) => (
            <div
              key={id}
              data-testid={`temporal-lane-${id}`}
              className="absolute inset-x-0 border-b border-border/50 px-2 text-[11px] text-muted-foreground"
              style={{
                top: view.laneTop.get(id) ?? index * TEMPORAL_ROW_HEIGHT,
                height: view.laneHeight.get(id) ?? TEMPORAL_ROW_HEIGHT,
              }}
            >
              <span className="sticky left-2 top-0 inline-block pt-2">
                {id === "__unassigned"
                  ? t("chronicle.unassigned", "未割当")
                  : (view.laneNames.get(id) ?? id)}
              </span>
            </div>
          ))}
          <svg
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 overflow-visible"
            width={view.stageWidth}
            height={view.contentHeight + 12}
          >
            {view.edges.map(({ from, to, x1, y1, x2, y2, dashed }, index) => (
              <path
                key={`${from}:${to}:${index}`}
                data-testid={`temporal-edge-${from}-${to}`}
                data-causal={dashed}
                d={`M ${x1} ${y1} C ${(x1 + x2) / 2} ${y1}, ${(x1 + x2) / 2} ${y2}, ${x2} ${y2}`}
                fill="none"
                stroke="var(--muted-foreground)"
                strokeWidth="1.5"
                strokeDasharray={dashed ? "5 4" : undefined}
              />
            ))}
          </svg>
          {view.sections.flatMap((section) => {
            const event = view.eventById.get(section.eventId);
            if (!event) return [];
            const ids = view.sectionLanes.get(section.id) ?? [];
            const rowIds = ids.length ? ids : ["__unassigned"];
            return rowIds.map((rowId, index) => (
              <button
                key={`${section.id}:${rowId}`}
                type="button"
                data-testid={
                  index === 0 ? `temporal-node-${section.id}` : undefined
                }
                aria-pressed={selectedEventId === section.eventId}
                onClick={() => onSelectEvent(section.eventId)}
                className={`absolute z-[1] max-w-40 truncate rounded border px-2 py-1 text-left text-xs ${selectedEventId === section.eventId ? "border-primary bg-accent text-foreground" : "border-border bg-card text-foreground hover:bg-accent"}`}
                style={{
                  left: view.xFor(section.stage),
                  top: (view.nodeY.get(`${section.id}:${rowId}`) ?? 16) - 9,
                }}
                title={event.title}
              >
                {section.kind === "scene"
                  ? t("chronicle.extract.scene", "場面：{{title}}", {
                      title:
                        event.title ||
                        t("chronicle.untitledScene", "無題のシーン"),
                    })
                  : event.title || t("chronicle.untitled", "無題のイベント")}
              </button>
            ));
          })}
        </div>
        {view.storageEvents.length > 0 && (
          <section
            data-testid="temporal-storage"
            className="border-t border-border p-3"
          >
            <h3 className="mb-2 text-xs font-medium text-muted-foreground">
              {t("chronicle.temporalStorage", "置き場")}
            </h3>
            <div className="flex flex-wrap gap-2">
              {view.storageEvents.map((event) => (
                <button
                  key={event.id}
                  type="button"
                  data-testid={`temporal-storage-${event.id}`}
                  aria-pressed={selectedEventId === event.id}
                  onClick={() => onSelectEvent(event.id)}
                  className="max-w-52 truncate rounded border border-border bg-card px-2 py-1 text-left text-xs text-foreground hover:bg-accent"
                >
                  {event.title || t("chronicle.untitled", "無題のイベント")}
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
