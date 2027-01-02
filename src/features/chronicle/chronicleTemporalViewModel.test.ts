import { describe, expect, expectTypeOf, it } from "vitest";
import {
  buildChronicleSceneOrder,
  buildChronicleTemporalViewModel,
  initialChronicleTemporalViewMode,
  resolveChronicleTemporalMode,
} from "./chronicleTemporalViewModel";
import type { ChronicleTemporalInputsV1 } from "@/lib/chronicleTemporalInputs";
import { buildChronicleTemporalViewLayout } from "./chronicleTemporalViewLayout";
import { MAIN_LINE_REFS, scopeDefaultAxes } from "@/lib/sceneScopeDefault";

const primaryAxis = scopeDefaultAxes(MAIN_LINE_REFS);
const calendar = {
  startYear: 1,
  daysPerYear: 365,
  months: [],
  seasonBoundaries: [],
};

function event(
  id: string,
  startTime: number | null,
  precision = "exact",
  ordinal = "a0",
) {
  return {
    eventId: id,
    ordinal,
    startTime,
    startMinute: null,
    startGranularity: startTime === null ? "none" : "day",
    endTime: null,
    endMinute: null,
    endGranularity: "none",
    precision,
    linkedSceneIds: [],
    version: 1,
    createdAt: "",
    updatedAt: "",
  };
}

const inputs: ChronicleTemporalInputsV1 = {
  projectId: "p",
  scenes: [
    {
      sceneId: "dated-scene",
      storyTimeOrder: "a1",
      chronicleStartTime: 2,
      chronicleStartMinute: null,
      chronicleStartGranularity: "day",
      chronicleEndTime: null,
      chronicleEndMinute: null,
      chronicleEndGranularity: "none",
      chroniclePrecision: "exact",
      queryIdentity: primaryAxis,
      version: 1,
      updatedAt: "",
    },
    {
      sceneId: "undated-scene",
      storyTimeOrder: "a2",
      chronicleStartTime: null,
      chronicleStartMinute: null,
      chronicleStartGranularity: "none",
      chronicleEndTime: null,
      chronicleEndMinute: null,
      chronicleEndGranularity: "none",
      chroniclePrecision: "unknown",
      queryIdentity: primaryAxis,
      version: 1,
      updatedAt: "",
    },
  ],
  events: [
    event("known-a", 1, "exact", "z-last"),
    event("known-b", 3, "exact", "a-first"),
    event("unknown", 4, "unknown"),
    event("undated", null, "unknown"),
  ],
  calendar: null,
};

describe("buildChronicleTemporalViewModel", () => {
  it("opens before/after first when no event has a date", () => {
    expect(
      initialChronicleTemporalViewMode({
        ...inputs,
        events: [event("undated", null)],
      }),
    ).toBe("beforeAfter");
    expect(initialChronicleTemporalViewMode(inputs)).toBe("date");
  });

  it("keeps the first mode for a scope when inputs later gain a date", () => {
    const undated = { ...inputs, events: [event("undated", null)] };
    const dated = { ...inputs, events: [event("dated", 3)] };
    const initial = resolveChronicleTemporalMode(null, "scope-a", undated);
    expect(initial?.mode).toBe("beforeAfter");
    expect(resolveChronicleTemporalMode(initial, "scope-a", dated)).toBe(
      initial,
    );
    expect(resolveChronicleTemporalMode(initial, "scope-b", dated)?.mode).toBe(
      "date",
    );
  });

  it("uses causal relations as evidence and stores disconnected unknown dates", () => {
    const result = buildChronicleTemporalViewModel(
      inputs,
      [{ causeId: "known-a", effectId: "undated" }],
      calendar,
    );
    expect(result.storageEventIds).toEqual(["unknown"]);
    expect(result.sections.map(({ id }) => id)).toContain("undated");
    expect(result.sections.find(({ id }) => id === "undated")?.stage).toBe(1);
  });

  it("keeps a scene section in the view when no event row exists", () => {
    const sceneOnly = {
      ...inputs,
      events: [],
      scenes: [inputs.scenes[1]],
    };
    const layout = buildChronicleTemporalViewModel(sceneOnly, [], calendar);
    const view = buildChronicleTemporalViewLayout(
      [],
      layout,
      [],
      { left: 0, width: 800 },
      true,
    );
    expect(view.sections.map(({ id }) => id)).toEqual(["undated-scene"]);
    expect(view.edges).toEqual([]);
  });

  it("includes undated scenes without changing dated scene positions or using event ordinals", () => {
    const result = buildChronicleTemporalViewModel(inputs, [], calendar);
    expect(result.sections.map(({ id }) => id)).toContain("dated-scene");
    expect(result.sections.map(({ id }) => id)).toContain("undated-scene");
    expect(
      result.sections.find(({ id }) => id === "known-a")?.reasons,
    ).toContainEqual({ kind: "日付", id: "event:known-a|scene:dated-scene" });
  });

  it("時間軸のない場面も作中順に並べ、日付の段と線には加えない", () => {
    const [dated, undated] = inputs.scenes;
    const mixed = {
      ...inputs,
      scenes: [
        dated,
        { ...undated, sceneId: "unset", storyTimeOrder: null },
        { ...undated, queryIdentity: null, storyTimeOrder: "a0" },
      ],
    };
    const nodes = mixed.scenes.map(({ sceneId, storyTimeOrder }, i) => ({
      id: sceneId,
      title: sceneId,
      projectId: inputs.projectId,
      nodeType: "scene" as const,
      sortOrder: `a${i}`,
      storyTimeOrder,
      parentId: null,
      synopsis: null,
      intent: null,
      status: null,
      storyTimeLabel: null,
      povCharacterId: null,
      locationId: null,
      charCount: 0,
      createdAt: "",
      updatedAt: "",
    }));
    const { visible, all } = buildChronicleSceneOrder(mixed, [
      ...nodes,
      { ...nodes[0], id: "hidden" },
    ]);
    expect(all.map(({ id }) => id)).toEqual([
      "undated-scene",
      "dated-scene",
      "hidden",
      "unset",
    ]);
    expect(visible.map(({ id }) => id)).toEqual([
      "undated-scene",
      "dated-scene",
      "unset",
    ]);
    const result = buildChronicleTemporalViewModel(mixed, [], calendar);
    expect(result.sections.map(({ id }) => id)).toContain("unset");
    expect(result.sections.map(({ id }) => id)).not.toContain("undated-scene");
    expect(result.sections.find(({ id }) => id === "dated-scene")?.stage).toBe(
      buildChronicleTemporalViewModel(
        { ...inputs, scenes: [dated] },
        [],
        calendar,
      ).sections.find(({ id }) => id === "dated-scene")?.stage,
    );
  });

  describe("描く結びの作中時刻", () => {
    const scene = (
      id: string,
      start: number | null,
      end: number | null = null,
    ) => ({
      ...inputs.scenes[0],
      sceneId: id,
      storyTimeOrder: null,
      chronicleStartTime: start,
      chronicleStartGranularity: start === null ? "none" : "day",
      chronicleEndTime: end,
      chronicleEndGranularity: end === null ? "none" : "day",
    });
    const draw = (id: string, start: number | null, ...ids: string[]) => ({
      ...event(id, start, start === null ? "unknown" : "exact"),
      linkedSceneIds: ids,
      linkedSceneLinks: ids.map((sceneId) => ({
        sceneId,
        kind: "draw" as const,
      })),
    });
    const span = (start: number, end = start) => ({
      start: start * 1440,
      end: (end + 1) * 1440,
    });
    const layout = (
      events: ChronicleTemporalInputsV1["events"],
      scenes: ChronicleTemporalInputsV1["scenes"],
    ) =>
      buildChronicleTemporalViewModel(
        { ...inputs, events, scenes },
        [],
        calendar,
      );

    it("場面の期間を出来事が借り、場面の前後の線も引き継ぐ", () => {
      const e = draw("e", null, "s");
      const s = scene("s", 2, 4);
      const snapshot = structuredClone({ e, s });
      const result = layout([event("a", 1), e, event("b", 5)], [s]);
      expect(result.storageEventIds).toEqual([]);
      const borrower = result.sections.find(({ id }) => id === "e");
      expect(borrower).toMatchObject({
        stage: 1,
        borrowedSpan: span(2, 4),
        reasons: expect.arrayContaining([
          expect.objectContaining({ kind: "間に起きる" }),
        ]),
      });
      expect(
        result.sections.find(({ id }) => id === "s")?.reasons,
      ).toContainEqual(borrower!.reasons[0]);
      expect({ e, s }).toEqual(snapshot);
      expectTypeOf(borrower!.borrowedSpan).toEqualTypeOf<
        { start: number; end: number } | undefined
      >();
      expect(Object.keys(borrower!.borrowedSpan!).sort()).toEqual([
        "end",
        "start",
      ]);
    });

    it("場面は描く出来事の最早の開始から最遅の終わりまでを借りる", () => {
      const wide = {
        ...draw("wide", 4, "s"),
        endTime: 7,
        endGranularity: "day",
      };
      const early = draw("early", 2, "s");
      const result = layout([early, wide], [scene("s", null)]);
      expect(result.sections.find(({ id }) => id === "s")).toMatchObject({
        borrowedSpan: span(2, 7),
        reasons: [{ kind: "間に起きる" }, { kind: "間に起きる" }],
      });
      expect(layout([wide, early], [scene("s", null)])).toEqual(result);
      expect(layout([early], [scene("s", null)]).sections).toContainEqual(
        expect.objectContaining({ id: "s", borrowedSpan: span(2) }),
      );
    });

    it("おおよその時刻を借りても段を増やさず、貸し手の見込みの段に置く", () => {
      const result = layout(
        [draw("e", null, "s"), event("a", 1), event("b", 2), event("c", 3)],
        [{ ...scene("s", 2), chroniclePrecision: "approx" }],
      );
      expect(result.sections.find(({ id }) => id === "s")?.stage).toBe(1);
      expect(result.sections.find(({ id }) => id === "e")).toMatchObject({
        stage: 1,
        reasons: [{ kind: "間に起きる" }],
      });
    });

    it("両方の日付を保ち、一部でも重なる期間は食い違いにしない", () => {
      const overlap = {
        ...draw("e", 1, "s"),
        endTime: 2,
        endGranularity: "day",
      };
      const result = layout(
        [overlap, draw("late", 5, "s")],
        [scene("s", 2, 4)],
      );
      expect(result.sections.every((section) => !section.borrowedSpan)).toBe(
        true,
      );
      expect(result.drawConflicts).toEqual([
        {
          eventId: "late",
          left: { id: "event:late", span: span(5) },
          right: { id: "scene:s", span: span(2, 4) },
        },
      ]);
      expect(result.sections.find(({ id }) => id === "s")?.stage).toBe(1);
    });

    it("複数の場面の共通期間だけを借り、重ならなければどちらも選ばない", () => {
      const e = draw("e", null, "b", "a");
      const a = scene("a", 1, 3);
      expect(layout([e], [a, scene("b", 3, 5)]).sections).toContainEqual(
        expect.objectContaining({ id: "e", borrowedSpan: span(3) }),
      );
      const disjoint = [a, scene("b", 4)];
      const result = layout([e], disjoint);
      expect(result.drawConflicts).toEqual([
        {
          eventId: "e",
          left: { id: "scene:a", span: span(1, 3) },
          right: { id: "scene:b", span: span(4) },
        },
      ]);
      expect(result.storageEventIds).toEqual([]);
      expect(result.sections.find(({ id }) => id === "e")?.state).toBe("決定");
      expect(
        layout([draw("e", null, "a", "b")], [...disjoint].reverse()),
      ).toEqual(result);
    });

    it.each(["touch", "unclassified"] as const)(
      "%s は種類の無い入力と同じ結果になる",
      (kind) => {
        const scenes = [scene("s", 1), scene("empty", null)];
        const events = [draw("e", null, "s"), draw("dated", 3, "empty", "s")];
        expect(
          layout(
            events.map((row) => ({
              ...row,
              linkedSceneLinks: row.linkedSceneLinks.map(({ sceneId }) => ({
                sceneId,
                kind,
              })),
            })),
            scenes,
          ),
        ).toEqual(
          layout(
            events.map(({ linkedSceneLinks: _, ...row }) => row),
            scenes,
          ),
        );
      },
    );

    it("不明の日付も借りた位置も前後の根拠にせず、借りた位置を別の結びへ渡さない", () => {
      const result = layout(
        [draw("e", null, "s", "empty"), event("a", 1)],
        [
          { ...scene("s", 2), chroniclePrecision: "unknown" },
          scene("empty", null),
        ],
      );
      expect(
        result.sections.find(({ id }) => id === "e")?.borrowedSpan,
      ).toEqual(span(2));
      expect(result.sections.find(({ id }) => id === "empty")).toMatchObject({
        kind: "scene",
        reasons: [],
      });
      expect(
        result.sections
          .flatMap(({ reasons }) => reasons)
          .some(({ kind }) => kind === "日付"),
      ).toBe(false);
    });
  });

  it("builds the 1,000-event screen model within two seconds", () => {
    const large: ChronicleTemporalInputsV1 = {
      ...inputs,
      scenes: [],
      events: Array.from({ length: 1000 }, (_, index) =>
        event(
          `event-${String(index).padStart(4, "0")}`,
          index,
          "exact",
          `o${1000 - index}`,
        ),
      ),
    };
    const started = performance.now();
    const result = buildChronicleTemporalViewModel(large, [], calendar);
    const elapsedMs = performance.now() - started;
    console.info(
      `Chronicle temporal 1,000-event model: ${elapsedMs.toFixed(1)} ms`,
    );
    expect(result.sections).toHaveLength(1000);
  });
});
