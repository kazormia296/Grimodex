import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ChronicleCodexVisibility } from "@/../electron/shared/mastraRead/ports";
import i18next from "@/lib/i18n";

// データソースを mock し、executor の orchestration（XPROJ fail-closed・整形）を検証する。
const treeState = {
  projectId: "p1" as string,
  hydratedProjectId: "p1" as string | null,
  hydratedWorkspaceOpenRevision: 1,
  nodes: [{ id: "s1", title: "シーン1" }] as { id: string; title: string }[],
  activeSceneId: "s1" as string | null,
};
const hiddenCodex = vi.hoisted(() => ({
  listCodexIdsHiddenFromAi: vi.fn(
    async (_input: {
      entryIds: readonly string[];
      projectId?: string | null;
      sceneId?: string | null;
    }) => new Set<string>(),
  ),
  listCodexIdsHiddenFromAiWithEvidence:
    vi.fn<
      (input: {
        entryIds: readonly string[];
        projectId: string;
        sceneId?: string | null;
      }) => Promise<ChronicleCodexVisibility>
    >(),
}));
const phase = {
  projectEpoch: 1,
  sceneTimeIndex: {},
  resolutionMode: "reading",
};
vi.mock("@/features/tree/treeStore", () => ({
  readScenePhase: () => phase,
  useTreeStore: { getState: () => treeState },
}));
const listNodes = vi.hoisted(() => vi.fn());
vi.mock("@/features/tree/api", () => ({ listNodes }));
const sceneOrder = vi.hoisted(() =>
  vi.fn(
    () =>
      new Map([
        ["s1", 0],
        ["s2", 1],
      ]),
  ),
);
vi.mock("@/features/codex/phaseResolver", () => ({
  computeGlobalSceneOrder: sceneOrder,
}));
vi.mock("@/features/codex/context/codexHiddenFromAi", () => hiddenCodex);

const events: unknown[] = [];
const participants: unknown[] = [];
const sceneEvents: unknown[] = [];
const relations: unknown[] = [];
let calendarRow: unknown = null;
const codexEntries: { id: string; name: string; version?: number }[] = [];
const selectCodexNames = vi.fn(async () =>
  codexEntries.map((row) => ({ version: 1, ...row })),
);
vi.mock("@/db/client", () => ({
  db: { select: () => ({ from: () => ({ where: selectCodexNames }) }) },
}));

vi.mock("@/features/chronicle/api", () => ({
  listEvents: vi.fn(async () => events),
  listEventParticipantsForProject: vi.fn(async () => participants),
  listSceneEventsForProject: vi.fn(async () => sceneEvents),
  listEventRelations: vi.fn(async () => relations),
  getProjectCalendar: vi.fn(async () => calendarRow),
}));
import * as chronicleApi from "@/features/chronicle/api";
import {
  createLegacyChronicleReadContext,
  LEGACY_CHRONICLE_READ_CONTEXT,
} from "./chronicleReadContext";
import {
  listEventsTool,
  getEventDetailTool,
  getCharacterTimelineTool,
  getChronicleStateTool,
} from "./chronicleReadTools";
import { invalidateChronicleToolCache } from "./chronicleToolCache";

it("旧経路でも AI 用の前後登録だけは壊れた行の省略を指定する", async () => {
  const invoke = vi
    .spyOn(await import("@/lib/tauri"), "invoke")
    .mockResolvedValue({
      orders: [],
      skippedBroken: 0,
    });
  try {
    await LEGACY_CHRONICLE_READ_CONTEXT.listAuthorOrders?.("p1");
    expect(invoke).toHaveBeenCalledExactlyOnceWith(
      "narrative_author_order_list",
      {
        projectId: "p1",
        skipBrokenRows: true,
      },
    );
  } finally {
    invoke.mockRestore();
  }
});

function ev(p: Record<string, unknown>): Record<string, unknown> {
  return {
    id: p.id,
    projectId: "p1",
    title: p.title ?? p.id,
    note: p.note ?? null,
    ordinal: p.ordinal ?? "a0",
    primaryCodexId: p.primaryCodexId ?? null,
    locationCodexId: p.locationCodexId ?? null,
    startTime: p.startTime ?? null,
    endTime: p.endTime ?? null,
    startMinute: p.startMinute ?? null,
    endMinute: p.endMinute ?? null,
    startGranularity:
      p.startGranularity ?? (p.startTime != null ? "day" : "none"),
    endGranularity: p.endGranularity ?? "none",
    precision: "exact",
    kind: p.kind ?? "generic",
    revealSceneId: p.revealSceneId ?? null,
    createdAt: "",
    updatedAt: "",
  };
}

/** 12ヶ月×30日・startYear 1000 の暦行（暦整形の startDate 検証用）。 */
function calWithMonths(): Record<string, unknown> {
  return {
    projectId: "p1",
    daysPerYear: 360,
    seasonBoundaries: "[]",
    startYear: 1000,
    months: JSON.stringify(
      Array.from({ length: 12 }, (_, i) => ({ name: `${i + 1}月`, days: 30 })),
    ),
    weekdayNames: "[]",
    weekdayStartIndex: 0,
    leapRule: '{"kind":"none"}',
    ageReckoning: "full",
    eras: "[]",
    reform: "null",
    timezone: "null",
    lunarTzMinutes: 480,
    createdAt: "",
    updatedAt: "",
  };
}

beforeEach(() => {
  treeState.projectId = "p1";
  treeState.hydratedProjectId = "p1";
  treeState.hydratedWorkspaceOpenRevision = 1;
  treeState.activeSceneId = "s1";
  events.length = 0;
  participants.length = 0;
  sceneEvents.length = 0;
  relations.length = 0;
  calendarRow = null;
  codexEntries.length = 0;
  // ターン内共有キャッシュをテスト間で持ち越さない（runAgentLoop の毎ターン破棄相当）。
  invalidateChronicleToolCache();
  vi.mocked(chronicleApi.listEvents).mockClear();
  vi.mocked(chronicleApi.listSceneEventsForProject).mockClear();
  selectCodexNames.mockClear();
  hiddenCodex.listCodexIdsHiddenFromAiWithEvidence.mockReset();
  hiddenCodex.listCodexIdsHiddenFromAi.mockReset();
  hiddenCodex.listCodexIdsHiddenFromAi.mockResolvedValue(new Set());
});

describe("the chronicle hidden-id port", () => {
  it("reads the live scene for every call and returns the resolver's set unchanged", async () => {
    const hidden = new Set(["c-hidden"]);
    hiddenCodex.listCodexIdsHiddenFromAi.mockResolvedValue(hidden);

    const first =
      await LEGACY_CHRONICLE_READ_CONTEXT.chronicle.listHiddenCodexIds("p1", [
        "c-hidden",
        "c-visible",
      ]);
    treeState.activeSceneId = "s2";
    const second =
      await LEGACY_CHRONICLE_READ_CONTEXT.chronicle.listHiddenCodexIds("p1", [
        "c-hidden",
      ]);

    expect(first).toBe(hidden);
    expect(second).toBe(hidden);
    expect(hiddenCodex.listCodexIdsHiddenFromAi).toHaveBeenCalledTimes(2);
    expect(hiddenCodex.listCodexIdsHiddenFromAi).toHaveBeenNthCalledWith(1, {
      entryIds: ["c-hidden", "c-visible"],
      projectId: "p1",
      sceneId: "s1",
    });
    expect(hiddenCodex.listCodexIdsHiddenFromAi).toHaveBeenNthCalledWith(2, {
      entryIds: ["c-hidden"],
      projectId: "p1",
      sceneId: "s2",
    });
  });

  it("propagates resolver failures", async () => {
    const error = new Error("resolver failed");
    hiddenCodex.listCodexIdsHiddenFromAi.mockRejectedValueOnce(error);

    await expect(
      LEGACY_CHRONICLE_READ_CONTEXT.chronicle.listHiddenCodexIds("p1", ["id"]),
    ).rejects.toBe(error);
  });

  it("keeps the turn scene for reveal and hidden reads after the live scene changes", async () => {
    const context = createLegacyChronicleReadContext("s1");
    treeState.nodes = [
      { id: "s1", title: "シーン1" },
      { id: "s2", title: "シーン2" },
    ];
    treeState.activeSceneId = "s2";
    hiddenCodex.listCodexIdsHiddenFromAi.mockResolvedValue(new Set(["c1"]));

    expect(context.getTreeState().activeSceneId).toBe("s1");
    const hidden = await context.chronicle.listHiddenCodexIds("p1", ["c1"]);

    expect(hidden).toEqual(new Set(["c1"]));
    expect(hiddenCodex.listCodexIdsHiddenFromAi).toHaveBeenCalledWith({
      entryIds: ["c1"],
      projectId: "p1",
      sceneId: "s1",
    });
  });
});

describe("renderer Chronicle exposure", () => {
  it.each([
    [listEventsTool, {}],
    [getEventDetailTool, { eventId: "event" }],
    [getCharacterTimelineTool, { codexId: "character" }],
    [getChronicleStateTool, {}],
  ] as const)(
    "passes includeSourceBasis and keeps the cached name's version at the turn scene (%#)",
    async (tool, input) => {
      events.push(
        ev({ id: "event", primaryCodexId: "character", startTime: 1 }),
      );
      sceneEvents.push({ sceneId: "s1", eventId: "event" });
      codexEntries.push({ id: "character", name: "Old", version: 1 });
      const plain = await tool(input);
      codexEntries[0] = { id: "character", name: "New", version: 2 };
      treeState.activeSceneId = "s2";
      hiddenCodex.listCodexIdsHiddenFromAiWithEvidence.mockResolvedValue({
        hidden: new Set(),
        evidence: {
          rows: [{ id: "character", version: 2 }],
          texts: new Map([
            ["character", { released: true, appliedPhaseIds: ["phase"] }],
          ]),
          phases: [{ id: "phase", version: 3 }],
        },
      });
      const { exposure, ...recorded } = await tool(
        input,
        undefined,
        undefined,
        {
          includeSourceBasis: true,
          currentSceneId: "s1",
        },
      );
      expect(recorded).toEqual(plain);
      expect(exposure).toEqual([
        {
          entryId: "character",
          entryVersion: 1,
          released: true,
          appliedPhases: [{ phaseId: "phase", phaseVersion: 3 }],
        },
      ]);
      expect(selectCodexNames).toHaveBeenCalledTimes(1);
      expect(hiddenCodex.listCodexIdsHiddenFromAi).toHaveBeenCalledTimes(1);
      expect(
        hiddenCodex.listCodexIdsHiddenFromAiWithEvidence,
      ).toHaveBeenCalledExactlyOnceWith({
        projectId: "p1",
        sceneId: "s1",
        entryIds: ["character"],
      });
    },
  );

  it.each(["scene", "events"])(
    "drops an empty %s record when only the workspace generation changes",
    async (empty) => {
      const read = () =>
        getChronicleStateTool({}, undefined, undefined, {
          includeSourceBasis: true,
        });
      if (empty === "scene") treeState.activeSceneId = null;
      const plain = await getChronicleStateTool({});
      expect(await read()).toStrictEqual({ ...plain, exposure: [] });
      invalidateChronicleToolCache();
      if (empty === "events") {
        vi.mocked(chronicleApi.listEvents).mockImplementationOnce(async () => {
          treeState.hydratedWorkspaceOpenRevision++;
          return [];
        });
      }
      const pending = read();
      if (empty === "scene") treeState.hydratedWorkspaceOpenRevision++;
      expect(await pending).toStrictEqual(plain);
      expect(treeState.hydratedWorkspaceOpenRevision).toBe(2);
    },
  );

  it("does not record an empty event read if another project is hydrated at the turn scene", async () => {
    vi.mocked(chronicleApi.listEvents).mockImplementationOnce(async () => {
      treeState.hydratedProjectId = "p2";
      return [];
    });
    const result = await getChronicleStateTool({}, undefined, undefined, {
      includeSourceBasis: true,
      currentSceneId: "s1",
    });
    expect(result.summary).toBe("No chronicle events");
    expect(result).not.toHaveProperty("exposure");
  });

  describe("get_chronicle_state with live scene visibility", () => {
    const record = (params = {}, resultTokenCap?: number) =>
      getChronicleStateTool(params, undefined, undefined, {
        includeSourceBasis: true,
        resultTokenCap,
      });

    beforeEach(() => {
      const previous = treeState.nodes;
      treeState.nodes = ["s1", "s2"].map((id) => ({
        id,
        title: id,
        nodeType: "scene",
      }));
      events.push(
        ev({
          id: "event",
          startTime: 1,
          primaryCodexId: "late",
          locationCodexId: "place",
        }),
      );
      participants.push({
        eventId: "event",
        codexEntryId: "always",
        role: null,
      });
      sceneEvents.push({ sceneId: "s1", eventId: "event" });
      codexEntries.push(
        { id: "late", name: "Late" },
        { id: "place", name: "Place" },
      );
      const releasedAtS2 = ["late", "place"];
      const hiddenAt = (sceneId?: string | null) =>
        new Set(sceneId === "s2" ? [] : releasedAtS2);
      hiddenCodex.listCodexIdsHiddenFromAi.mockImplementation(
        async ({ sceneId }) => hiddenAt(sceneId),
      );
      hiddenCodex.listCodexIdsHiddenFromAiWithEvidence.mockImplementation(
        async ({ sceneId, entryIds }) => {
          const hidden = hiddenAt(sceneId);
          return {
            hidden,
            evidence: {
              rows: entryIds.map((id) => ({ id, version: 1 })),
              texts: new Map(
                entryIds
                  .filter((id) => !hidden.has(id))
                  .map((id) => [
                    id,
                    releasedAtS2.includes(id)
                      ? { released: true, appliedPhaseIds: ["phase"] }
                      : { released: false },
                  ]),
              ),
              phases: [{ id: "phase", version: 1 }],
            },
          };
        },
      );
      return () => {
        treeState.nodes = previous;
      };
    });

    it("reads the live scene and its hidden set after a switch during the recorder import", async () => {
      const baseline = await getChronicleStateTool({});
      expect(baseline.content).toMatchObject({
        characters: [{ codexId: "always", location: null }],
      });
      const first = record();
      treeState.activeSceneId = "s2";
      const stale = await first;
      expect(stale).toStrictEqual(await getChronicleStateTool({}));
      expect(stale.content).toMatchObject({
        time: { source: "proxy" },
        characters: expect.arrayContaining([
          expect.objectContaining({ codexId: "late", location: "Place" }),
        ]),
      });
      expect(stale).not.toHaveProperty("exposure");
    });

    it("does not resume recording when hydration recovers after the parallel reads", async () => {
      vi.mocked(chronicleApi.listEventRelations).mockImplementationOnce(
        async () => {
          treeState.hydratedProjectId = null;
          return [];
        },
      );
      const order = sceneOrder.getMockImplementation()!;
      sceneOrder.mockImplementationOnce(() => {
        treeState.hydratedProjectId = treeState.projectId;
        return order();
      });
      const result = await record({ sceneId: "s1" }, 1000);
      expect(treeState.hydratedProjectId).toBe("p1");
      expect(result).not.toHaveProperty("exposure");
      expect(hiddenCodex.listCodexIdsHiddenFromAi).toHaveBeenCalledTimes(1);
    });

    it("keeps the snapshot without exposure if hydration is lost during visibility", async () => {
      const baseline = await getChronicleStateTool({});
      const visibility = hiddenCodex.listCodexIdsHiddenFromAiWithEvidence;
      const resolve = visibility.getMockImplementation()!;
      visibility.mockImplementationOnce(async (input) => {
        treeState.hydratedProjectId = null;
        return resolve(input);
      });
      expect(await record()).toStrictEqual(baseline);
      expect(visibility).toHaveBeenCalledTimes(1);
    });

    it.each([undefined, "s1"])(
      "isolates a second call during the parallel reads (turn scene: %s)",
      async (currentSceneId) => {
        const baseline = await getChronicleStateTool({});
        vi.mocked(chronicleApi.listEventRelations).mockImplementationOnce(
          async () => {
            treeState.activeSceneId = "s2";
            const current = await record();
            expect(current.content).toMatchObject({
              characters: expect.arrayContaining([
                expect.objectContaining({ codexId: "late", location: "Place" }),
              ]),
            });
            expect(
              current.exposure?.map(({ entryId }) => entryId).sort(),
            ).toEqual(["always", "late", "place"]);
            return [];
          },
        );
        const first = await getChronicleStateTool({}, undefined, undefined, {
          includeSourceBasis: true,
          currentSceneId,
        });
        const live = await getChronicleStateTool({ sceneId: "s1" });
        expect(live.content).not.toEqual(baseline.content);
        expect(first).toStrictEqual(currentSceneId ? baseline : live);
        expect(treeState.activeSceneId).toBe("s2");
      },
    );

    it.each(["s1", null])(
      "uses the turn scene %s, not the requested or later scene, even when reading evidence",
      async (active) => {
        treeState.activeSceneId = active;
        const params = { sceneId: "s2" };
        const baseline = await getChronicleStateTool(params);
        invalidateChronicleToolCache();
        // 並列読みの照合後、可視性 port の呼び出し直前に切り替える。
        const order = sceneOrder.getMockImplementation()!;
        sceneOrder.mockImplementationOnce(() => {
          treeState.activeSceneId = "s2";
          return order();
        });
        const stale = await getChronicleStateTool(
          params,
          undefined,
          undefined,
          {
            includeSourceBasis: true,
            currentSceneId: active,
            resultTokenCap: 1000,
          },
        );
        expect(stale).toStrictEqual(baseline);
        expect(stale).not.toHaveProperty("exposure");
        expect(
          hiddenCodex.listCodexIdsHiddenFromAiWithEvidence,
        ).toHaveBeenCalledExactlyOnceWith({
          projectId: "p1",
          sceneId: active,
          entryIds: ["always", "late", "place"],
        });
      },
    );

    it("reads the live scene at the evidence port, not the requested scene", async () => {
      treeState.activeSceneId = "s2";
      const params = { sceneId: "s2" };
      const order = sceneOrder.getMockImplementation()!;
      sceneOrder.mockImplementationOnce(() => {
        treeState.activeSceneId = "s1";
        return order();
      });
      const result = await record(params, 1000);
      expect(result).toStrictEqual(await getChronicleStateTool(params));
      expect(result.content).toMatchObject({
        characters: [{ codexId: "always", location: null }],
      });
      expect(
        hiddenCodex.listCodexIdsHiddenFromAiWithEvidence,
      ).toHaveBeenCalledExactlyOnceWith({
        projectId: "p1",
        sceneId: "s1",
        entryIds: ["always", "late", "place"],
      });
    });

    it("formats dates in the live language without recording after a switch", async () => {
      calendarRow = calWithMonths();
      const language = i18next.language;
      try {
        i18next.language = "ja";
        const baseline = await getChronicleStateTool({});
        const { exposure, ...recorded } = await record();
        expect(recorded).toStrictEqual(baseline);
        expect(exposure).toMatchObject([{ entryId: "always" }]);
        const pending = record();
        i18next.language = "en";
        const current = await pending;
        expect(current).toStrictEqual(await getChronicleStateTool({}));
        expect(current.content).not.toEqual(baseline.content);
        expect(current).not.toHaveProperty("exposure");
      } finally {
        i18next.language = language;
      }
    });

    it("still reads live visibility when no recording was requested", async () => {
      const pending = getChronicleStateTool({});
      treeState.activeSceneId = "s2";
      const result = await pending;
      expect(result.content).toMatchObject({
        characters: expect.arrayContaining([
          expect.objectContaining({ codexId: "late", location: "Place" }),
        ]),
      });
      expect(result).not.toHaveProperty("exposure");
      expect(
        hiddenCodex.listCodexIdsHiddenFromAiWithEvidence,
      ).not.toHaveBeenCalled();
    });
  });

  it("does not add exposure without a project", async () => {
    treeState.projectId = "";
    const result = await listEventsTool({}, undefined, undefined, {
      includeSourceBasis: true,
    });
    expect(result.summary).toBe("No active project");
    expect(result).not.toHaveProperty("exposure");
    expect(selectCodexNames).not.toHaveBeenCalled();
  });
});

describe("listEventsTool", () => {
  it("keeps reveal and hidden decisions at the turn scene after the live scene changes", async () => {
    treeState.nodes = [
      { id: "s1", title: "シーン1" },
      { id: "s2", title: "シーン2" },
    ];
    events.push(ev({ id: "e1", primaryCodexId: "c1", revealSceneId: "s2" }));
    hiddenCodex.listCodexIdsHiddenFromAi.mockResolvedValue(new Set(["c1"]));
    const turnContext = { currentSceneId: treeState.activeSceneId };
    treeState.activeSceneId = "s2";

    const result = await listEventsTool({}, undefined, undefined, turnContext);
    const item = (result.content as { events: Array<Record<string, unknown>> })
      .events[0]!;

    expect(item.revealScene).toEqual({
      id: "s2",
      title: "シーン2",
      revealedToReader: false,
    });
    expect(item.primaryCharacter).toBeNull();
    expect(hiddenCodex.listCodexIdsHiddenFromAi).toHaveBeenCalledWith({
      entryIds: ["c1"],
      projectId: "p1",
      sceneId: "s1",
    });
  });

  it("adds a revealScene mark to list, detail, and character timeline results", async () => {
    events.push(
      ev({
        id: "e1",
        title: "戴冠",
        primaryCodexId: "c1",
        revealSceneId: "s1",
      }),
    );
    codexEntries.push({ id: "c1", name: "アリス" });
    const expected = {
      id: "s1",
      title: "シーン1",
      revealedToReader: true,
    };

    const listed = await listEventsTool({});
    const detail = await getEventDetailTool({ eventId: "e1" });
    const timeline = await getCharacterTimelineTool({ codexId: "c1" });
    expect(
      (listed.content as { events: Array<{ revealScene?: unknown }> }).events[0]
        ?.revealScene,
    ).toEqual(expected);
    expect((detail.content as { revealScene?: unknown }).revealScene).toEqual(
      expected,
    );
    expect(
      (timeline.content as { events: Array<{ revealScene?: unknown }> })
        .events[0]?.revealScene,
    ).toEqual(expected);
  });

  it("primaryCharacter 名を解決して返す＋kind フィルタ", async () => {
    events.push(
      ev({ id: "e1", title: "戴冠", kind: "generic", primaryCodexId: "c1" }),
      ev({ id: "b1", title: "誕生", kind: "birth", primaryCodexId: "c1" }),
    );
    codexEntries.push({ id: "c1", name: "アリス" });

    const all = await listEventsTool({});
    expect((all.content as { events: unknown[] }).events).toHaveLength(2);
    expect(
      (all.content as { events: { primaryCharacter: string }[] }).events[0]
        .primaryCharacter,
    ).toBe("アリス");

    const births = await getContentEvents(
      await listEventsTool({ kind: "birth" }),
    );
    expect(births).toHaveLength(1);
    expect(births[0].title).toBe("誕生");
  });

  it("プロジェクト未設定で fail-closed", async () => {
    treeState.projectId = "";
    const r = await listEventsTool({});
    expect(r.summary).toBe("No active project");
  });

  it("暦設定時に各イベントへ暦整形済み startDate を付す（暦なし/粒度 none は null）", async () => {
    calendarRow = calWithMonths();
    events.push(
      {
        ...ev({ id: "e1", title: "戴冠", startTime: 0 }),
        startGranularity: "day",
      },
      ev({ id: "e2", title: "順序のみ" }), // startTime null / 粒度 none
    );
    const evs = (await listEventsTool({})).content as {
      events: { id: string; startDate: string | null }[];
    };
    expect(evs.events.find((e) => e.id === "e1")?.startDate).toContain(
      "1000年",
    );
    expect(evs.events.find((e) => e.id === "e2")?.startDate).toBeNull();
  });
});

async function getContentEvents(
  r: Awaited<ReturnType<typeof listEventsTool>>,
): Promise<{ title: string }[]> {
  return (r.content as { events: { title: string }[] }).events;
}

describe("getEventDetailTool", () => {
  it("ノートの題は画面と保存設定の両方で許されたものだけを返す", async () => {
    const previous = treeState.nodes;
    const notes = ["n1", "n2", "n3"].map((id) => ({
      id,
      title: id,
      nodeType: "note",
      contextMode: id === "n3" ? "hidden" : "always",
    }));
    treeState.nodes = [...previous, ...notes];
    events.push(ev({ id: "e1" }));
    sceneEvents.push(
      ...["s1", "n1", "n2", "n3"].map((sceneId) => ({
        sceneId,
        eventId: "e1",
      })),
    );
    listNodes.mockResolvedValueOnce(
      notes.map((n) => ({
        ...n,
        contextMode: n.id === "n1" ? "hidden" : "suppress",
      })),
    );
    try {
      const r = await getEventDetailTool({ eventId: "e1" });
      expect(r.content).toMatchObject({
        scenes: [{ sceneId: "s1" }, { sceneId: "n2", title: "n2" }],
      });
      expect(listNodes).toHaveBeenCalledExactlyOnceWith("p1");
      listNodes.mockRejectedValueOnce(new Error("読取失敗"));
      await expect(getEventDetailTool({ eventId: "e1" })).rejects.toThrow(
        "読取失敗",
      );
    } finally {
      treeState.nodes = previous;
    }
  });

  it("プロジェクト外/不明 eventId は not found（XPROJ）", async () => {
    events.push(ev({ id: "e1" }));
    const r = await getEventDetailTool({ eventId: "foreign" });
    expect(r.content).toBeNull();
    expect(r.summary).toBe("Event not found");
  });

  it("参加者・紐づきシーン・因果を名前付きで返す", async () => {
    events.push(
      ev({
        id: "e1",
        title: "毒殺",
        primaryCodexId: "c1",
        locationCodexId: "loc1",
      }),
      ev({ id: "e2", title: "王の死" }),
    );
    participants.push({ eventId: "e1", codexEntryId: "c2", role: "実行犯" });
    sceneEvents.push({ sceneId: "s1", eventId: "e1" });
    relations.push({ causeId: "e1", effectId: "e2" });
    codexEntries.push(
      { id: "c1", name: "アリス" },
      { id: "c2", name: "ボブ" },
      { id: "loc1", name: "城" },
    );

    const r = await getEventDetailTool({ eventId: "e1" });
    const c = r.content as {
      primaryCharacter: string;
      location: string;
      participants: { name: string; role: string }[];
      scenes: { title: string }[];
      relations: { cause: string; effect: string }[];
    };
    expect(c.primaryCharacter).toBe("アリス");
    expect(c.location).toBe("城");
    expect(c.participants).toEqual([
      { codexId: "c2", name: "ボブ", role: "実行犯" },
    ]);
    expect(c.scenes).toEqual([{ sceneId: "s1", title: "シーン1" }]);
    expect(c.relations).toEqual([{ cause: "毒殺", effect: "王の死" }]);
  });

  it("暦設定時に startDate/endDate を暦整形して付す（粒度 none/暦なしは null）", async () => {
    calendarRow = calWithMonths();
    events.push({
      ...ev({ id: "e1", title: "祭", startTime: 0, endTime: 90 }),
      startGranularity: "day",
      endGranularity: "day",
    });
    const c = (await getEventDetailTool({ eventId: "e1" })).content as {
      startDate: string | null;
      endDate: string | null;
    };
    expect(c.startDate).toContain("1000年"); // day0 = 1000年1月1日
    expect(c.endDate).toContain("1000年4月1日"); // day90 = 4月1日
  });
});

describe("getCharacterTimelineTool", () => {
  it("関与イベントを作中順＋各時点年齢で返す", async () => {
    calendarRow = {
      projectId: "p1",
      daysPerYear: 360,
      seasonBoundaries: "[]",
      createdAt: "",
      updatedAt: "",
    };
    events.push(
      ev({
        id: "b",
        title: "誕生",
        kind: "birth",
        primaryCodexId: "c1",
        startTime: 0,
        ordinal: "a0",
      }),
      ev({
        id: "e1",
        title: "初陣",
        primaryCodexId: "c1",
        startTime: 360,
        ordinal: "a2",
      }),
      ev({ id: "e2", title: "祝祭", startTime: 720, ordinal: "a4" }),
    );
    participants.push({ eventId: "e2", codexEntryId: "c1", role: null });
    codexEntries.push({ id: "c1", name: "アリス" });

    const r = await getCharacterTimelineTool({ codexId: "c1" });
    const c = r.content as {
      character: string;
      events: { title: string; ageAtEvent: number | null }[];
    };
    expect(c.character).toBe("アリス");
    expect(c.events.map((e) => e.title)).toEqual(["誕生", "初陣", "祝祭"]);
    expect(c.events.find((e) => e.title === "初陣")?.ageAtEvent).toBe(1);
    expect(c.events.find((e) => e.title === "祝祭")?.ageAtEvent).toBe(2);
  });

  it("codexId 無しは引数エラー", async () => {
    const r = await getCharacterTimelineTool({});
    expect(r.summary).toContain("codexId");
  });
});

describe("ターン内共有キャッシュ", () => {
  it("同一ターンの複数 read ツールで listEvents / codex 名をロードし直さない", async () => {
    events.push(ev({ id: "e1", title: "戴冠" }));
    sceneEvents.push({ sceneId: "s1", eventId: "e1" });
    codexEntries.push({ id: "c1", name: "アリス" });

    await listEventsTool({});
    await getEventDetailTool({ eventId: "e1" });
    await getChronicleStateTool({});

    expect(vi.mocked(chronicleApi.listEvents)).toHaveBeenCalledTimes(1);
    expect(
      vi.mocked(chronicleApi.listSceneEventsForProject),
    ).toHaveBeenCalledTimes(1);
    expect(selectCodexNames).toHaveBeenCalledTimes(1);
  });
});

describe("getChronicleStateTool", () => {
  it("sceneId 省略時は activeSceneId を使い構造化スナップショットを返す", async () => {
    events.push(
      ev({
        id: "e1",
        title: "戴冠",
        ordinal: "a1",
        startTime: 1,
        startGranularity: "day",
      }),
    );
    sceneEvents.push({ sceneId: "s1", eventId: "e1" });
    codexEntries.push({ id: "c1", name: "アリス" });

    const r = await getChronicleStateTool({});
    const snap = r.content as {
      time: { source: string };
      recentEvents: unknown[];
    };
    expect(snap.time.source).toBe("stamped");
    expect(r.summary).toContain("stamped");
  });

  it("events 0 件は明示メッセージ", async () => {
    const r = await getChronicleStateTool({});
    expect(r.content).toBeNull();
    expect(r.summary).toBe("No chronicle events");
  });

  it("eras 付き暦で formattedDate に元号が載る（calendarFromRow 一本化で欠落解消）", async () => {
    const months = JSON.stringify(
      Array.from({ length: 12 }, (_, i) => ({ name: `${i + 1}月`, days: 30 })),
    );
    calendarRow = {
      projectId: "p1",
      daysPerYear: 360,
      seasonBoundaries: "[]",
      startYear: 1000,
      months,
      weekdayNames: "[]",
      weekdayStartIndex: 0,
      leapRule: '{"kind":"none"}',
      ageReckoning: "full",
      eras: '[{"name":"明治","startYear":1000}]',
      reform: "null",
      timezone: "null",
      lunarTzMinutes: 480,
      createdAt: "",
      updatedAt: "",
    };
    // day0 = 暦年 1000 = 明治1年。粒度 day のイベントを stamp してアンカーを日付付きに。
    events.push({
      ...ev({ id: "e1", title: "戴冠", ordinal: "a1", startTime: 0 }),
      startGranularity: "day",
      startMinute: null,
      endGranularity: "none",
      endMinute: null,
    });
    sceneEvents.push({ sceneId: "s1", eventId: "e1" });

    const r = await getChronicleStateTool({});
    const snap = r.content as { time: { formattedDate: string | null } };
    // 旧 parseCalendar は eras を捨てるため "1000年1月1日"（元号なし）になっていた。
    expect(snap.time.formattedDate).toContain("明治");
  });
});
