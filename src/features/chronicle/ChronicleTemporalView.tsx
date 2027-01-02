import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ChronicleTemporalLayoutResult } from "@/application/narrative-extraction/temporal/chronicleTemporalLayout";
import type { EventRow } from "./api";
import { formatChronicleDate, type ChronicleCalendar } from "./chronicleTime";
import type { LayoutLane } from "./chronicleLayout";
import {
  ChronicleSceneOrder,
  type ChronicleSceneOrderProps,
} from "./ChronicleSceneOrder";
import {
  CAUSAL_EDGE_DASHARRAY,
  TEMPORAL_EDGE_STYLE,
} from "./chronicleEdgeStyle";
import {
  buildChronicleTemporalViewLayout,
  TEMPORAL_LANE_NAME_WIDTH,
  TEMPORAL_ROW_HEIGHT,
  TEMPORAL_STAGE_WIDTH,
} from "./chronicleTemporalViewLayout";

interface ChronicleTemporalViewProps extends Partial<ChronicleSceneOrderProps> {
  empty?: React.ReactNode;
  events: readonly EventRow[];
  provisionalEventIds?: ReadonlySet<string>;
  layout: ChronicleTemporalLayoutResult;
  lanes: readonly LayoutLane[];
  selectedEventId: string | null;
  onSelectEvent: (id: string) => void;
  showEdges?: boolean;
  calendar?: ChronicleCalendar;
}

export function ChronicleTemporalView({
  sceneOrder,
  updateStoryTime,
  empty,
  ...graph
}: ChronicleTemporalViewProps) {
  const content =
    graph.events.length === 0 && empty ? (
      empty
    ) : (
      <ChronicleTemporalGraph {...graph} />
    );
  if (!sceneOrder?.visible.length) return content;
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <ChronicleSceneOrder
        sceneOrder={sceneOrder}
        updateStoryTime={updateStoryTime}
      />
      {content}
    </div>
  );
}

function ChronicleTemporalGraph({
  events,
  provisionalEventIds,
  layout,
  lanes,
  selectedEventId,
  onSelectEvent,
  showEdges = true,
  calendar,
}: ChronicleTemporalViewProps) {
  const { t, i18n } = useTranslation();
  const arrowId = `temporal-arrow-${useId().replace(/:/g, "")}`;
  const containerRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ left: 0, width: 0 });
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const measure = () =>
      setViewport({ left: element.scrollLeft, width: element.clientWidth });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const view = useMemo(
    () =>
      buildChronicleTemporalViewLayout(
        events,
        layout,
        lanes,
        viewport,
        showEdges,
      ),
    [events, layout, lanes, viewport, showEdges],
  );
  const drawGroups = new Map<string, string>();
  for (const section of view.sections) {
    for (const reason of section.reasons) {
      if (reason.kind === "間に起きる") drawGroups.set(section.id, reason.id);
    }
  }

  return (
    <div
      ref={containerRef}
      data-testid="chronicle-temporal-view"
      className="min-h-0 flex-1 overflow-auto gx-corner-scroll"
      onScroll={(event) =>
        setViewport({
          left: event.currentTarget.scrollLeft,
          width: event.currentTarget.clientWidth,
        })
      }
    >
      <div
        className="relative min-h-full"
        style={{ minWidth: view.stageWidth }}
      >
        <div className="sticky top-0 z-10 flex h-8 border-b border-border bg-card/95 text-[11px] text-muted-foreground">
          <div
            className="sticky left-0 flex-none bg-card"
            style={{ width: TEMPORAL_LANE_NAME_WIDTH }}
          />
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
              className="absolute inset-x-0 border-b border-border/50 text-[11px] text-muted-foreground"
              style={{
                top: view.laneTop.get(id) ?? index * TEMPORAL_ROW_HEIGHT,
                height: view.laneHeight.get(id) ?? TEMPORAL_ROW_HEIGHT,
              }}
            >
              <span
                className="sticky left-0 z-[2] block h-full truncate bg-card px-2 pt-2"
                style={{ width: TEMPORAL_LANE_NAME_WIDTH }}
              >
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
            <defs>
              <marker
                id={arrowId}
                markerWidth="6"
                markerHeight="6"
                refX="5"
                refY="3"
                orient="auto"
                markerUnits="strokeWidth"
              >
                <path
                  d="M 0 0 L 6 3 L 0 6 z"
                  fill={TEMPORAL_EDGE_STYLE.stroke}
                />
              </marker>
            </defs>
            {view.edges.map(({ from, to, x1, y1, x2, y2, dashed }) => (
              <path
                key={`${from}:${to}`}
                data-testid={`temporal-edge-${from}-${to}`}
                data-causal={dashed}
                d={`M ${x1} ${y1} C ${(x1 + x2) / 2} ${y1}, ${(x1 + x2) / 2} ${y2}, ${x2} ${y2}`}
                fill="none"
                {...TEMPORAL_EDGE_STYLE}
                strokeDasharray={dashed ? CAUSAL_EDGE_DASHARRAY : undefined}
                markerEnd={`url(#${arrowId})`}
              />
            ))}
          </svg>
          {view.sections.flatMap((section) => {
            const event = view.eventById.get(section.eventId);
            if (!event && section.kind !== "scene") return [];
            const title = event?.title ?? "";
            const ids = view.sectionLanes.get(section.id) ?? [];
            const rowIds = ids.length ? ids : ["__unassigned"];
            return rowIds.map((rowId, index) => (
              <button
                key={`${section.id}:${rowId}`}
                data-draw-group={drawGroups.get(section.id)}
                type="button"
                data-testid={
                  index === 0 ? `temporal-node-${section.id}` : undefined
                }
                aria-pressed={selectedEventId === section.eventId}
                onClick={() => onSelectEvent(section.eventId)}
                className={`absolute z-[1] max-w-64 whitespace-normal rounded border px-2 py-1 text-left text-xs ${selectedEventId === section.eventId ? "border-primary bg-accent text-foreground" : "border-border bg-card text-foreground hover:bg-accent"}`}
                style={{
                  left: view.xFor(section.stage),
                  top: (view.nodeY.get(`${section.id}:${rowId}`) ?? 16) - 9,
                }}
                title={title}
              >
                {section.kind === "scene"
                  ? t("chronicle.extract.scene", "場面：{{title}}", {
                      title:
                        title || t("chronicle.untitledScene", "無題のシーン"),
                    })
                  : title || t("chronicle.untitled", "無題のイベント")}
                {section.borrowedSpan && (
                  <span className="ms-2 rounded bg-muted px-1 text-[10px] text-muted-foreground">
                    {t("chronicle.temporalBorrowed", "借りた")}
                    {calendar &&
                      ` ${formatChronicleDate(Math.floor(section.borrowedSpan.start / 1440), null, "day", calendar, i18n.resolvedLanguage?.startsWith("en") ? "en" : "ja")}–${formatChronicleDate(Math.floor((section.borrowedSpan.end - 1) / 1440), null, "day", calendar, i18n.resolvedLanguage?.startsWith("en") ? "en" : "ja")}`}
                  </span>
                )}
                {drawGroups.has(section.id) && (
                  <span className="ms-2 rounded bg-primary/10 px-1 text-[10px] text-primary">
                    {t("chronicle.temporalDrawGroup", "描くまとまり")}
                  </span>
                )}
                {provisionalEventIds?.has(section.eventId) && (
                  <span className="ms-2 rounded bg-muted px-1 text-[10px] text-muted-foreground">
                    {t(
                      "chronicle.dateOrigin.provisional",
                      "アプリが仮に入れた日付",
                    )}
                  </span>
                )}
              </button>
            ));
          })}
        </div>
        {layout.drawConflicts && layout.drawConflicts.length > 0 && (
          <section
            data-testid="temporal-draw-conflicts"
            className="border-t border-border p-3"
          >
            <h3 className="mb-2 text-xs font-medium text-muted-foreground">
              {t("chronicle.temporalConflict", "食い違い")}
            </h3>
            <div className="flex flex-wrap gap-2">
              {layout.drawConflicts.flatMap((conflict, index) =>
                [conflict.left, conflict.right].flatMap((position) => {
                  const section = view.sections.find(
                    ({ id }) => id === position.id,
                  );
                  const event = section && view.eventById.get(section.eventId);
                  if (!section || !event) return [];
                  return [
                    <button
                      key={`${index}:${position.id}`}
                      type="button"
                      data-testid={`temporal-conflict-${index}-${position.id}`}
                      aria-pressed={selectedEventId === section.eventId}
                      onClick={() => onSelectEvent(section.eventId)}
                      className="max-w-64 whitespace-normal rounded border border-destructive/50 px-2 py-1 text-left text-xs"
                    >
                      <span className="me-1 text-destructive">
                        {t("chronicle.temporalConflictMark", "食い違い")}
                      </span>
                      {section.kind === "scene"
                        ? t("chronicle.extract.scene", "場面：{{title}}", {
                            title:
                              event.title ||
                              t("chronicle.untitledScene", "無題のシーン"),
                          })
                        : event.title ||
                          t("chronicle.untitled", "無題のイベント")}
                      {calendar && (
                        <span className="ms-1 text-[10px] text-muted-foreground">
                          {formatChronicleDate(
                            Math.floor(position.span.start / 1440),
                            null,
                            "day",
                            calendar,
                            i18n.resolvedLanguage?.startsWith("en")
                              ? "en"
                              : "ja",
                          )}
                          –
                          {formatChronicleDate(
                            Math.floor((position.span.end - 1) / 1440),
                            null,
                            "day",
                            calendar,
                            i18n.resolvedLanguage?.startsWith("en")
                              ? "en"
                              : "ja",
                          )}
                        </span>
                      )}
                    </button>,
                  ];
                }),
              )}
            </div>
          </section>
        )}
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
                  className={`max-w-52 truncate rounded border px-2 py-1 text-left text-xs ${selectedEventId === event.id ? "border-primary bg-accent text-foreground" : "border-border bg-card text-foreground hover:bg-accent"}`}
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
