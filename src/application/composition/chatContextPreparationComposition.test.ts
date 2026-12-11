import { readFileSync } from "node:fs";
import { parseAgentRunCheckpointRequest } from "@/../electron/shared/agentRunCheckpointWire";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { EventRow } from "@/features/chronicle/api";
import { debugLog } from "@/lib/debugLog";
import {
  ensureTokenizer,
  getTokenEstimatorFamily,
} from "@/features/chat/contextBuilder";
import type { ChatContextPreparationInput } from "@/application/chat/chatContextPreparation";
import type { CodexEntryPhase } from "@/db/schema";
import type { CodexContextEntry } from "@/features/codex/api";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useTabStore } from "@/features/editor/tabStore";
import {
  useUnplacedBeatsStore,
  type UnplacedBeat,
} from "@/features/editor/beat/unplacedBeatsStore";
import { usePlotThreadStore } from "@/features/plot-threads/plotThreadStore";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";

import type { CodexMatchTarget } from "@/features/codex/codexMatcher";

const m = vi.hoisted(() => ({
  getProjectCalendar: vi.fn(),
  listEventParticipantsForProject: vi.fn(),
  listEventRelations: vi.fn(),
  listEvents: vi.fn(),
  listSceneEventsForProject: vi.fn(),
  listCodexIdsHiddenFromAi: vi.fn(),
  enabled: false,
  treeNode: vi.fn(),
  sceneContent: vi.fn(),
  scenesFull: vi.fn(),
  entries: vi.fn(),
  match: vi.fn(async (input: string, rows: CodexMatchTarget[]) =>
    rows.filter((row) => input.includes(row.name)),
  ),
  phases: vi.fn(),
  details: vi.fn(),
  relations: vi.fn(),
  positions: vi.fn(),
  pinned: vi.fn(),
  edges: vi.fn(),
}));

vi.mock("@/features/chronicle/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/chronicle/api")>()),
  getProjectCalendar: m.getProjectCalendar,
  listEventParticipantsForProject: m.listEventParticipantsForProject,
  listEventRelations: m.listEventRelations,
  listEvents: m.listEvents,
  listSceneEventsForProject: m.listSceneEventsForProject,
}));

vi.mock(
  "@/features/codex/context/codexHiddenFromAi",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/codex/context/codexHiddenFromAi")
    >()),
    listCodexIdsHiddenFromAi: m.listCodexIdsHiddenFromAi,
  }),
);

vi.mock("@/application/chat/agentRunNotifyAvailability", () => ({
  get AGENT_RUN_NOTIFY_ENABLED() {
    return m.enabled;
  },
}));
vi.mock("@/features/tree/api", async (original) => ({
  ...(await original()),
  getNode: m.treeNode,
  loadSceneContent: m.sceneContent,
  loadScenesFull: m.scenesFull,
}));
vi.mock("@/features/project/contextAtoms", async (original) => ({
  ...(await original()),
  fetchProjectContext: async () => ({ title: "航海", language: "ja" }),
}));
vi.mock("@/features/codex/api", async (original) => ({
  ...(await original()),
  listCodexContextMetadata: m.entries,
  listCodexEntriesForContextByIds: async (_project: string, ids: string[]) =>
    (await m.entries()).filter((row: CodexContextEntry) =>
      ids.includes(row.id),
    ),
}));
vi.mock("@/features/codex/phaseApi", async (original) => ({
  ...(await original()),
  listPhasesByEntryIds: async (ids: string[]) =>
    (await m.phases()).filter((phase: CodexEntryPhase) =>
      ids.includes(phase.entryId),
    ),
  listDetailOverridesByPhaseIds: async () => [],
}));
vi.mock("@/features/codex/detailApi", async (original) => ({
  ...(await original()),
  listContextDetailsByEntryIds: m.details,
  listRawDetailValuesByEntryIds: async () => [],
}));
vi.mock("@/features/codex/rustMatcher", async (original) => ({
  ...(await original()),
  findMentionedEntriesAsync: m.match,
}));
vi.mock("@/features/codex/codexRelationApi", async (original) => ({
  ...(await original()),
  listCodexRelations: m.relations,
}));
vi.mock("@/features/map/mapApi", async (original) => ({
  ...(await original()),
  getMapBoard: async () => ({ title: "航海図", projectId: "project-1" }),
  listNodePositions: m.positions,
  listUserEdges: m.edges,
  listFrames: async () => [],
  listStickies: async () => [],
  listAiBranches: async () => [],
}));
vi.mock("@/features/labels/labelApi", async (original) => ({
  ...(await original()),
  listNodeLabels: async () => [],
}));
vi.mock("@/features/foreshadow/api", async (original) => ({
  ...(await original()),
  getSceneForeshadowContext: async () => ({ setups: [], payoffs: [] }),
  listOpenForeshadowsForContext: async () => [],
}));
vi.mock("@/features/chat/chatApi", async (original) => ({
  ...(await original()),
  getSessionForProject: async () => ({ id: "session" }),
  listPinnedCodexEntries: m.pinned,
  listPinnedSnippetEntries: async () => [],
  listPinnedStickyEntries: async () => [],
  listSummaries: async () => [],
}));
vi.mock("@/features/chat/semanticRecall", async (original) => ({
  ...(await original()),
  fetchSemanticRecall: async () => [],
}));

import {
  buildChronicleSnapshotTextForScene,
  chatContextPreparationComposition,
} from "./chatContextPreparationComposition";

function event(overrides: Partial<EventRow> = {}): EventRow {
  return {
    id: "secret-event",
    projectId: "project-1",
    title: "秘密の出来事",
    note: null,
    detail: null,
    ordinal: "a0",
    primaryCodexId: "primary-id",
    laneGroup: null,
    locationCodexId: "location-id",
    startTime: null,
    endTime: null,
    startMinute: null,
    endMinute: null,
    startGranularity: "none",
    endGranularity: "none",
    precision: "exact",
    kind: "generic",
    secret: true,
    revealSceneId: "later-scene",
    version: 1,
    createdAt: "",
    updatedAt: "",
    ...overrides,
  };
}

function setChronicleRows(events: EventRow[]) {
  m.listEvents.mockResolvedValue(events);
  m.listEventParticipantsForProject.mockResolvedValue(
    events.length > 0
      ? [
          {
            eventId: "secret-event",
            codexEntryId: "participant-id",
            role: null,
          },
        ]
      : [],
  );
  m.listSceneEventsForProject.mockResolvedValue([]);
  m.getProjectCalendar.mockResolvedValue(null);
  m.listEventRelations.mockResolvedValue([]);
}

beforeEach(() => {
  vi.clearAllMocks();
  setChronicleRows([event()]);
  m.listCodexIdsHiddenFromAi.mockResolvedValue(new Set());
});

describe("buildChronicleSnapshotTextForScene", () => {
  it("checks all candidate ids, hides hidden people, and includes secret events", async () => {
    // 日付つきの場面と、その前の出来事。hidden が無ければ、人物の名前・id が年表のまとめに出る
    // 入力にする（出ないことの assertion が、そもそも出ない入力で空虚に通らないように）。
    setChronicleRows([
      event({
        startTime: 10,
        startGranularity: "day",
      }),
      event({
        id: "linked-later",
        title: "場面に結び付いた後の出来事",
        primaryCodexId: "linked-person-id",
        startTime: 101,
        startGranularity: "day",
      }),
    ]);
    m.listSceneEventsForProject.mockResolvedValue([
      { sceneId: "scene-1", eventId: "linked-later" },
    ]);
    const sceneNode = {
      id: "scene-1",
      projectId: "project-1",
      parentId: null,
      nodeType: "scene" as const,
      title: "Scene",
      synopsis: null,
      intent: null,
      sortOrder: "a0",
      status: null,
      storyTimeOrder: null,
      storyTimeLabel: null,
      povCharacterId: null,
      locationId: null,
      chronicleStartTime: 100,
      chronicleStartGranularity: "day" as const,
      chroniclePrecision: "exact" as const,
      charCount: 0,
      createdAt: "",
      updatedAt: "",
    };
    const laterSceneNode = {
      ...sceneNode,
      id: "later-scene",
      title: "Later Scene",
      sortOrder: "a1",
      chronicleStartTime: null,
      chronicleStartGranularity: "none" as const,
    };
    const names = () =>
      new Map([
        ["linked-person-id", "Linked Person Name"],
        ["primary-id", "Primary Name"],
        ["location-id", "Location Name"],
        ["participant-id", "Participant Name"],
        ["name-id", "Map Name"],
      ]);
    const build = () =>
      buildChronicleSnapshotTextForScene(
        "project-1",
        "scene-1",
        [sceneNode, laterSceneNode],
        "ja",
        names(),
        ["scene-id"],
        ["mention-id"],
        true,
      );
    const hiddenIds = [
      "linked-person-id",
      "location-id",
      "mention-id",
      "name-id",
      "participant-id",
      "primary-id",
      "scene-id",
    ];

    // 基準：hidden が無ければ、人物の名前・id が出る（この入力は、除去の有無を区別できる）。
    m.listCodexIdsHiddenFromAi.mockResolvedValueOnce(new Set());
    const baseline = await build();
    expect(baseline).toContain("秘密の出来事");
    expect(baseline).toContain("（読者にはまだ明かされていない）");
    for (const value of [
      "Linked Person Name",
      "Primary Name",
      "Participant Name",
      "Location Name",
      "mention-id",
      "scene-id",
    ]) {
      expect(baseline, `baseline must contain ${value}`).toContain(value);
    }

    // hidden を渡すと、同じ入力から、名前も id も消え、出来事は残る。
    m.listCodexIdsHiddenFromAi.mockResolvedValueOnce(new Set(hiddenIds));
    const text = await build();

    expect(m.listCodexIdsHiddenFromAi).toHaveBeenLastCalledWith({
      entryIds: hiddenIds,
      projectId: "project-1",
      sceneId: "scene-1",
    });
    expect(text).toContain("秘密の出来事");
    expect(text).toContain(
      "今の場面に結び付いた出来事:\n- 場面に結び付いた後の出来事（この場面の日付より後）",
    );
    for (const value of [
      ...hiddenIds,
      "Linked Person Name",
      "Primary Name",
      "Location Name",
      "Participant Name",
      "Map Name",
    ]) {
      expect(text).not.toContain(value);
    }
  });

  it("shows neither a hidden place nor an older place when the latest place is hidden", async () => {
    // 見える人物 P の最新の所在が hidden の場所のとき、場所は出ず、より前の（見える）場所にも戻らない。
    // 出来事の locationCodexId を残し、名前の表からだけ落とす設計（DR-CSR-6）を固定する。
    const placeEvent = (id: string, place: string, startTime: number) =>
      event({
        id,
        title: `出来事 ${id}`,
        secret: false,
        primaryCodexId: "person-id",
        locationCodexId: place,
        startTime,
        startGranularity: "day",
        ordinal: id,
      });
    setChronicleRows([
      placeEvent("e-old", "old-place-id", 5),
      placeEvent("e-new", "new-place-id", 10),
    ]);
    m.listEventParticipantsForProject.mockResolvedValue([]);
    const sceneNode = {
      id: "scene-1",
      projectId: "project-1",
      parentId: null,
      nodeType: "scene" as const,
      title: "Scene",
      synopsis: null,
      intent: null,
      sortOrder: "a0",
      status: null,
      storyTimeOrder: null,
      storyTimeLabel: null,
      povCharacterId: null,
      locationId: null,
      chronicleStartTime: 100,
      chronicleStartGranularity: "day" as const,
      chroniclePrecision: "exact" as const,
      charCount: 0,
      createdAt: "",
      updatedAt: "",
    };
    const build = () =>
      buildChronicleSnapshotTextForScene(
        "project-1",
        "scene-1",
        [sceneNode],
        "ja",
        new Map([
          ["person-id", "Person Name"],
          ["old-place-id", "Old Place"],
          ["new-place-id", "New Place"],
        ]),
        [],
        [],
        true,
      );

    // 基準：hidden が無ければ、最新の所在（新しい場所）が出る。
    m.listCodexIdsHiddenFromAi.mockResolvedValueOnce(new Set());
    const baseline = await build();
    expect(baseline).toContain("Person Name");
    expect(baseline).toContain("New Place");
    expect(baseline).not.toContain("Old Place");

    // 最新の場所が hidden：場所は出ず、古い場所にも戻らない。人物は出る。
    m.listCodexIdsHiddenFromAi.mockResolvedValueOnce(new Set(["new-place-id"]));
    const text = await build();
    expect(text).toContain("Person Name");
    expect(text).not.toContain("New Place");
    expect(text).not.toContain("new-place-id");
    expect(text).not.toContain("Old Place");
  });

  it("skips the chronicle summary if hidden Codex resolution fails", async () => {
    m.listCodexIdsHiddenFromAi.mockRejectedValueOnce(new Error("offline"));
    const warn = vi.spyOn(debugLog, "warn").mockImplementation(() => {});

    const text = await buildChronicleSnapshotTextForScene(
      "project-1",
      "scene-1",
      [],
      "ja",
      new Map(),
      [],
      [],
      true,
    );

    expect(text).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      "ChatContextPreparation",
      expect.stringContaining("Chronicle snapshot skipped"),
      expect.anything(),
    );
  });

  it("does not resolve hidden ids when the candidate list is empty", async () => {
    setChronicleRows([]);

    await buildChronicleSnapshotTextForScene(
      "project-1",
      "scene-1",
      [
        {
          id: "scene-1",
          projectId: "project-1",
          parentId: null,
          nodeType: "scene",
          title: "Scene",
          synopsis: null,
          intent: null,
          sortOrder: "a0",
          status: null,
          storyTimeOrder: null,
          storyTimeLabel: null,
          povCharacterId: null,
          locationId: null,
          chronicleStartTime: 1,
          chronicleStartGranularity: "day",
          chroniclePrecision: "exact",
          charCount: 0,
          createdAt: "",
          updatedAt: "",
        },
      ],
      "ja",
      new Map(),
      [],
      [],
      true,
    );

    expect(m.listCodexIdsHiddenFromAi).not.toHaveBeenCalled();
  });
});

const scene: TreeNodeData = {
  id: "scene-1",
  projectId: "project-1",
  parentId: "folder",
  nodeType: "scene",
  title: "現在場面",
  synopsis: null,
  intent: null,
  storyTimeOrder: null,
  storyTimeLabel: null,
  povCharacterId: null,
  locationId: null,
  sortOrder: "a1",
  status: null,
  charCount: 0,
  createdAt: "",
  updatedAt: "",
};
const folder: TreeNodeData = {
  ...scene,
  id: "folder",
  parentId: null,
  nodeType: "folder",
  title: "章",
  sortOrder: "a0",
};
const earlier: TreeNodeData = {
  ...scene,
  id: "earlier",
  sortOrder: "a0",
  title: "前の場面",
};

function codex(
  id: string,
  name: string,
  props: Partial<CodexContextEntry> = {},
): CodexContextEntry {
  return {
    id,
    name,
    projectId: "project-1",
    type: "character",
    parentId: null,
    aliases: null,
    excludedAliases: null,
    summary: "要約",
    content: "",
    tagsCache: null,
    contextMode: "mentioned",
    childrenBudget: "compact",
    sourceChatMessageId: null,
    version: 7,
    createdAt: "",
    updatedAt: "",
    ...props,
  };
}

function prosemirror(text: string, marks?: unknown[]) {
  return JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text, marks }] }],
  });
}

function prepare(overrides: Partial<ChatContextPreparationInput> = {}) {
  return chatContextPreparationComposition.prepare({
    requestId: "test",
    purpose: "send",
    privacy: "private",
    projectId: "project-1",
    sessionId: null,
    effectiveSceneId: scene.id,
    activeSceneId: scene.id,
    activeProjectId: "project-1",
    chatScope: "scene",
    scopeAnchorId: null,
    threadFocus: null,
    mode: "agent",
    agentToolsAvailable: false,
    route: null,
    budget: { contextWindow: 16_384, deliveryMode: "cache" },
    messages: [],
    outgoingUserMessage: "",
    mentionedSceneIds: [],
    mentionedCodexIds: [],
    inputPinnedEntryIds: [],
    excludedAutoEntryIds: [],
    sessionStableCodexIds: [],
    sessionStableContextInitialized: false,
    includeBodies: true,
    includeMapBoard: false,
    mapBoardId: null,
    trackRecallPromote: false,
    allowSceneRecallSeedFallback: false,
    ...overrides,
  });
}

function expectExposure(
  result: Awaited<ReturnType<typeof prepare>>,
  rows: CodexContextEntry[],
  unrecorded: boolean,
) {
  const cache = [...(result.cacheSegments ?? []), result.volatileTail].join(
    "\n",
  );
  for (const row of rows) {
    expect(result.prompt).toContain(row.name);
    expect(cache).toContain(row.name);
    expect(
      result.injectionExposure?.unrecorded ||
        result.injectionExposure?.items.some((item) => item.entryId === row.id),
      row.id,
    ).toBe(true);
  }
  expect(result.injectionExposure?.unrecorded).toBe(unrecorded);
}

describe("最初の送信に採択された Codex の露出", () => {
  beforeAll(async () => {
    const wasm = readFileSync(
      new URL(
        "../../../node_modules/tiktoken/lite/tiktoken_bg.wasm",
        import.meta.url,
      ),
    );
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(new Uint8Array(wasm), {
          headers: { "Content-Type": "application/wasm" },
        }),
    );
    await ensureTokenizer();
    expect(getTokenEstimatorFamily()).toBe("o200k_base");
  });
  afterAll(() => vi.unstubAllGlobals());

  beforeEach(() => {
    m.enabled = true;
    setChronicleRows([]);
    m.treeNode.mockResolvedValue(scene);
    m.sceneContent.mockResolvedValue(prosemirror("原稿。"));
    m.scenesFull.mockResolvedValue(new Map());
    for (const mock of [
      m.entries,
      m.phases,
      m.details,
      m.relations,
      m.positions,
      m.pinned,
      m.edges,
    ])
      mock.mockResolvedValue([]);
    useTreeStore.setState({ nodes: [folder, earlier, scene] });
    usePhaseStore.setState({
      resolutionMode: "reading",
      projectResolutionModeMissing: false,
      sceneTimeIndex: buildSceneTimeIndex([folder, earlier, scene]),
    });
    useTabStore.setState({ tabs: [], activeTabId: null, activeGroupIndex: 0 });
    useUnplacedBeatsStore.setState({ sceneBeats: {} });
    usePlotThreadStore.setState({ threads: [], links: [] });
  });

  it("言及・pin・常時・直下子を版つきで記録し、旗を閉じると送信結果だけ返す", async () => {
    const mention = codex("mention", "海を渡る人");
    const pin = codex("pin", "船を作る人");
    const always = codex("always", "帆を張る人", { contextMode: "always" });
    const child = codex("child", "舵を取る人", { parentId: pin.id });
    m.entries.mockResolvedValue([mention, pin, always, child]);
    m.pinned.mockResolvedValue([
      { ...pin, pinSource: "manual", withChildren: true },
    ]);
    const args = { sessionId: "session", mentionedCodexIds: [mention.id] };
    const withExposure = await prepare(args);
    expectExposure(withExposure, [mention, pin, always, child], false);
    expect(
      withExposure.injectionExposure?.items.map(({ entryId }) => entryId),
    ).toEqual(["always", "child", "mention", "pin"]);
    m.enabled = false;
    const withoutExposure = await prepare(args);
    expect(withoutExposure).not.toHaveProperty("injectionExposure");
    const { injectionExposure: _exposure, ...result } = withExposure;
    expect(result).toEqual(withoutExposure);
  });

  it.each(["scene", "folder"] as const)(
    "%s: 再読の除外は最初から除外した計画・予算・配信文・証跡と一致する",
    async (scope) => {
      const root = codex("root", "公開親", { contextMode: "always" });
      const long = codex("long", "除外名", {
        aliases: '["南北門"]',
        summary: "除外概要",
        content: prosemirror("除外本文"),
      });
      const short = codex("short", "短い別名の候補", { aliases: '["北門"]' });
      const note = codex("note-link", "公開注釈", { type: "note" });
      const child = codex("a-child", "先頭の子", {
        parentId: root.id,
        contextMode: "always",
        summary: "",
      });
      const next = codex("b-child", "次の子", { parentId: root.id });
      const relations = Array.from({ length: 13 }, (_, i) =>
        codex(`rel-${i}`, `関係先[${i}]`),
      );
      const rows = [root, long, short, note, child, next, ...relations];
      const hidden = new Set([long.id, child.id, relations[0]!.id]);
      const saved = rows.map((row) =>
        hidden.has(row.id) ? { ...row, contextMode: "hidden" } : row,
      );
      m.relations.mockResolvedValue(
        relations.map((row) => ({
          fromCodexId: root.id,
          toCodexId: row.id,
          label: "隣接",
          directionality: "directed",
        })),
      );
      m.phases.mockResolvedValue([
        {
          id: "long-body",
          entryId: child.id,
          anchorNodeId: scene.id,
          label: "長文",
          summaryOverride: "",
          contentOverride: prosemirror("合成本文".repeat(2000)),
          contextModeOverride: null,
          version: 1,
        },
      ]);
      m.sceneContent.mockResolvedValue(
        prosemirror("著者のリンク語句", [
          {
            type: "codexSemanticLink",
            attrs: { entryId: note.id, label: "過去名" },
          },
        ]),
      );
      m.scenesFull.mockResolvedValue(
        new Map([
          [
            scene.id,
            {
              content: "",
              unplacedBeatsDoc: JSON.stringify([
                {
                  id: "beat",
                  beatType: "free",
                  pov: long.id,
                  content: [{ type: "text", text: "予定" }],
                },
              ]),
            },
          ],
        ]),
      );
      const { findMentionedEntries } =
        await import("@/features/codex/codexMatcher");
      const args = {
        chatScope: scope,
        effectiveSceneId: scope === "scene" ? scene.id : null,
        scopeAnchorId: scope === "scene" ? null : folder.id,
        includeBodies: scope === "scene",
        outgoingUserMessage: "南北門",
      };
      await m.match.withImplementation(
        async (text, candidates) => findMentionedEntries(text, candidates),
        async () => {
          m.entries.mockResolvedValue(saved);
          const baseline = await prepare(args);
          expect(m.entries).toHaveBeenCalledTimes(2);
          expect(baseline.prompt).toContain(short.name);
          expect(baseline.prompt).toContain(next.name);
          if (scope === "scene") {
            expect(baseline.prompt).toContain(note.name);
            expect(baseline.prompt).toContain(relations[12]!.name);
          } else {
            expect(baseline.prompt).toContain("予定");
            expect(baseline.injectionExposure?.unrecorded).toBe(false);
          }
          m.entries.mockClear().mockResolvedValueOnce(rows);
          const retried = await prepare(args);
          expect(m.entries).toHaveBeenCalledTimes(4);
          expect(retried).toEqual(baseline);
          if (scope === "folder") expect(m.scenesFull).toHaveBeenCalledTimes(3);
          else {
            // 公開のままなら先頭の子の長い Phase 本文で子の枠を使い切る。
            m.entries.mockResolvedValue(rows);
            const visible = await prepare(args);
            expect(visible.prompt).not.toContain(next.name);
            expect(visible.prompt).not.toContain(short.name);
          }
        },
      );
    },
  );

  it.each(["scene", "folder", "codex"] as const)(
    "%s: 再公開された未採用の索引行だけでは送信を止めない",
    async (scope) => {
      const anchor = codex("anchor", "主題", { contextMode: "always" });
      const row = codex("unused", "未使用", { contextMode: "always" });
      const hidden = { ...row, contextMode: "hidden" };
      const args = {
        chatScope: scope,
        effectiveSceneId: scope === "scene" ? scene.id : null,
        scopeAnchorId: scope === "codex" ? anchor.id : folder.id,
      };
      const other = scope === "codex" ? [anchor] : [];
      m.entries.mockResolvedValue([...other, hidden]);
      const baseline = await prepare(args);
      for (const contextMode of ["suppress", "mentioned"]) {
        m.entries
          .mockClear()
          .mockResolvedValueOnce([...other, row])
          .mockResolvedValueOnce([...other, hidden])
          .mockResolvedValue([...other, { ...row, contextMode }]);
        expect(await prepare(args)).toEqual(baseline);
        expect(m.entries).toHaveBeenCalledTimes(4);
      }
    },
  );

  it.each(["scene", "folder"] as const)(
    "%s: 再公開後に実際に採用した固定値は渡さない",
    async (scope) => {
      const pin = codex("pin", "固定", { contextMode: "always" });
      m.pinned.mockResolvedValue([
        { ...pin, pinSource: "manual", withChildren: false },
      ]);
      m.entries
        .mockResolvedValueOnce([pin])
        .mockResolvedValueOnce([{ ...pin, contextMode: "hidden" }])
        .mockResolvedValue([{ ...pin, contextMode: "suppress" }]);
      await expect(
        prepare({
          chatScope: scope,
          sessionId: "session",
          effectiveSceneId: scope === "scene" ? scene.id : null,
          scopeAnchorId: scope === "folder" ? folder.id : null,
        }),
      ).rejects.toThrow(/visibility/);
      expect(m.entries).toHaveBeenCalledTimes(4);
    },
  );

  it.each(["scene", "folder"] as const)(
    "%s: 地図に置いただけなら再公開を使わず、採用された辺の名前なら止める",
    async (scope) => {
      const row = codex("target", "地図の項目", { contextMode: "mentioned" });
      const hidden = { ...row, contextMode: "hidden" };
      const args = {
        chatScope: scope,
        effectiveSceneId: scope === "scene" ? scene.id : null,
        scopeAnchorId: scope === "folder" ? folder.id : null,
        includeMapBoard: true,
        mapBoardId: "board",
      };
      m.positions.mockResolvedValue([
        { id: "a", nodeRefType: "codex", codexEntryId: row.id },
        { id: "b", nodeRefType: "scene", treeNodeId: scene.id },
      ]);
      m.entries.mockResolvedValue([hidden]);
      const baseline = await prepare(args);
      const race = () =>
        m.entries
          .mockResolvedValueOnce([{ ...row, contextMode: "always" }])
          .mockResolvedValueOnce([hidden])
          .mockResolvedValue([row]);
      race();
      expect(await prepare(args)).toEqual(baseline);
      m.edges.mockResolvedValue([
        { fromPositionId: "a", toPositionId: "b", direction: "forward" },
      ]);
      expect((await prepare(args)).prompt).toContain(row.name);
      race();
      await expect(prepare(args)).rejects.toThrow(/visibility/);
    },
  );

  it("再公開された固定候補が L4 の選別で落ちれば送信を止めない", async () => {
    const pin = codex("large-pin", "長い固定項目", {
      contextMode: "suppress",
      summary: "合成概要".repeat(800),
    });
    m.pinned.mockResolvedValue([
      { ...pin, pinSource: "manual", withChildren: false },
    ]);
    const args = {
      sessionId: "session",
      budget: {
        contextWindow: 2048,
        deliveryMode: "plain" as const,
        maxOutputTokens: 100,
      },
    };
    m.entries.mockResolvedValue([pin]);
    const stable = await prepare(args);
    expect(stable.prompt).not.toContain(pin.name);
    expect(
      stable.contextPlan.items.some(({ key }) => key === `codex:${pin.id}`),
    ).toBe(false);
    m.entries
      .mockResolvedValueOnce([pin])
      .mockResolvedValueOnce([{ ...pin, contextMode: "hidden" }]);
    expect(await prepare(args)).toEqual(stable);
  });

  it("FOCUS の本文だけで予算を使い切り、再公開された子の行まで届かない", async () => {
    const focus = codex("focus-trim", "主題", {
      content: prosemirror("長い合成本文".repeat(1200)),
    });
    const child = codex("child-trim", "末尾の合成人物", { parentId: focus.id });
    const hidden = { ...child, contextMode: "hidden" };
    const args = {
      chatScope: "codex" as const,
      effectiveSceneId: null,
      scopeAnchorId: focus.id,
      budget: {
        contextWindow: 2048,
        deliveryMode: "plain" as const,
        maxOutputTokens: 100,
      },
    };
    m.entries.mockResolvedValue([focus, hidden]);
    const baseline = await prepare(args);
    m.entries.mockResolvedValue([focus, child]);
    const stable = await prepare(args);
    expect(stable.prompt).toEqual(baseline.prompt);
    expect(stable.prompt).not.toContain(child.name);
    m.entries
      .mockResolvedValueOnce([focus, { ...child, contextMode: "always" }])
      .mockResolvedValueOnce([focus, hidden]);
    expect((await prepare(args)).prompt).toBe(baseline.prompt);
  });

  it("本文が空でも再公開された場面の視点名を渡さない", async () => {
    const pov = codex("pov", "視点", { contextMode: "always" });
    useTreeStore.setState({
      nodes: [folder, earlier, { ...scene, povCharacterId: pov.id }],
    });
    m.entries
      .mockResolvedValueOnce([pov])
      .mockResolvedValueOnce([{ ...pov, contextMode: "hidden" }])
      .mockResolvedValue([{ ...pov, contextMode: "suppress" }]);
    await expect(prepare()).rejects.toThrow(/visibility/);
    expect(m.entries).toHaveBeenCalledTimes(4);
  });

  it("Codex focus の年表と同じ読みから解除と全適用 Phase の版を記録する", async () => {
    const focus = codex("focus", "航路を記す人", { contextMode: "hidden" });
    m.entries.mockResolvedValue([focus]);
    const phases: CodexEntryPhase[] = [
      {
        id: "release",
        entryId: focus.id,
        anchorNodeId: earlier.id,
        label: "航路の発見",
        contextModeOverride: "mentioned",
        summaryOverride: null,
        contentOverride: null,
        version: 2,
        createdAt: "",
        updatedAt: "",
      },
      {
        id: "later",
        entryId: focus.id,
        anchorNodeId: scene.id,
        label: "航路の開拓",
        contextModeOverride: null,
        summaryOverride: "新しい航路",
        contentOverride: null,
        version: 3,
        createdAt: "",
        updatedAt: "",
      },
    ];
    m.phases.mockResolvedValue(phases);
    const result = await prepare({
      effectiveSceneId: null,
      chatScope: "codex",
      scopeAnchorId: focus.id,
    });
    expectExposure(result, [focus], false);
    expect(result.prompt).toContain("航路の発見");
    expect(result.prompt).toContain("航路の開拓");
    expect(result.injectionExposure?.items).toEqual([
      {
        entryId: focus.id,
        entryVersion: 7,
        released: true,
        appliedPhases: [
          { phaseId: "release", phaseVersion: 2 },
          { phaseId: "later", phaseVersion: 3 },
        ],
      },
    ]);
    // 送り手は、parser を通らない要求を黙って捨てる。集めた値がそのまま通ることを固定する。
    expect(
      parseAgentRunCheckpointRequest({
        operationId: "operation",
        projectId: "project-1",
        expectedWorkspacePath: "/workspace",
        cut: { kind: "injection", ...result.injectionExposure! },
      }),
    ).toBeDefined();
  });

  it.each(["plain", "cache"] as const)(
    "%s の予算を振っても、送った Codex 名の版または未記録の印が残る",
    async (deliveryMode) => {
      const parent = codex("parent", "北天の航路図");
      const child = codex("child", "北天の灯台", { parentId: parent.id });
      const related = codex("related", "南洋の測量隊");
      const tab = codex("tab", "右舷の船大工");
      const pov = codex("pov", "朝番の見張り役");
      const beatPov = codex("beat", "夜番の伝令役");
      const map = codex("map", "西浜の停泊地");
      const chronicle = codex("chronicle", "年表の観測者");
      const rows = [parent, child, related, tab, pov, beatPov, map, chronicle];
      m.entries.mockResolvedValue(rows);
      useTreeStore.setState({
        nodes: [
          folder,
          {
            ...scene,
            povCharacterId: pov.id,
            chronicleStartTime: 100,
            chronicleStartGranularity: "day",
          },
        ],
      });
      useTabStore.setState({
        activeTabId: tab.id,
        tabs: [{ nodeId: tab.id, contentType: "codex", isPreview: false }],
      });
      m.sceneContent.mockResolvedValue(
        prosemirror("長い原稿の一節。".repeat(320)),
      );
      useUnplacedBeatsStore.setState({
        sceneBeats: {
          [scene.id]: [
            {
              id: "beat",
              beatType: "free",
              pov: beatPov.id,
              collapsed: false,
              content: [{ type: "text", text: "出港する" }],
            },
          ],
        },
      });
      m.relations.mockResolvedValue([
        {
          fromCodexId: parent.id,
          toCodexId: related.id,
          label: "協力者",
          directionality: "directed",
        },
      ]);
      m.positions.mockResolvedValue([
        { id: "start", nodeRefType: "codex", codexEntryId: map.id },
        { id: "end", nodeRefType: "scene", treeNodeId: scene.id },
      ]);
      m.edges.mockResolvedValue([
        {
          fromPositionId: "start",
          toPositionId: "end",
          direction: "forward",
        },
      ]);
      setChronicleRows([
        event({
          primaryCodexId: chronicle.id,
          startTime: 10,
          startGranularity: "day",
        }),
      ]);
      m.listEventParticipantsForProject.mockResolvedValue([]);

      for (const focus of [false, true]) {
        const args: Partial<ChatContextPreparationInput> = {
          ...(focus
            ? {
                effectiveSceneId: null,
                chatScope: "codex",
                scopeAnchorId: parent.id,
              }
            : { mentionedCodexIds: [parent.id] }),
          includeMapBoard: true,
          mapBoardId: "board",
        };
        let preparedWindows = 0;
        for (const contextWindow of [
          400, 650, 850, 1050, 1400, 1900, 2600, 4096, 8192, 16384, 65536,
        ]) {
          const input = {
            ...args,
            budget: { contextWindow, deliveryMode, maxOutputTokens: 100 },
          };
          const result = await prepare(input).catch((error: unknown) => {
            // FOCUS の必須部分さえ収まらない窓では送信文字列が生成されない。
            if (!focus || contextWindow === 65_536) throw error;
            expect(error).toMatchObject({
              message: "required focus context exceeds the available budget",
            });
            return null;
          });
          if (!result) continue;
          preparedWindows += 1;
          const sent =
            deliveryMode === "plain"
              ? result.prompt
              : [
                  ...(result.cacheSegments ?? []),
                  result.volatileTail ?? "",
                ].join("\n");
          const exposure = result.injectionExposure;
          expect(exposure).toBeDefined();
          for (const id of result.fullyInjectedIds) {
            expect(
              exposure?.unrecorded ||
                exposure?.items.some(({ entryId }) => entryId === id),
              `${id} / ${contextWindow} / focus=${focus}`,
            ).toBe(true);
          }
          for (const row of rows) {
            if (sent.includes(row.name)) {
              expect(
                exposure?.unrecorded ||
                  exposure?.items.some(({ entryId }) => entryId === row.id),
                `${row.id} / ${contextWindow} / focus=${focus}`,
              ).toBe(true);
            }
          }
          if (contextWindow === 65_536) {
            for (const row of focus
              ? [parent, child, related, tab, map]
              : rows) {
              expect(sent).toContain(row.name);
            }
            m.enabled = false;
            const withoutExposure = await prepare(input);
            m.enabled = true;
            expect(withoutExposure).not.toHaveProperty("injectionExposure");
            const { injectionExposure: _exposure, ...delivery } = result;
            expect(delivery).toEqual(withoutExposure);
          }
        }
        expect(preparedWindows).toBeGreaterThanOrEqual(3);
      }
    },
  );

  // 上の掃引は POV などで常に unrecorded になる。項目の側は印を立てる経路を外して確かめる。
  it.each([false, true])(
    "欠けの印を立てる経路が無い時も、予算を振って送った項目だけを記録する（focus=%s）",
    async (focus) => {
      const parent = codex("parent", "北天の航路図");
      const child = codex("child", "北天の灯台", { parentId: parent.id });
      const other = codex("other", "南洋の測量隊", {
        summary: "長い要約。".repeat(120),
      });
      const tab = codex("tab", "右舷の船大工", {
        content: prosemirror("船体の記録。".repeat(80)),
      });
      const rows = [parent, child, other, tab];
      m.entries.mockResolvedValue(rows);
      useTabStore.setState({
        activeTabId: tab.id,
        tabs: [{ nodeId: tab.id, contentType: "codex", isPreview: false }],
      });
      m.sceneContent.mockResolvedValue(
        prosemirror("長い原稿の一節。".repeat(320)),
      );

      const reached = { complete: false, dropped: false, marked: false };
      for (const contextWindow of [
        400, 650, 850, 1050, 1400, 1900, 2600, 4096, 8192, 16384, 65536,
      ]) {
        const result = await prepare({
          ...(focus
            ? {
                effectiveSceneId: null,
                chatScope: "codex" as const,
                scopeAnchorId: parent.id,
                mentionedCodexIds: [other.id],
              }
            : { mentionedCodexIds: [parent.id, other.id] }),
          budget: {
            contextWindow,
            deliveryMode: "plain",
            maxOutputTokens: 100,
          },
        }).catch((error: unknown) => {
          if (!focus || contextWindow === 65_536) throw error;
          return null;
        });
        if (!result) continue;
        const exposure = result.injectionExposure!;
        const recorded = exposure.items.map(({ entryId }) => entryId);
        for (const id of result.fullyInjectedIds) {
          expect(
            exposure.unrecorded || recorded.includes(id),
            `${id} / ${contextWindow}`,
          ).toBe(true);
        }
        for (const row of rows) {
          const label = `${row.id} / ${contextWindow}`;
          if (result.prompt.includes(row.name)) {
            expect(
              exposure.unrecorded || recorded.includes(row.id),
              label,
            ).toBe(true);
          } else {
            expect(recorded, label).not.toContain(row.id);
            reached.dropped = true;
          }
        }
        if (exposure.unrecorded) reached.marked = true;
        else if (recorded.length > 0) reached.complete = true;
      }
      expect(reached).toEqual({ complete: true, dropped: true, marked: true });
    },
  );

  it("自動展開の子孫を実際に描画した階層から記録する", async () => {
    const parent = codex("parent", "航海士の一族", {
      childrenBudget: "compact",
    });
    const child = codex("child", "母の航海士", { parentId: parent.id });
    const grandchild = codex("grandchild", "孫の航海士", {
      parentId: child.id,
    });
    const overBudget = codex(
      "over-budget",
      "子の予算を超える名前".repeat(500),
      {
        parentId: grandchild.id,
      },
    );
    m.entries.mockResolvedValue([parent, child, grandchild, overBudget]);
    const result = await prepare({ mentionedCodexIds: [parent.id] });
    expect(result.prompt).not.toContain(overBudget.name);
    expect(
      result.injectionExposure?.items.map(({ entryId }) => entryId),
    ).toEqual([child.id, grandchild.id, parent.id]);
    expectExposure(result, [parent, child, grandchild], false);
  });

  it("詳細参照の名前が出た場合に記録の欠けを示す", async () => {
    const ref = codex("ref", "師匠の航海士");
    const source = codex("source", "弟子の航海士", { contextMode: "always" });
    m.entries.mockResolvedValue([source, ref]);
    m.details.mockResolvedValue([
      {
        entryId: source.id,
        definitionId: "mentor",
        fieldName: "師匠",
        fieldType: "codex_reference",
        value: ref.id,
      },
    ]);
    expectExposure(await prepare(), [ref], true);
  });

  it.each([false, true])(
    "関係または相互言及の名前を出すと記録の欠けを示す（相互言及 %s）",
    async (mutual) => {
      const other = codex("other", "別航路にいる人");
      const source = codex(
        mutual ? "mutual-source" : "relation-source",
        "船団を率いる人",
        {
          summary: mutual ? other.name : "要約",
        },
      );
      m.entries.mockResolvedValue([source, other]);
      if (!mutual)
        m.relations.mockResolvedValue([
          {
            fromCodexId: source.id,
            toCodexId: other.id,
            label: "同僚",
            directionality: "directed",
          },
        ]);
      const result = await prepare({
        effectiveSceneId: null,
        chatScope: "codex",
        scopeAnchorId: source.id,
      });
      expectExposure(result, [other], true);
      expect(result.prompt).toContain(mutual ? "referenced from" : "同僚");
    },
  );

  it("タブの Codex 項目の版を記録する", async () => {
    const tab = codex("tab", "編集中の航海士");
    m.entries.mockResolvedValue([tab]);
    useTabStore.setState({
      activeTabId: tab.id,
      tabs: [{ nodeId: tab.id, contentType: "codex", isPreview: false }],
    });
    const prepared = prepare();
    useTabStore.setState({ tabs: [], activeTabId: null });
    expectExposure(await prepared, [tab], false);
  });

  it.each(["POV", "semantic link"])(
    "%s の名前が出た場合に記録の欠けを示す",
    async (kind) => {
      const row = codex("identity", "見張り当番の人");
      m.entries.mockResolvedValue([row]);
      if (kind === "POV")
        useTreeStore.setState({
          nodes: [{ ...scene, povCharacterId: row.id }],
        });
      else
        m.sceneContent.mockResolvedValue(
          prosemirror("見張り", [
            {
              type: "codexSemanticLink",
              attrs: { entryId: row.id, label: "旧名" },
            },
          ]),
        );
      expectExposure(await prepare(), [row], true);
    },
  );

  it.each(["scene", "folder", "project", "thread"] as const)(
    "%s の保留ビートに出た POV 名の記録の欠けを示す",
    async (scope) => {
      const row = codex("beat-pov", "次のビートの視点人物");
      m.entries.mockResolvedValue([row]);
      const beat: UnplacedBeat = {
        id: "beat",
        beatType: "free",
        pov: row.id,
        collapsed: false,
        content: [{ type: "text", text: "出港する" }],
      };
      useUnplacedBeatsStore.setState({ sceneBeats: { [scene.id]: [beat] } });
      m.scenesFull.mockResolvedValue(
        new Map([
          [scene.id, { content: "", unplacedBeatsDoc: JSON.stringify([beat]) }],
        ]),
      );
      const threadFocus =
        scope === "thread" ? { threadId: "thread", title: "航海の筋" } : null;
      if (threadFocus) {
        useTreeStore.setState({
          nodes: [folder, { ...scene, charCount: 100_001 }],
        });
        usePlotThreadStore.setState({
          threads: [{ id: threadFocus.threadId }] as ReturnType<
            typeof usePlotThreadStore.getState
          >["threads"],
          links: [
            { threadId: threadFocus.threadId, nodeId: scene.id },
          ] as ReturnType<typeof usePlotThreadStore.getState>["links"],
        });
      }
      expectExposure(
        await prepare({
          effectiveSceneId: scope === "scene" ? scene.id : null,
          chatScope: scope === "thread" ? "project" : scope,
          scopeAnchorId: scope === "folder" ? folder.id : null,
          threadFocus,
          includeBodies: scope === "scene",
        }),
        [row],
        true,
      );
    },
  );

  it("Map で辺が成立したときだけ端点名の記録の欠けを示す", async () => {
    const from = codex("from", "地図の出発地点");
    const to = codex("to", "地図の到着地点");
    m.entries.mockResolvedValue([from, to]);
    m.positions.mockResolvedValue(
      [from, to].map(({ id }) => ({
        id,
        nodeRefType: "codex",
        codexEntryId: id,
      })),
    );
    const args = { includeMapBoard: true, mapBoardId: "board" };
    m.edges.mockResolvedValue([
      {
        fromPositionId: from.id,
        toPositionId: "missing",
        direction: "forward",
      },
    ]);
    expect((await prepare(args)).injectionExposure).toEqual({
      items: [],
      unrecorded: false,
    });
    m.edges.mockResolvedValue([
      { fromPositionId: from.id, toPositionId: to.id, direction: "forward" },
    ]);
    expectExposure(await prepare(args), [from, to], true);
  });

  it("Chronicle に描画された人物名と居場所名の記録の欠けを示す", async () => {
    const person = codex("chronicle-person", "年表にいる人");
    const place = codex("chronicle-place", "年表にある港");
    const dated = {
      ...scene,
      chronicleStartTime: 100,
      chronicleStartGranularity: "day" as const,
    };
    useTreeStore.setState({ nodes: [folder, dated] });
    m.entries.mockResolvedValue([person, place]);
    setChronicleRows([
      event({
        primaryCodexId: person.id,
        locationCodexId: place.id,
        startTime: 10,
        startGranularity: "day",
      }),
    ]);
    m.listEventParticipantsForProject.mockResolvedValue([]);
    expectExposure(await prepare(), [person, place], true);
    setChronicleRows([
      event({
        primaryCodexId: null,
        locationCodexId: null,
        startTime: 10,
        startGranularity: "day",
      }),
    ]);
    m.listEventParticipantsForProject.mockResolvedValue([]);
    const withoutPeople = await prepare();
    expect(withoutPeople.prompt).toContain("秘密の出来事");
    expect(withoutPeople.injectionExposure).toEqual({
      items: [],
      unrecorded: false,
    });
  });

  it("rejects a scene from another project before reading its chronicle", async () => {
    const dated = {
      ...scene,
      chronicleStartTime: 100,
      chronicleStartGranularity: "day" as const,
    };
    useTreeStore.setState({ nodes: [folder, dated] });
    setChronicleRows([event({ startTime: 101, startGranularity: "day" })]);
    m.listSceneEventsForProject.mockResolvedValue([
      { sceneId: scene.id, eventId: "secret-event" },
    ]);
    m.treeNode.mockResolvedValueOnce({
      ...dated,
      projectId: "foreign-project",
    });

    await expect(prepare()).rejects.toThrow("scene context project mismatch");
    expect(m.listEvents).not.toHaveBeenCalled();
  });
});
