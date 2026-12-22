import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import i18next from "@/lib/i18n";
import {
  getCharacterTimelineTool,
  getChronicleStateTool,
  getEventDetailTool,
  listEventsTool,
} from "./chronicleReadTools";
import { LEGACY_CHRONICLE_READ_CONTEXT } from "./chronicleReadContext";
import { invalidateChronicleToolCache } from "./chronicleToolCache";

// 行だけを差し替え、読む順・作中順・Phase の解決と可視性の両 port は実物を通す。
const during = vi.hoisted(() => ({ events: vi.fn(), phases: vi.fn() }));
vi.mock("@/features/chronicle/api", () => ({
  listEvents: async () => {
    await during.events();
    return [
      {
        id: "event",
        title: "event",
        kind: "generic",
        ordinal: "a0",
        primaryCodexId: "person",
        startTime: 5,
        startMinute: null,
        startGranularity: "day",
        endTime: null,
        precision: "exact",
      },
    ];
  },
  listSceneEventsForProject: async () => [],
  listEventParticipantsForProject: async () => [],
  listEventRelations: async () => [],
  getProjectCalendar: async () => null,
}));
vi.mock("@/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => [
          {
            id: "person",
            name: "Person",
            contextMode: "hidden",
            summary: null,
            version: 1,
          },
        ],
      }),
    }),
  },
}));
vi.mock("@/features/codex/phaseApi", () => ({
  listPhasesByEntryIds: async () => {
    await during.phases();
    return phaseRows;
  },
}));

const release = {
  id: "release",
  entryId: "person",
  anchorNodeId: "B",
  label: "",
  contextModeOverride: "mentioned",
  summaryOverride: null,
  contentOverride: null,
  version: 2,
  createdAt: "",
  updatedAt: "",
};
let phaseRows: (typeof release)[];
function setRelease(enabled: boolean) {
  phaseRows = enabled ? [release] : [];
  usePhaseStore.setState({ phasesByEntry: { person: phaseRows } });
}

function scene(
  id: string,
  sortOrder: string,
  storyTimeOrder: string,
  day: number | null,
): TreeNodeData {
  return {
    id,
    title: id,
    projectId: "default-project",
    nodeType: "scene",
    parentId: null,
    sortOrder,
    storyTimeOrder,
    storyTimeLabel: null,
    status: null,
    synopsis: null,
    intent: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
    createdAt: "",
    updatedAt: "",
    chronicleStartTime: day,
    chronicleStartGranularity: day == null ? "none" : "day",
  };
}

// A は C の 10 日を借りる。B を A の手前へ移すと 1 日を借り、5 日の人物は未来になる。
const nodes = [
  scene("C", "a0", "a0", 10),
  scene("A", "a2", "a2", null),
  scene("B", "a3", "a1", 1),
];
const moved = nodes.map((n) => (n.id === "B" ? { ...n, sortOrder: "a1" } : n));
function moveScene(next = moved) {
  useTreeStore.setState({ nodes: next });
  usePhaseStore.getState().recomputeSceneOrder(next);
}
function reopen() {
  useTreeStore.setState({ hydratedWorkspaceOpenRevision: 2 });
}

beforeEach(() => {
  const language = i18next.language;
  i18next.language = "ja";
  useTreeStore.setState({
    projectId: "default-project",
    hydratedProjectId: "default-project",
    hydratedWorkspaceOpenRevision: 1,
    activeSceneId: "A",
    nodes,
  });
  usePhaseStore.setState({
    projectEpoch: 1,
    sceneTimeIndex: buildSceneTimeIndex(nodes),
    resolutionMode: "reading",
    projectResolutionModeMissing: false,
  });
  setRelease(true);
  invalidateChronicleToolCache();
  during.events.mockReset();
  during.phases.mockReset();
  return () => {
    i18next.language = language;
  };
});

const record = { includeSourceBasis: true, currentSceneId: "A" };

describe.each([
  ["get_chronicle_state", getChronicleStateTool, {}],
  ["list_events", listEventsTool, {}],
  ["get_event_detail", getEventDetailTool, { eventId: "event" }],
  ["get_character_timeline", getCharacterTimelineTool, { codexId: "person" }],
] as const)("%s の記録", (_name, tool, params) => {
  const read = () => tool(params, undefined, undefined, record);

  it("読む順では B より手前、作中順では解除済み。場面 B でも解除済み", async () => {
    const hidden = await read();
    expect(hidden.exposure).toEqual([]);
    expect(JSON.stringify(hidden.content)).not.toContain("Person");
    usePhaseStore.setState({ resolutionMode: "story" });
    const visible = await read();
    expect(JSON.stringify(visible.content)).toContain("Person");
    expect(visible.exposure).toEqual([
      {
        entryId: "person",
        entryVersion: 1,
        released: true,
        appliedPhases: [{ phaseId: "release", phaseVersion: 2 }],
      },
    ]);
    usePhaseStore.setState({ resolutionMode: "reading" });
    const atB = await tool({ ...params, sceneId: "C" }, undefined, undefined, {
      ...record,
      currentSceneId: "B",
    });
    expect(JSON.stringify(atB.content)).toContain("Person");
  });

  it.each(["events", "phases"] as const)(
    "%s の待機中に B→A を A→B に変えてから B の解除 Phase を追加しても、A では非公開",
    async (wait) => {
      const a = scene("A", "a1", "a1", 10);
      const before = [scene("B", "a0", "a0", 1), a];
      moveScene(before);
      setRelease(false);
      const initial = await read();
      expect(initial.exposure).toEqual([]);
      expect(JSON.stringify(initial)).not.toContain("Person");
      invalidateChronicleToolCache();
      during[wait].mockImplementationOnce(() => {
        moveScene([a, scene("B", "a2", "a0", 1)]);
        setRelease(true);
      });
      const result = await read();
      const live = await tool(params);
      expect(JSON.stringify(live)).not.toContain("Person");
      expect(result).not.toHaveProperty("exposure");
      expect(result).toStrictEqual(live);
      expect(await read()).toStrictEqual({ ...live, exposure: [] });
      // 旧索引に新しい Phase を適用した場合だけ人物が出ることも確認する。
      moveScene(before);
      expect(JSON.stringify((await read()).content)).toContain("Person");
    },
  );

  it("場面を動かさずに解除 Phase だけを追加しても、結果は返して記録しない", async () => {
    usePhaseStore.setState({ resolutionMode: "story" });
    setRelease(false);
    during.events.mockImplementationOnce(() => setRelease(true));
    const result = await read();
    expect(JSON.stringify(result.content)).toContain("Person");
    expect(result).toStrictEqual(await tool(params));
    expect((await read()).exposure).toHaveLength(1);
  });

  it.each([
    ["場面移動", moveScene],
    [
      "索引だけ更新",
      () =>
        usePhaseStore.setState({ sceneTimeIndex: buildSceneTimeIndex(moved) }),
    ],
    ["mode", () => usePhaseStore.setState({ resolutionMode: "story" })],
  ] as const)(
    "%s の後の日時と可視性で結果を返し、記録しない",
    async (_label, change) => {
      const initial = await tool(params);
      invalidateChronicleToolCache();
      during.events.mockImplementationOnce(change);
      const result = await read();
      expect(result).not.toStrictEqual(initial);
      expect(result).toStrictEqual(await tool(params));
      expect(result).not.toHaveProperty("exposure");
      expect(during.events).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ["同名の別 workspace", reopen],
    ["project", () => useTreeStore.setState({ projectId: "next" })],
    ["読み込み解除", () => useTreeStore.setState({ hydratedProjectId: null })],
    ["nodes のみ", () => useTreeStore.setState({ nodes: [...nodes] })],
    [
      "turn 固定中の active",
      () => useTreeStore.setState({ activeSceneId: "B" }),
    ],
    [
      "言語",
      () => {
        i18next.language = "en";
      },
    ],
  ] as const)(
    "出来事の待機中に %s が変われば、結果だけを返す",
    async (_label, change) => {
      usePhaseStore.setState({ resolutionMode: "story" });
      const { exposure, ...plain } = await read();
      expect(exposure).toHaveLength(1);
      invalidateChronicleToolCache();
      during.events.mockImplementationOnce(change);
      expect(await read()).toStrictEqual(plain);
      expect(during.events).toHaveBeenCalledTimes(2);
    },
  );

  it("live 入口では記録時だけ、最初の待機前と結果確定時に印を取る", async () => {
    const stamp = vi.spyOn(LEGACY_CHRONICLE_READ_CONTEXT, "readStateStamp");
    try {
      const plain = await tool(params);
      expect(stamp).not.toHaveBeenCalled();
      const pending = tool(params, undefined, undefined, {
        includeSourceBasis: true,
      });
      expect(stamp).toHaveBeenCalledTimes(1);
      during.phases.mockImplementationOnce(() => {
        expect(stamp).toHaveBeenCalledTimes(1);
        reopen();
      });
      expect(await pending).toStrictEqual(plain);
      expect(stamp).toHaveBeenCalledTimes(2);
    } finally {
      stamp.mockRestore();
    }
  });

  it("Phase の待機中に mode が変われば、変更後の判定で返して記録しない", async () => {
    during.phases.mockImplementationOnce(() =>
      usePhaseStore.setState({ resolutionMode: "story" }),
    );
    const result = await read();
    expect(JSON.stringify(result.content)).toContain("Person");
    expect(result).toStrictEqual(await tool(params));
    expect(during.phases).toHaveBeenCalledTimes(2);
  });

  it("import 中に Phase の世代だけ進んでも記録しない", async () => {
    const plain = await tool(params);
    const pending = read();
    usePhaseStore.setState({ projectEpoch: 2 });
    expect(await pending).toStrictEqual(plain);
  });
});

it.each([
  ["場面移動", moveScene],
  ["mode 変更", () => usePhaseStore.setState({ resolutionMode: "story" })],
] as const)(
  "読み込み解除で証拠なしの port に戻っても、%s 後の結果を返す",
  async (_label, change) => {
    const initial = await getChronicleStateTool({});
    invalidateChronicleToolCache();
    during.events.mockImplementationOnce(() => {
      useTreeStore.setState({ hydratedProjectId: null });
      change();
    });
    const result = await getChronicleStateTool(
      {},
      undefined,
      undefined,
      record,
    );
    expect(result.content).not.toEqual(initial.content);
    expect(result).toStrictEqual(await getChronicleStateTool({}));
  },
);

it("場面を動かす前後どちらの完全な状態にも、5 日の人物は出ない", async () => {
  expect((await getChronicleStateTool({})).content).toMatchObject({
    time: { source: "proxy", startTime: 10 },
    characters: [],
  });
  moveScene();
  expect((await getChronicleStateTool({})).content).toMatchObject({
    time: { source: "proxy", startTime: 1 },
    characters: [],
  });
});
