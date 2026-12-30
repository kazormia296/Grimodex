import { hasChronicleDate } from "@/../electron/shared/readDomain/features/chronicle/chronicleSpan";
import type { EventRelationRow } from "@/../electron/shared/readDomain/features/chronicle/eventRows";
import { computeTimelineSceneOrder } from "@/features/timeline/timelineSceneOrder";
import type { TreeNodeData } from "@/features/tree/types";
import type { ChronicleCalendar } from "./chronicleTime";
import type { ChronicleTemporalInputsV1 } from "@/lib/chronicleTemporalInputs";
import type { AuthorOrderRow } from "@/lib/chronicleAuthorOrders";
import { authorOrderRegistrations } from "./chronicleAuthorOrderModel";
import { toChronicleLayoutScene } from "@/application/narrative-extraction/temporal/sceneTemporalAdapter";
import {
  buildChronicleTemporalLayout,
  findChronicleRegistrationConflicts,
  type ChronicleTemporalLayoutInput,
  type ChronicleTemporalLayoutResult,
} from "@/application/narrative-extraction/temporal/chronicleTemporalLayout";

export function initialChronicleTemporalViewMode(
  inputs: ChronicleTemporalInputsV1 | null,
): "date" | "beforeAfter" {
  return inputs?.events.some((event) =>
    hasChronicleDate({
      startTime: event.startTime,
      startMinute: event.startMinute,
      startGranularity: event.startGranularity,
    }),
  )
    ? "date"
    : "beforeAfter";
}

export interface ChronicleTemporalModeState {
  scopeKey: string | null;
  mode: "date" | "beforeAfter";
}

export function resolveChronicleTemporalMode(
  current: ChronicleTemporalModeState | null,
  scopeKey: string | null,
  inputs: ChronicleTemporalInputsV1 | null,
): ChronicleTemporalModeState | null {
  if (!scopeKey || !inputs || current?.scopeKey === scopeKey) return current;
  return { scopeKey, mode: initialChronicleTemporalViewMode(inputs) };
}

/** 段組みとは別に、時間軸の有無を問わず現在の作品の場面を Timeline と同じ順で並べる。 */
export function buildChronicleSceneOrder(
  inputs: ChronicleTemporalInputsV1,
  nodes: TreeNodeData[],
) {
  const live = new Set(inputs.scenes.map(({ sceneId }) => sceneId));
  const { scenes: all } = computeTimelineSceneOrder(nodes, "story", "uniform");
  const visible = all.filter(
    (scene) =>
      scene.projectId === inputs.projectId &&
      !scene.archivedAt &&
      live.has(scene.id),
  );
  return { visible, all };
}

function chronicleTemporalLayoutInput(
  inputs: ChronicleTemporalInputsV1,
  relations: readonly EventRelationRow[],
  calendar: ChronicleCalendar,
  authorOrders: readonly AuthorOrderRow[],
): ChronicleTemporalLayoutInput {
  const scenes = inputs.scenes.flatMap((scene) =>
    scene.queryIdentity
      ? [
          toChronicleLayoutScene({
            sceneId: scene.sceneId,
            queryIdentity: scene.queryIdentity,
            chronicleStartTime: scene.chronicleStartTime,
            chronicleStartMinute: scene.chronicleStartMinute,
            chronicleStartGranularity: scene.chronicleStartGranularity,
            chroniclePrecision: scene.chroniclePrecision,
            storyTimeOrder: scene.storyTimeOrder,
          }),
        ]
      : [],
  );
  const events = inputs.events.map((event) => ({
    id: event.eventId,
    timeAxis: { kind: "primary" } as const,
    start: {
      startTime: event.startTime ?? 0,
      startMinute: event.startMinute,
      startGranularity: event.startGranularity,
    },
    certainty:
      event.precision === "exact"
        ? ("確定" as const)
        : event.precision === "approx"
          ? ("おおよそ" as const)
          : ("不明" as const),
    linkedSceneIds: event.linkedSceneIds,
    hasDate: hasChronicleDate({
      startTime: event.startTime,
      startMinute: event.startMinute,
      startGranularity: event.startGranularity,
    }),
  }));
  return {
    timeAxisKey: { kind: "primary" },
    events,
    scenes,
    registrations: authorOrderRegistrations(authorOrders),
    causalRelations: relations.map(({ causeId, effectId }) => ({
      causeEventId: causeId,
      resultEventId: effectId,
    })),
    calendar,
  };
}

export function buildChronicleTemporalViewModel(
  inputs: ChronicleTemporalInputsV1,
  relations: readonly EventRelationRow[],
  calendar: ChronicleCalendar,
  authorOrders: readonly AuthorOrderRow[] = [],
): ChronicleTemporalLayoutResult {
  return buildChronicleTemporalLayout(
    chronicleTemporalLayoutInput(inputs, relations, calendar, authorOrders),
  );
}

/** 一覧で「矛盾」と出す登録の id。 */
export function findChronicleAuthorOrderConflicts(
  inputs: ChronicleTemporalInputsV1,
  relations: readonly EventRelationRow[],
  calendar: ChronicleCalendar,
  authorOrders: readonly AuthorOrderRow[],
): Set<string> {
  return findChronicleRegistrationConflicts(
    chronicleTemporalLayoutInput(inputs, relations, calendar, authorOrders),
  );
}
