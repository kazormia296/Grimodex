import type {
  CoreChronicleSearchContext,
  CoreTreeNode,
} from "../../mastraRead/ports.js";
import { resolveSnapshotSceneAnchor } from "../features/chronicle/chronicleAnchorByDate.js";
import { chronicleSceneMarker } from "../features/chronicle/chronicleOrder.js";
import type { ChronicleRevealView } from "../features/chronicle/chronicleRevealMark.js";
import {
  formatChronicleDate,
  type ChronicleCalendar,
  type DateLang,
} from "../features/chronicle/chronicleTime.js";
import type {
  EventRow,
  SceneEventRow,
} from "../features/chronicle/eventRows.js";

interface ChronicleToolSceneView extends ChronicleRevealView {
  readonly nodes: readonly CoreTreeNode[];
}

export function readChronicleSceneView(
  ctx: Pick<CoreChronicleSearchContext, "getTreeState" | "chronicle">,
): ChronicleToolSceneView {
  const { nodes, activeSceneId } = ctx.getTreeState();
  return {
    nodes,
    currentSceneId: activeSceneId,
    readingOrder: ctx.chronicle.getReadingOrder(nodes),
  };
}

export interface ChronicleToolSceneData {
  events: EventRow[];
  sceneEvents: SceneEventRow[];
  calendar: ChronicleCalendar | null;
}

export function chronicleToolScene(
  { nodes, currentSceneId, readingOrder }: ChronicleToolSceneView,
  { events, sceneEvents, calendar }: ChronicleToolSceneData,
  lang: DateLang = "ja",
) {
  // 読む順にない場面（archived とその下、場面でない node）は、基準の場面にしない。
  // Main の読み取りの入力（normalizeCurrentSceneId）と、開示の印（W6）にそろえる。
  const scene =
    currentSceneId && readingOrder.has(currentSceneId)
      ? nodes.find((node) => node.id === currentSceneId)
      : undefined;
  const sceneId = scene?.id ?? null;
  const anchor = sceneId
    ? resolveSnapshotSceneAnchor(sceneId, {
        events,
        sceneEvents,
        readingOrder: new Map(readingOrder),
        nodes,
        calendar,
      })
    : null;
  const mark = chronicleSceneMarker({ sceneId, sceneEvents, anchor, calendar });
  const currentScene =
    scene && anchor
      ? {
          id: scene.id,
          title: scene.title,
          time: {
            source: anchor.source,
            startTime: anchor.startTime,
            formattedDate:
              calendar &&
              anchor.startGranularity !== "none" &&
              anchor.startTime != null
                ? formatChronicleDate(
                    anchor.startTime,
                    anchor.startMinute,
                    anchor.startGranularity,
                    calendar,
                    lang,
                  ) || null
                : null,
            precision: anchor.precision,
          },
        }
      : null;
  return {
    currentScene,
    markOf: mark,
    positionOf: (event: EventRow) => mark(event).position,
  };
}
