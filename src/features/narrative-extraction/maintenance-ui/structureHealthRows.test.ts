import { describe, expect, it } from "vitest";
import type {
  StructureHealthFindingView,
  StructureHealthListView,
} from "@/lib/structureHealth";
import type { CodexMatchRow } from "@/features/codex/codexMatchTargets";
import { collectTakenSurfaces } from "@/features/codex/newEntryName";
import {
  buildRows,
  buildSpellingIndex,
  headingFor,
} from "./structureHealthRows";
import type { EntrySurfaceRow } from "./structureHealthSurfaces";

const FINDING_ID_A = "a".repeat(64);
const FINDING_ID_B = "b".repeat(64);

function surfaceRow(
  id: string,
  name: string,
  aliases: string[] = [],
  excludedAliases: string[] = [],
): EntrySurfaceRow {
  return { id, name, aliases, excludedAliases };
}

function finding(
  patch: Partial<StructureHealthFindingView> = {},
): StructureHealthFindingView {
  return {
    findingId: FINDING_ID_A,
    kind: "ambiguous-identity",
    subjectKind: "entry",
    subjectId: "entry-a",
    otherRuleId: null,
    state: "active",
    version: 1,
    disposition: null,
    snoozedUntilMs: null,
    relatedEntryIds: ["entry-a", "entry-b"],
    ...patch,
  };
}

function view(
  findings: StructureHealthFindingView[],
  relatedComplete = true,
): StructureHealthListView {
  return {
    lineage: "internal-snapshot",
    uncheckedEntryCount: 0,
    relatedComplete,
    unrecordedCount: 0,
    findings,
    nextCursor: null,
  };
}

describe("headingFor", () => {
  it("shows the display spelling without Rust whitespace and in NFC", () => {
    const index = buildSpellingIndex([
      surfaceRow("entry-a", "\u3000Cafe\u0301\u3000"),
      surfaceRow("entry-b", "\u3000Cafe\u0301\u3000"),
    ]);

    expect(headingFor(finding(), true, index)).toEqual({
      kind: "named",
      name: "Caf\u00e9",
    });
  });

  it("names a spelling when exactly one spelling has the same entry set", () => {
    const index = buildSpellingIndex([
      surfaceRow("entry-a", "A"),
      surfaceRow("entry-b", "B"),
      surfaceRow("entry-c", "Elsewhere"),
      surfaceRow("entry-d", "Elsewhere too"),
      surfaceRow("entry-a", "A", ["Shared"]),
      surfaceRow("entry-b", "B", ["Shared"]),
    ]);

    expect(headingFor(finding(), true, index)).toEqual({
      kind: "named",
      name: "Shared",
    });
  });

  it("uses count only when two spellings have the same entry set", () => {
    const index = buildSpellingIndex([
      surfaceRow("entry-a", "A", ["Shared"]),
      surfaceRow("entry-b", "B", ["Shared"]),
      surfaceRow("entry-a", "A", ["Pair"]),
      surfaceRow("entry-b", "B", ["Pair"]),
    ]);

    expect(headingFor(finding(), true, index)).toEqual({ kind: "countOnly" });
  });

  it("uses count only when no spelling has the same entry set", () => {
    const index = buildSpellingIndex([
      surfaceRow("entry-x", "X"),
      surfaceRow("entry-y", "Y"),
    ]);

    expect(headingFor(finding(), true, index)).toEqual({ kind: "countOnly" });
  });

  it("groups case-only spelling variants and chooses the codepoint-smallest display", () => {
    const index = buildSpellingIndex([
      surfaceRow("entry-a", "alice", ["Alice"]),
    ]);

    expect(index.bySurface.get("alice")).toEqual({
      entryIds: new Set(["entry-a"]),
      display: "Alice",
    });
    expect(
      headingFor(finding({ relatedEntryIds: ["entry-a"] }), true, index),
    ).toEqual({ kind: "named", name: "Alice" });
  });

  it("uses count only whenever related entries are incomplete", () => {
    const index = buildSpellingIndex([
      surfaceRow("entry-a", "A", ["Shared"]),
      surfaceRow("entry-b", "B", ["Shared"]),
    ]);

    expect(headingFor(finding(), false, index)).toEqual({ kind: "countOnly" });
  });

  it("uses count only for an empty related set", () => {
    const index = buildSpellingIndex([]);
    const emptyFinding = finding({ relatedEntryIds: [] });

    expect(headingFor(emptyFinding, true, index)).toEqual({
      kind: "countOnly",
    });
    expect(buildRows(view([emptyFinding]), index)).toEqual([
      {
        heading: null,
        count: 0,
        disposition: null,
        snoozedUntilMs: null,
      },
    ]);
  });

  it("drops excluded aliases while keeping a name even when it matches an excluded alias", () => {
    const index = buildSpellingIndex([
      surfaceRow(
        "entry-a",
        "Same",
        ["Same", "Only alias"],
        ["Same", "Only alias"],
      ),
    ]);

    expect(index.bySurface.has("only alias")).toBe(false);
    expect(index.bySurface.get("same")).toEqual({
      entryIds: new Set(["entry-a"]),
      display: "Same",
    });
  });
});

describe("buildRows", () => {
  it("sorts named rows by codepoint and appends count-only rows in received order", () => {
    const index = buildSpellingIndex([
      surfaceRow("entry-a", "Zulu"),
      surfaceRow("entry-b", "Zulu"),
      surfaceRow("entry-c", "Apple"),
      surfaceRow("entry-d", "Apple"),
    ]);
    const rows = buildRows(
      view([
        finding({ findingId: FINDING_ID_A, relatedEntryIds: ["missing-1"] }),
        finding({
          findingId: FINDING_ID_B,
          relatedEntryIds: ["entry-a", "entry-b"],
        }),
        finding({ findingId: "c".repeat(64), relatedEntryIds: ["missing-2"] }),
        finding({
          findingId: "d".repeat(64),
          relatedEntryIds: ["entry-c", "entry-d"],
        }),
      ]),
      index,
    );

    expect(rows.map((row) => row.heading)).toEqual([
      "Apple",
      "Zulu",
      null,
      null,
    ]);
    expect(rows.slice(2).map((row) => row.count)).toEqual([1, 1]);
  });

  it("does not put finding ids into its return value", () => {
    const index = buildSpellingIndex([]);
    const rows = buildRows(
      view([
        finding({ findingId: FINDING_ID_A, relatedEntryIds: ["missing"] }),
      ]),
      index,
    );

    expect(JSON.stringify(rows)).not.toContain(FINDING_ID_A);
  });

  it("omits findings of other kinds", () => {
    const index = buildSpellingIndex([]);
    const rows = buildRows(
      view([
        finding(),
        finding({
          findingId: FINDING_ID_B,
          kind: "generic-surface",
        }),
      ]),
      index,
    );

    expect(rows).toHaveLength(1);
  });
});

describe("the surface sets agree with the #1913 new-name rule for well-formed rows", () => {
  it("gives every row the same surfaces as collectTakenSurfaces", () => {
    const rows = [
      surfaceRow("a", "Ana", ["Anna", " ANNA ", "Ana"], ["anna"]),
      surfaceRow("b", "Bo", ["Ana", "", "Ｂｏ"], []),
      surfaceRow("c", "   ", ["Cy"], ["Cy"]),
      surfaceRow("d", "Cy", [], []),
    ];
    const index = buildSpellingIndex(rows);

    for (const row of rows) {
      const fromIndex = [...index.bySurface]
        .filter(([, entry]) => entry.entryIds.has(row.id))
        .map(([surface]) => surface);
      expect(new Set(fromIndex)).toEqual(
        collectTakenSurfaces([toMatchRow(row)]),
      );
    }
  });
});

describe("an incomplete list keeps every attention row", () => {
  it("shows a count-0 row when the readable matches fall below two", () => {
    const listView = view([finding({ relatedEntryIds: [] })], false);
    const rows = buildRows(listView, buildSpellingIndex([]));

    expect(rows).toEqual([
      { heading: null, count: 0, disposition: null, snoozedUntilMs: null },
    ]);
    expect(rows).toHaveLength(listView.findings.length);
  });
});

function toMatchRow(row: EntrySurfaceRow): CodexMatchRow {
  return {
    id: row.id,
    name: row.name,
    type: "character",
    aliases: JSON.stringify(row.aliases),
    excludedAliases: JSON.stringify(row.excludedAliases),
  };
}
