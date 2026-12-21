import type { UnplacedBeat } from "./unplacedBeatsStore";

export interface UnplacedBeatReconcileRow {
  id: string;
  kind: "same" | "mineOnly" | "savedOnly" | "both";
  mine: UnplacedBeat | null;
  saved: UnplacedBeat | null;
}

function byId(beats: UnplacedBeat[]) {
  return new Map(beats.map((beat) => [beat.id, beat]));
}

// content 内のオブジェクトのキー順だけを揃え、ノードやマークの配列順は保つ。
function sortedKeys(_: string, value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, record[key]]),
  );
}

function beatJson(beat: UnplacedBeat | null): string | null {
  if (beat === null) return null;
  const { beatType, pov, collapsed, content } = beat;
  return JSON.stringify([beatType, pov, collapsed, content], sortedKeys);
}

/** 基点が不明な場合と、既知の基点にその id がない場合を区別する。 */
export function reconcileUnplacedBeats(
  base: UnplacedBeat[] | null,
  mine: UnplacedBeat[],
  saved: UnplacedBeat[],
): UnplacedBeatReconcileRow[] {
  const baseById = byId(base ?? []);
  const mineById = byId(mine);
  const savedById = byId(saved);
  const ids = new Set([
    ...baseById.keys(),
    ...mineById.keys(),
    ...savedById.keys(),
  ]);

  return [...ids].sort().map((id) => {
    const mineBeat = mineById.get(id) ?? null;
    const savedBeat = savedById.get(id) ?? null;
    const mineJson = beatJson(mineBeat);
    const savedJson = beatJson(savedBeat);
    let kind: UnplacedBeatReconcileRow["kind"] = "both";
    if (mineJson === savedJson) {
      kind = "same";
    } else if (base !== null) {
      const baseJson = beatJson(baseById.get(id) ?? null);
      if (savedJson === baseJson) kind = "mineOnly";
      else if (mineJson === baseJson) kind = "savedOnly";
    }
    return { id, kind, mine: mineBeat, saved: savedBeat };
  });
}
