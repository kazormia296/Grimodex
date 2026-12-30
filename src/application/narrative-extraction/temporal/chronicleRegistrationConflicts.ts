import { temporalTimelineKey } from "@/features/narrative-extraction/temporal/timeline";
import { MAIN_LINE_REFS, scopeDefaultAxes } from "@/lib/sceneScopeDefault";
import { authorTimeAxis } from "./authorTimeAxis";
import type { ChronicleTemporalLayoutInput } from "./chronicleTemporalLayout";
import { compareStartDates } from "./eventTimeAxisOrder";
import { sceneTimeAxisOrder } from "./sceneTimeAxisOrder";

type Graph = Map<string, string[]>;

function hasPath(graphs: readonly Graph[], from: string, to: string): boolean {
  const pending = [from];
  const visited = new Set(pending);
  while (pending.length) {
    const current = pending.pop()!;
    for (const graph of graphs) {
      for (const next of graph.get(current) ?? []) {
        if (next === to) return true;
        if (visited.has(next)) continue;
        visited.add(next);
        pending.push(next);
      }
    }
  }
  return false;
}

function link(graph: Graph, from: string, to: string) {
  const next = graph.get(from);
  if (next) next.push(to);
  else graph.set(from, [to]);
}

/**
 * 日付・場面の順・因果・ほかの登録と合わない登録の id。
 *
 * 画面の段組みは登録を順に置くため判定には使わず、日付・場面の順・因果の線を先に置いてから、
 * 登録を作成の古い順に調べる。日付の線と輪になる場面の順の線、それまでの線と輪になる因果の線は
 * 置かない（輪があると、それを通る道で誤って判定する）。場面の順の線は隣り合う場面の間だけなので、
 * 置けなかった線があっても順が切れないように、登録の端の場面どうしの線も置く。日付と場面の順は同じ時間軸の中だけで比べ、因果と登録は
 * 時間軸をまたいで扱う。日付などの線だけで同じ前後が言える登録は、因果と直接逆向きの時を
 * 除いて矛盾にしない（線どうしの食い違いは登録のせいではない）。
 */
export function findChronicleRegistrationConflicts(
  input: Omit<ChronicleTemporalLayoutInput, "timeAxisKey">,
): Set<string> {
  const identities = new Map(
    input.scenes.map(({ id, timeAxis }) => [id, timeAxis]),
  );
  const primaryIdentity = scopeDefaultAxes(MAIN_LINE_REFS);
  const known = new Set<string>();
  const base: Graph = new Map();

  const datedByAxis = new Map<
    string,
    { id: string; date: Parameters<typeof compareStartDates>[0] }[]
  >();
  const addDated = (
    axis: string,
    id: string,
    date: Parameters<typeof compareStartDates>[0],
  ) => {
    const rows = datedByAxis.get(axis);
    if (rows) rows.push({ id, date });
    else datedByAxis.set(axis, [{ id, date }]);
  };
  for (const event of input.events) {
    known.add(event.id);
    const axis = authorTimeAxis(
      { linkedSceneIds: event.linkedSceneIds },
      identities,
    );
    if (axis && event.hasDate && event.certainty === "確定")
      addDated(temporalTimelineKey(axis), event.id, event.start);
  }
  const orderedScenes = [];
  for (const scene of input.scenes) {
    known.add(scene.id);
    const axis = authorTimeAxis(
      { sceneId: scene.id, queryIdentity: scene.timeAxis },
      identities,
    );
    if (!axis) continue;
    if (scene.date && scene.certainty === "確定")
      addDated(temporalTimelineKey(axis), scene.id, scene.date);
    orderedScenes.push({
      sceneId: scene.id,
      queryIdentity: axis.kind === "primary" ? primaryIdentity : scene.timeAxis,
      storyTimeOrder: scene.sceneTimeAxisOrder,
    });
  }

  for (const rows of datedByAxis.values()) {
    for (let i = 0; i < rows.length; i++)
      for (let j = i + 1; j < rows.length; j++) {
        const order = compareStartDates(
          rows[i].date,
          rows[j].date,
          input.calendar,
        );
        if (order === "before") link(base, rows[i].id, rows[j].id);
        if (order === "after") link(base, rows[j].id, rows[i].id);
      }
  }
  const addUnlessCycle = (before: string, after: string) => {
    if (!hasPath([base], after, before)) link(base, before, after);
  };
  const ends = new Set(
    input.registrations.flatMap((row) => [row.beforeId, row.afterId]),
  );
  for (const [before, after] of [
    ...sceneTimeAxisOrder(orderedScenes),
    ...sceneTimeAxisOrder(
      orderedScenes.filter(({ sceneId }) => ends.has(sceneId)),
    ),
  ])
    addUnlessCycle(before, after);
  const causal: Graph = new Map();
  for (const { causeEventId, resultEventId } of [...input.causalRelations].sort(
    (a, b) =>
      a.causeEventId.localeCompare(b.causeEventId) ||
      a.resultEventId.localeCompare(b.resultEventId),
  )) {
    if (!known.has(causeEventId) || !known.has(resultEventId)) continue;
    addUnlessCycle(causeEventId, resultEventId);
    link(causal, causeEventId, resultEventId);
  }

  const conflicts = new Set<string>();
  const accepted: Graph = new Map();
  for (const { id, beforeId, afterId } of [...input.registrations].sort(
    (a, b) => a.createdOrder - b.createdOrder || a.id.localeCompare(b.id),
  )) {
    if (!known.has(beforeId) || !known.has(afterId)) continue;
    if (
      causal.get(afterId)?.includes(beforeId) ||
      (!hasPath([base], beforeId, afterId) &&
        hasPath([base, accepted], afterId, beforeId))
    )
      conflicts.add(id);
    else link(accepted, beforeId, afterId);
  }
  return conflicts;
}
