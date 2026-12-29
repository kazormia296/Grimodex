import type { Binding } from "@/features/editor/sceneMeta/sceneScopeTypes";
import {
  temporalTimelineKey,
  type TemporalTimelineRef,
} from "@/features/narrative-extraction/temporal/timeline";
import { borrowedAxis } from "./eventTimeAxisOrder";
import type { EventTemporalDomainRow } from "./eventTemporalAdapter";
import type { SceneTemporalDomainRow } from "./sceneTemporalAdapter";
import { timeAxisKey } from "./timeAxisKey";

export type AuthorTimeAxisRow =
  | Pick<SceneTemporalDomainRow, "sceneId" | "queryIdentity">
  | Pick<EventTemporalDomainRow, "linkedSceneIds">;

export function isPrimaryAuthorAxis(
  identity: Binding["queryIdentity"],
): boolean {
  if (timeAxisKey(identity)?.kind === "primary") return true;
  const { timeline, worldline, narrativeLayer } = identity;
  return [timeline, worldline, narrativeLayer].every(
    (axis) =>
      axis.kind === "unresolved" &&
      (axis.reason === "legacy-axis-unknown" || axis.reason === "author-unset"),
  );
}

export function authorTimeAxis(
  row: AuthorTimeAxisRow,
  sceneIdentities: ReadonlyMap<string, Binding["queryIdentity"]>,
): TemporalTimelineRef | null {
  if ("sceneId" in row) {
    return (
      timeAxisKey(row.queryIdentity) ??
      (isPrimaryAuthorAxis(row.queryIdentity)
        ? ({ kind: "primary" } as const)
        : null)
    );
  }
  const linked = row.linkedSceneIds
    .map((id) => sceneIdentities.get(id))
    .filter((identity): identity is NonNullable<typeof identity> => !!identity);
  if (row.linkedSceneIds.every((id) => !sceneIdentities.has(id)))
    return { kind: "primary" };
  const first = timeAxisKey(linked[0]);
  if (isPrimaryAuthorAxis(linked[0]) && linked.every(isPrimaryAuthorAxis))
    return { kind: "primary" };
  if (
    !first ||
    !borrowedAxis(
      {
        ...row,
        linkedSceneIds: row.linkedSceneIds.filter((id) =>
          sceneIdentities.has(id),
        ),
      } as unknown as EventTemporalDomainRow,
      sceneIdentities,
    )
  )
    return null;
  return first;
}

export function sameAuthorTimeAxis(
  left: AuthorTimeAxisRow,
  right: AuthorTimeAxisRow,
  sceneIdentities: ReadonlyMap<string, Binding["queryIdentity"]>,
): boolean {
  const a = authorTimeAxis(left, sceneIdentities);
  const b = authorTimeAxis(right, sceneIdentities);
  return !!a && !!b && temporalTimelineKey(a) === temporalTimelineKey(b);
}
