import {
  normalizeEntrySurface,
  trimRustWhiteSpace,
} from "@/features/codex/newEntryName";
import type {
  StructureHealthFindingView,
  StructureHealthListView,
} from "@/lib/structureHealth";
import type { EntrySurfaceRow } from "./structureHealthSurfaces";

export interface SpellingIndex {
  readonly bySurface: ReadonlyMap<
    string,
    { readonly entryIds: ReadonlySet<string>; readonly display: string }
  >;
  readonly surfacesByEntrySet: ReadonlyMap<string, readonly string[]>;
}

export interface StructureHealthRow {
  readonly heading: string | null;
  readonly count: number;
  readonly disposition: "snoozed" | "confirmed" | "dismissed" | null;
  readonly snoozedUntilMs: number | null;
}

export type StructureHealthHeading =
  | { readonly kind: "named"; readonly name: string }
  | { readonly kind: "countOnly" };

// Rust の collect_entry_surfaces（structure_health.rs）の写し：別名から除外を引き、名前を入れる。
// 空の表記は数えない。#1913 の collectTakenSurfaces と、整った行では同じ集合になる（試験で固定）。
export function buildSpellingIndex(rows: EntrySurfaceRow[]): SpellingIndex {
  const bySurface = new Map<
    string,
    { entryIds: Set<string>; display: string }
  >();

  const add = (surface: string, entryId: string, spelling: string) => {
    const current = bySurface.get(surface);
    if (current) {
      current.entryIds.add(entryId);
      if (compareCodePointStrings(spelling, current.display) < 0) {
        current.display = spelling;
      }
    } else {
      bySurface.set(surface, {
        entryIds: new Set([entryId]),
        display: spelling,
      });
    }
  };

  for (const row of rows) {
    const excluded = new Set(
      row.excludedAliases
        .map(normalizeEntrySurface)
        .filter((surface) => surface !== ""),
    );

    for (const alias of row.aliases) {
      const surface = normalizeEntrySurface(alias);
      if (surface && !excluded.has(surface)) {
        add(surface, row.id, displaySpelling(alias));
      }
    }

    const nameSurface = normalizeEntrySurface(row.name);
    if (nameSurface) add(nameSurface, row.id, displaySpelling(row.name));
  }

  const surfacesByEntrySet = new Map<string, string[]>();
  for (const [surface, { entryIds }] of bySurface) {
    const groupKey = entrySetKey([...entryIds]);
    const surfaces = surfacesByEntrySet.get(groupKey);
    if (surfaces) surfaces.push(surface);
    else surfacesByEntrySet.set(groupKey, [surface]);
  }

  return { bySurface, surfacesByEntrySet };
}

export function headingFor(
  finding: Pick<StructureHealthFindingView, "relatedEntryIds">,
  relatedComplete: boolean,
  index: SpellingIndex,
): StructureHealthHeading {
  if (!relatedComplete || finding.relatedEntryIds.length === 0) {
    return { kind: "countOnly" };
  }

  const surfaces = index.surfacesByEntrySet.get(
    entrySetKey([...finding.relatedEntryIds]),
  );
  if (surfaces?.length !== 1) return { kind: "countOnly" };

  const entry = index.bySurface.get(surfaces[0]);
  if (!entry) return { kind: "countOnly" };
  return { kind: "named", name: entry.display };
}

/** 行と、その行の注意の位置（view.findings の添字）。判断の呼び出しの引数を引くためだけに使う。 */
export interface StructureHealthRowEntry {
  readonly row: StructureHealthRow;
  readonly findingIndex: number;
}

export function buildRows(
  view: StructureHealthListView,
  index: SpellingIndex,
): StructureHealthRow[] {
  return buildRowEntries(view, index).map((entry) => entry.row);
}

export function buildRowEntries(
  view: StructureHealthListView,
  index: SpellingIndex,
): StructureHealthRowEntry[] {
  const rows = view.findings.flatMap((finding, inputOrder) => {
    if (finding.kind !== "ambiguous-identity") return [];
    const heading = headingFor(finding, view.relatedComplete, index);
    return [
      {
        row: {
          heading: heading.kind === "named" ? heading.name : null,
          count: finding.relatedEntryIds.length,
          disposition: finding.disposition,
          snoozedUntilMs: finding.snoozedUntilMs,
        },
        inputOrder,
      },
    ];
  });

  const namedRows = rows
    .filter((item) => item.row.heading !== null)
    .sort((left, right) => {
      const headingOrder = compareCodePointStrings(
        left.row.heading ?? "",
        right.row.heading ?? "",
      );
      return headingOrder || left.inputOrder - right.inputOrder;
    });
  const countOnlyRows = rows.filter((item) => item.row.heading === null);
  return [...namedRows, ...countOnlyRows].map((item) => ({
    row: item.row,
    findingIndex: item.inputOrder,
  }));
}

function displaySpelling(text: string): string {
  return trimRustWhiteSpace(text).normalize("NFC");
}

function entrySetKey(entryIds: string[]): string {
  return JSON.stringify([...new Set(entryIds)].sort(compareCodePointStrings));
}

function compareCodePointStrings(left: string, right: string): number {
  const leftPoints = [...left].map(
    (character) => character.codePointAt(0) ?? 0,
  );
  const rightPoints = [...right].map(
    (character) => character.codePointAt(0) ?? 0,
  );
  const length = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < length; index += 1) {
    const difference = leftPoints[index] - rightPoints[index];
    if (difference !== 0) return difference;
  }
  return leftPoints.length - rightPoints.length;
}
