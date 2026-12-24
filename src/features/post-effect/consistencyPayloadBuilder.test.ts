// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  readableSummaries,
  unreadableSummary,
} from "@/../electron/shared/summaryTestCases";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";

// ---------------------------------------------------------------------------
// Hoisted mocks (必ず vi.hoisted で参照を確保してから vi.mock)
// ---------------------------------------------------------------------------

const {
  mockGetState,
  mockPhaseGetState,
  mockResolveCodexState,
  mockListPhases,
  mockListOverrides,
  mockFindMentioned,
  mockExtractPlainText,
  mockDb,
  mockComputeInputHash,
} = vi.hoisted(() => ({
  mockGetState: vi.fn(),
  mockPhaseGetState: vi.fn(),
  mockResolveCodexState: vi.fn(),
  mockListPhases: vi.fn(),
  mockListOverrides: vi.fn(),
  mockFindMentioned: vi.fn(),
  mockExtractPlainText: vi.fn(),
  mockDb: {
    select: vi.fn(),
  },
  mockComputeInputHash: vi.fn(),
}));

// phaseResolver は旧 path（stub）と実体（electron/shared/readDomain）の 2 つの module id を持つ。
// resolvedCodexContext（実体側）は実体の phaseResolver を相対 import するので、旧 path だけの mock は
// 素通りする（MP-4b PR-3b-2）。同じ factory を両方に掛け、どちらから呼ばれても mockResolveCodexState に届ける。
const phaseResolverMockFactory = vi.hoisted(() => () => ({
  resolveCodexState: mockResolveCodexState,
}));

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: { getState: mockGetState },
}));

vi.mock("@/db/client", () => ({
  db: mockDb,
}));

vi.mock("@/db/schema", () => ({
  treeNodes: {},
  codexEntries: { projectId: "projectId" },
  codexDetailValues: {},
  codexDetailDefinitions: {},
}));

vi.mock("drizzle-orm", () => ({
  eq: vi.fn((column: unknown, value: unknown) => ({ column, value })),
  and: vi.fn((...args: unknown[]) => args),
  inArray: vi.fn((_a: unknown, _b: unknown) => ({})),
}));

vi.mock("@/features/codex/phaseApi", () => ({
  listPhasesByEntryIds: mockListPhases,
  listDetailOverridesByPhaseIds: mockListOverrides,
}));

vi.mock("@/features/codex/phaseResolver", phaseResolverMockFactory);
vi.mock(
  "@/../electron/shared/readDomain/features/codex/phaseResolver",
  phaseResolverMockFactory,
);

vi.mock("@/features/codex/phaseStore", () => ({
  clearUnverifiedPhaseList: () => undefined,
  hasUnverifiedPhaseList: () => false,
  usePhaseStore: {
    getState: mockPhaseGetState,
  },
}));

vi.mock("@/features/codex/prosemirrorTextExtractor", () => ({
  extractPlainText: mockExtractPlainText,
}));

vi.mock("@/lib/prosemirror", () => ({
  prosemirrorToText: vi.fn().mockReturnValue(""),
}));

vi.mock("@/features/codex/rustMatcher", () => ({
  findMentionedEntriesAsync: mockFindMentioned,
}));

vi.mock("./consistencyExposureRead", () => ({
  readExposureInputs: async () => ({}),
  listChangedEntryIds: () => ({ changedIds: new Set(), excludedCount: 0 }),
}));

vi.mock("./canonicalize", () => ({
  computeInputHash: mockComputeInputHash,
  normalizeText: (s: string) => s.trim(),
}));

// ---------------------------------------------------------------------------
// Import after mocks
// ---------------------------------------------------------------------------

import {
  buildConsistencyPayload,
  getSceneIdsForScope,
  buildMultiPayload,
  CONSISTENCY_PROMPT_VERSION,
  INTRA_CONSISTENCY_PROMPT_VERSION,
} from "./consistencyPayloadBuilder";
import { REVIEW_PROMPT_VERSION } from "./reviewPayloadBuilder";
import { META_STRUCTURE_PROMPT_VERSION } from "./metaStructurePayloadBuilder";
import type { TreeNodeData } from "@/features/tree/treeStore";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeNode(
  id: string,
  nodeType: "scene" | "folder" | "note",
  parentId: string | null = null,
): TreeNodeData {
  return {
    id,
    projectId: "proj-1",
    parentId,
    nodeType,
    title: id,
    synopsis: null,

    intent: null,
    sortOrder: id,
    status: null,
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  };
}

function mockConsistencyDb(
  entry: {
    id: string;
    projectId: string;
    type: string;
    name: string;
    summary: string | null;
    content: string;
    contextMode: string;
  },
  details: Array<{
    entryId: string;
    definitionId: string;
    value: string | null;
    name: string;
    fieldType?: string;
  }> = [],
  sceneContent = "{}",
  otherEntries: Array<typeof entry> = [],
): void {
  const sceneChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue([{ content: sceneContent }]),
  };
  const entriesChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn(async ({ column, value }) =>
      column === "projectId"
        ? [entry, ...otherEntries].filter(
            ({ projectId }) => projectId === value,
          )
        : [entry, ...otherEntries],
    ),
  };
  const detailsChain = {
    from: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    leftJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue(details),
  };
  mockDb.select
    .mockReturnValueOnce(sceneChain)
    .mockReturnValueOnce(entriesChain)
    .mockReturnValueOnce(detailsChain);
}

const baseCodex = {
  id: "entry-1",
  projectId: "proj-1",
  type: "character",
  name: "Alice",
  summary: "Base summary",
  content: "Base body",
  contextMode: "always",
};

const baseCodexPayload = [
  {
    id: baseCodex.id,
    name: baseCodex.name,
    type: baseCodex.type,
    summary: baseCodex.summary,
    content_plain: baseCodex.content,
    detail_values: [],
  },
];

const hiddenPhase = (
  anchorNodeId: string | null,
  contextModeOverride: string | null = "hidden",
) => ({
  id: "phase-hide",
  entryId: baseCodex.id,
  anchorNodeId,
  label: "Hidden Phase label",
  summaryOverride: "Hidden Phase summary",
  contentOverride: "Hidden Phase body",
  contextModeOverride,
  version: 0,
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
});

async function mockWithRealPhaseResolver() {
  const { resolveCodexState } = await vi.importActual<
    typeof import("@/features/codex/phaseResolver")
  >("@/../electron/shared/readDomain/features/codex/phaseResolver");
  mockResolveCodexState.mockImplementation(resolveCodexState);
}

// ---------------------------------------------------------------------------
// getSceneIdsForScope
// ---------------------------------------------------------------------------

describe("getSceneIdsForScope", () => {
  const nodes: TreeNodeData[] = [
    makeNode("folder-1", "folder", null),
    makeNode("scene-A", "scene", "folder-1"),
    makeNode("scene-B", "scene", "folder-1"),
    makeNode("folder-2", "folder", null),
    makeNode("scene-C", "scene", "folder-2"),
    makeNode("scene-root", "scene", null),
    makeNode("note-1", "note", "folder-1"),
  ];

  describe("project scope", () => {
    it("全シーンを返す（note/folder 除外）", () => {
      const ids = getSceneIdsForScope(nodes, "project", null);
      expect(ids).toContain("scene-A");
      expect(ids).toContain("scene-B");
      expect(ids).toContain("scene-C");
      expect(ids).toContain("scene-root");
      expect(ids).not.toContain("note-1");
      expect(ids).not.toContain("folder-1");
    });

    it("scope_target_id が渡されても無視する（project は全件）", () => {
      const ids = getSceneIdsForScope(nodes, "project", "folder-1");
      expect(ids).toContain("scene-C");
      expect(ids).toContain("scene-root");
    });
  });

  describe("folder scope", () => {
    it("指定フォルダ直下のシーンのみ返す", () => {
      const ids = getSceneIdsForScope(nodes, "folder", "folder-1");
      expect(ids).toContain("scene-A");
      expect(ids).toContain("scene-B");
      expect(ids).not.toContain("scene-C");
      expect(ids).not.toContain("scene-root");
    });

    it("ネストしたフォルダ内のシーンも再帰的に返す", () => {
      const nested: TreeNodeData[] = [
        makeNode("outer", "folder", null),
        makeNode("inner", "folder", "outer"),
        makeNode("scene-deep", "scene", "inner"),
        makeNode("scene-shallow", "scene", "outer"),
      ];
      const ids = getSceneIdsForScope(nested, "folder", "outer");
      expect(ids).toContain("scene-deep");
      expect(ids).toContain("scene-shallow");
    });

    it("scope_target_id が null の場合は空配列", () => {
      const ids = getSceneIdsForScope(nodes, "folder", null);
      expect(ids).toEqual([]);
    });

    it("存在しないフォルダ ID は空配列", () => {
      const ids = getSceneIdsForScope(nodes, "folder", "no-such-folder");
      expect(ids).toEqual([]);
    });

    it("フォルダ内に note のみ存在する場合は空配列", () => {
      const noScenes: TreeNodeData[] = [
        makeNode("folder-empty", "folder", null),
        makeNode("note-only", "note", "folder-empty"),
      ];
      const ids = getSceneIdsForScope(noScenes, "folder", "folder-empty");
      expect(ids).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------
// buildMultiPayload
// ---------------------------------------------------------------------------

describe("buildMultiPayload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockComputeInputHash.mockResolvedValue("hash-abc");
    mockListPhases.mockResolvedValue([]);
    mockListOverrides.mockResolvedValue([]);
    mockFindMentioned.mockResolvedValue([]);
    mockExtractPlainText.mockImplementation((value: string) => value);
    mockPhaseGetState.mockReturnValue({
      sceneTimeIndex: buildSceneTimeIndex([]),
      resolutionMode: "reading",
    });
    mockResolveCodexState.mockReturnValue({
      summary: null,
      content: "{}",
      contextMode: "always",
      detailValues: new Map(),
    });

    // db.select チェーンのモック (getScenePlainText 内)
    const chainMock = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockResolvedValue([]),
    };
    mockDb.select.mockReturnValue(chainMock);
  });

  it.each([
    ["bogus", false],
    ["", false],
    [null, false],
    ["reading", true],
    ["story", true],
    ["auto", true],
  ] as const)(
    "consistency exposes Base only for a known Phase mode (mode %j)",
    async (mode, visible) => {
      await mockWithRealPhaseResolver();
      mockPhaseGetState.mockReturnValue({
        sceneTimeIndex: buildSceneTimeIndex([makeNode("scene-1", "scene")]),
        resolutionMode: mode,
      });
      mockListPhases.mockResolvedValue([hiddenPhase("scene-1")]);
      mockConsistencyDb(baseCodex);

      const result = await buildConsistencyPayload(
        "proj-1",
        "scene-1",
        "model",
      );

      expect(result.codexPayload).toEqual(visible ? baseCodexPayload : []);
      expect(mockComputeInputHash).toHaveBeenCalledWith(
        expect.objectContaining({ codex: visible ? baseCodexPayload : [] }),
      );
    },
  );

  it("整合性の読めない概要は null と印にし、本文は保つ", async () => {
    await mockWithRealPhaseResolver();
    mockConsistencyDb({
      ...baseCodex,
      summary: unreadableSummary,
      content: "BODY-7Q2-DETAIL",
    });
    const result = await buildConsistencyPayload("proj-1", "scene-1", "model");
    expect(JSON.parse(result.codexPayloadJson)).toStrictEqual([
      {
        ...baseCodexPayload[0],
        summary: null,
        summary_unreadable: true,
        content_plain: "BODY-7Q2-DETAIL",
      },
    ]);
  });

  it("整合性の印を JSON 全体の上限に数える", async () => {
    await mockWithRealPhaseResolver();
    const row = {
      ...baseCodex,
      summary: unreadableSummary,
      content: "x".repeat(4096),
    };
    mockConsistencyDb(
      row,
      [],
      "{}",
      Array.from({ length: 6 }, (_, i) => ({ ...row, id: `other-${i}` })),
    );
    const { codexPayload, codexPayloadJson } = await buildConsistencyPayload(
      "proj-1",
      "scene-1",
      "model",
    );
    expect(codexPayload).toHaveLength(6);
    expect(codexPayloadJson.length).toBeLessThanOrEqual(24000);
    expect(codexPayloadJson.match(/"summary_unreadable":true/gu)).toHaveLength(
      6,
    );
    expect(codexPayloadJson).not.toMatch(/TEXT-|-TAIL|EXTRA-|-META/u);
  });

  it.each(readableSummaries)(
    "整合性の概要 JSON: $name",
    async ({ stored, plain }) => {
      await mockWithRealPhaseResolver();
      mockConsistencyDb({ ...baseCodex, summary: stored });
      const result = await buildConsistencyPayload(
        "proj-1",
        "scene-1",
        "model",
      );
      expect(result.codexPayloadJson).toBe(
        JSON.stringify([{ ...baseCodexPayload[0], summary: plain }]),
      );
    },
  );

  it.each(["base", "phase"])(
    "caps the plain %s summary, not its stored document, for the payload and hash",
    async (source) => {
      await mockWithRealPhaseResolver();
      mockPhaseGetState.mockReturnValue({
        sceneTimeIndex: buildSceneTimeIndex([
          makeNode("scene-1", "scene"),
          makeNode("scene-2", "scene"),
        ]),
        resolutionMode: "reading",
      });
      const plain = `一行目\n${"あ".repeat(1020)}`;
      const document = summaryDocFromPlain(plain);
      expect(plain).toHaveLength(1024);
      expect(document.length).toBeGreaterThan(1024);
      mockConsistencyDb({
        ...baseCodex,
        summary: source === "base" ? document : baseCodex.summary,
      });
      if (source === "phase") {
        mockListPhases.mockResolvedValue([
          { ...hiddenPhase("scene-2", null), summaryOverride: document },
        ]);
      }

      const result = await buildConsistencyPayload(
        "proj-1",
        "scene-2",
        "model",
      );

      expect(result.codexPayload[0]?.summary).toBe(plain);
      expect(result.codexPayloadJson).not.toContain('\\"type\\":\\"doc\\"');
      expect(mockComputeInputHash).toHaveBeenCalledWith(
        expect.objectContaining({
          codex: [expect.objectContaining({ summary: plain })],
        }),
      );
    },
  );

  it("consistency omits invisible reference fields from JSON and hash input in detail order", async () => {
    await mockWithRealPhaseResolver();
    const details = [
      ["Before", "text", "ordinary first"],
      ["Hidden", "codex_reference", "ref-hidden"],
      ["Visible", "codex_reference", "ref-visible"],
      ["Unknown", "codex_reference", "ref-unknown"],
      ["Absent", "codex_reference", "ref-absent"],
      ["Foreign", "codex_reference", "ref-foreign"],
      ["Cleared", "codex_reference", null],
      ["After", "text", "ordinary last"],
      ["Phase reference", "codex_reference", null],
    ] as const;
    const phase = {
      ...hiddenPhase("scene-1", null),
      contentOverride: null,
      summaryOverride: null,
    };
    mockPhaseGetState.mockReturnValue({
      sceneTimeIndex: buildSceneTimeIndex([makeNode("scene-1", "scene")]),
      resolutionMode: "reading",
    });
    mockListPhases.mockResolvedValue([phase]);
    mockListOverrides.mockResolvedValue([
      {
        phaseId: phase.id,
        definitionId: "Phase reference",
        value: "ref-phase-private",
      },
    ]);
    mockConsistencyDb(
      baseCodex,
      details.map(([name, fieldType, value]) => ({
        entryId: baseCodex.id,
        definitionId: name,
        name,
        fieldType,
        value,
      })),
      "{}",
      [
        { ...baseCodex, id: "ref-visible", contextMode: "mentioned" },
        { ...baseCodex, id: "ref-hidden", contextMode: "hidden" },
        { ...baseCodex, id: "ref-unknown", contextMode: "invalid" },
        { ...baseCodex, id: "ref-phase-private", contextMode: "hidden" },
        { ...baseCodex, id: "ref-foreign", projectId: "proj-2" },
      ],
    );
    const result = await buildConsistencyPayload("proj-1", "scene-1", "model");
    const hashInput = mockComputeInputHash.mock.calls[0]?.[0];
    for (const hiddenId of [
      "ref-hidden",
      "ref-unknown",
      "ref-absent",
      "ref-foreign",
      "ref-phase-private",
    ]) {
      expect(result.codexPayloadJson).not.toContain(hiddenId);
      expect(JSON.stringify(hashInput)).not.toContain(hiddenId);
    }
    const expected = [
      {
        ...baseCodexPayload[0],
        detail_values: [
          { name: "Before", value: "ordinary first" },
          { name: "Visible", value: "ref-visible" },
          { name: "After", value: "ordinary last" },
        ],
      },
    ];
    expect(JSON.parse(result.codexPayloadJson)).toEqual(expected);
    expect(hashInput?.codex).toEqual(expected);
    expect(mockDb.select).toHaveBeenCalledTimes(3);
  });

  it("consistency は対象 scene の TemporalAnchor と store の index/mode で AI 向けに Phase 解決する（N1）", async () => {
    const sceneTimeIndex = buildSceneTimeIndex([makeNode("scene-1", "scene")]);
    mockPhaseGetState.mockReturnValue({
      sceneTimeIndex,
      resolutionMode: "auto",
    });

    const sceneChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockResolvedValue([{ content: "{}" }]),
    };
    const entriesChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockResolvedValue([
        {
          id: "entry-1",
          projectId: "proj-1",
          type: "character",
          name: "アリス",
          summary: "主人公",
          content: "{}",
          contextMode: "always",
        },
      ]),
    };
    const detailsChain = {
      from: vi.fn().mockReturnThis(),
      innerJoin: vi.fn().mockReturnThis(),
      leftJoin: vi.fn().mockReturnThis(),
      where: vi.fn().mockResolvedValue([]),
    };
    mockDb.select
      .mockReturnValueOnce(sceneChain)
      .mockReturnValueOnce(entriesChain)
      .mockReturnValueOnce(detailsChain);

    await buildConsistencyPayload("proj-1", "scene-1", "gpt-4o-mini");

    expect(mockResolveCodexState).toHaveBeenCalledWith(
      expect.objectContaining({ summary: "主人公" }),
      [],
      expect.any(Map),
      expect.any(Map),
      { kind: "scene", sceneId: "scene-1" },
      sceneTimeIndex,
      "auto",
      { foldForAi: true },
    );
  });

  it.each(["hidden", "suppress"])(
    "consistency excludes a Base-mentioned entry after Phase %s resolution",
    async (contextMode) => {
      mockResolveCodexState.mockReturnValue({
        summary: "Phase secret",
        content: "Phase secret body",
        contextMode,
        detailValues: new Map(),
        appliedPhaseIds: ["phase-1"],
        activePhaseId: "phase-1",
        activePhaseLabel: "Current",
        axisUsed: "reading",
        fallbackReason: null,
      });
      mockFindMentioned.mockImplementation(async (_text, entries) => entries);
      mockConsistencyDb({
        id: "entry-1",
        projectId: "proj-1",
        type: "character",
        name: "Alice",
        summary: "Base summary",
        content: "Base body",
        contextMode: "mentioned",
      });

      const result = await buildConsistencyPayload(
        "proj-1",
        "scene-1",
        "gpt-4o-mini",
      );

      expect(mockFindMentioned).toHaveBeenCalledWith("", []);
      expect(result.codexPayload).toEqual([]);
      expect(result.codexPayloadJson).not.toContain("Phase secret");
    },
  );

  describe("hidden Phase の起点や対象場面を解決できない場合（N4・N5）", () => {
    beforeEach(mockWithRealPhaseResolver);

    const oneSceneIndex = (id: string) =>
      mockPhaseGetState.mockReturnValue({
        sceneTimeIndex: buildSceneTimeIndex([makeNode(id, "scene")]),
        resolutionMode: "reading",
      });

    it.each([
      ["a null anchor", null],
      ["an anchor the reading order does not have", "deleted-scene"],
    ])(
      "%s: the payload and hash input keep Base and exclude the hidden Phase (N5)",
      async (_label, anchorNodeId) => {
        oneSceneIndex("scene-1");
        mockListPhases.mockResolvedValue([hiddenPhase(anchorNodeId)]);
        mockConsistencyDb(baseCodex);

        const result = await buildConsistencyPayload(
          "proj-1",
          "scene-1",
          "gpt-4o-mini",
        );

        expect(result.codexPayloadJson).toBe(JSON.stringify(baseCodexPayload));
        const hashInput = mockComputeInputHash.mock.calls[0]![0];
        expect(hashInput.codex).toEqual(baseCodexPayload);
        expect(JSON.stringify(hashInput)).not.toContain("Hidden Phase");
      },
    );

    it("the matcher, payload and hash input keep mentioned Base without the orphaned hidden Phase (N5)", async () => {
      oneSceneIndex("scene-1");
      mockListPhases.mockResolvedValue([hiddenPhase(null)]);
      mockFindMentioned.mockImplementation(async (_text, entries) => entries);
      mockConsistencyDb({ ...baseCodex, contextMode: "mentioned" });

      const result = await buildConsistencyPayload(
        "proj-1",
        "scene-1",
        "gpt-4o-mini",
      );

      expect(mockFindMentioned).toHaveBeenCalledWith("", [
        expect.objectContaining({
          id: baseCodex.id,
          summary: baseCodex.summary,
          content: baseCodex.content,
          contextMode: "mentioned",
        }),
      ]);
      expect(result.codexPayloadJson).toBe(JSON.stringify(baseCodexPayload));
      const hashInput = mockComputeInputHash.mock.calls[0]![0];
      expect(hashInput.codex).toEqual(baseCodexPayload);
      expect(JSON.stringify(hashInput)).not.toContain("Hidden Phase");
    });

    it("an unresolved scene sends and hashes only Base when the Phase is hidden (N4)", async () => {
      oneSceneIndex("scene-2");
      mockListPhases.mockResolvedValue([hiddenPhase("scene-2")]);
      mockConsistencyDb(baseCodex);

      const result = await buildConsistencyPayload(
        "proj-1",
        "scene-archived",
        "gpt-4o-mini",
      );

      expect(result.codexPayloadJson).toBe(JSON.stringify(baseCodexPayload));
      const hashInput = mockComputeInputHash.mock.calls[0]![0];
      expect(hashInput.codex).toEqual(baseCodexPayload);
      expect(JSON.stringify(hashInput)).not.toContain("Hidden Phase");
    });

    it.each([
      [
        "a hiding Phase whose anchor the reading order has (it has not started)",
        "scene-2",
        "hidden",
      ],
      ["a Phase that does not hide, with a null anchor", null, "suppress"],
      [
        "a Phase that does not hide, with a deleted anchor",
        "deleted-scene",
        null,
      ],
    ])(
      "%s: the entry still goes into the payload (the rule does not widen)",
      async (_label, anchorNodeId, contextModeOverride) => {
        mockPhaseGetState.mockReturnValue({
          sceneTimeIndex: buildSceneTimeIndex([
            makeNode("scene-1", "scene"),
            { ...makeNode("scene-2", "scene"), sortOrder: "scene-2" },
          ]),
          resolutionMode: "reading",
        });
        mockListPhases.mockResolvedValue([
          hiddenPhase(anchorNodeId, contextModeOverride),
        ]);
        mockConsistencyDb(baseCodex);

        const result = await buildConsistencyPayload(
          "proj-1",
          "scene-1",
          "gpt-4o-mini",
        );

        expect(result.codexPayload.map((entry) => entry.id)).toEqual([
          "entry-1",
        ]);
      },
    );
  });

  it.each(["mentioned", "always"])(
    "consistency selects a Base-hidden entry after Phase %s resolution",
    async (contextMode) => {
      mockResolveCodexState.mockReturnValue({
        summary: "Phase summary",
        content: "Phase body",
        contextMode,
        detailValues: new Map(),
        appliedPhaseIds: ["phase-1"],
        activePhaseId: "phase-1",
        activePhaseLabel: "Current",
        axisUsed: "reading",
        fallbackReason: null,
      });
      mockFindMentioned.mockImplementation(async (_text, entries) =>
        contextMode === "mentioned" ? entries : [],
      );
      mockConsistencyDb({
        id: "entry-1",
        projectId: "proj-1",
        type: "character",
        name: "Alice",
        summary: "Base summary",
        content: "Base body",
        contextMode: "hidden",
      });

      const result = await buildConsistencyPayload(
        "proj-1",
        "scene-1",
        "gpt-4o-mini",
      );

      expect(result.codexPayload).toEqual([
        expect.objectContaining({
          id: "entry-1",
          summary: "Phase summary",
          content_plain: "Phase body",
        }),
      ]);
    },
  );

  it("includes a mentioned Codex entry selected only by a semantic link", async () => {
    mockResolveCodexState.mockReturnValue({
      summary: "Phase summary",
      content: "Phase body",
      contextMode: "mentioned",
      detailValues: new Map(),
    });
    mockFindMentioned.mockResolvedValue([]);
    const sceneContent = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "彼女",
              marks: [
                {
                  type: "codexSemanticLink",
                  attrs: { entryId: "entry-1", label: "Alice" },
                },
              ],
            },
          ],
        },
      ],
    });
    mockConsistencyDb(
      {
        id: "entry-1",
        projectId: "proj-1",
        type: "character",
        name: "Alice",
        summary: "Base summary",
        content: "Base body",
        contextMode: "mentioned",
      },
      [],
      sceneContent,
    );

    const result = await buildConsistencyPayload(
      "proj-1",
      "scene-1",
      "gpt-4o-mini",
    );

    expect(mockFindMentioned).toHaveBeenCalledWith("", [
      expect.objectContaining({ id: "entry-1" }),
    ]);
    expect(result.codexPayload).toEqual([
      expect.objectContaining({ id: "entry-1", name: "Alice" }),
    ]);
  });

  it.each(["hidden", "suppress"])(
    "does not let a semantic link bypass resolved %s policy",
    async (contextMode) => {
      mockResolveCodexState.mockReturnValue({
        summary: "Secret",
        content: "Secret body",
        contextMode,
        detailValues: new Map(),
      });
      const sceneContent = JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "彼女",
                marks: [
                  {
                    type: "codexSemanticLink",
                    attrs: { entryId: "entry-1", label: "Alice" },
                  },
                ],
              },
            ],
          },
        ],
      });
      mockConsistencyDb(
        {
          id: "entry-1",
          projectId: "proj-1",
          type: "character",
          name: "Alice",
          summary: "Base summary",
          content: "Base body",
          contextMode: "mentioned",
        },
        [],
        sceneContent,
      );

      const result = await buildConsistencyPayload(
        "proj-1",
        "scene-1",
        "gpt-4o-mini",
      );

      expect(result.codexPayload).toEqual([]);
      expect(result.codexPayloadJson).not.toContain("Secret");
    },
  );

  it("keeps an explicit null Phase detail clear omitted instead of restoring Base", async () => {
    mockResolveCodexState.mockReturnValue({
      summary: "Phase summary",
      content: "Phase body",
      contextMode: "always",
      detailValues: new Map([["detail-1", null]]),
      appliedPhaseIds: ["phase-1"],
      activePhaseId: "phase-1",
      activePhaseLabel: "Current",
      axisUsed: "reading",
      fallbackReason: null,
    });
    mockConsistencyDb(
      {
        id: "entry-1",
        projectId: "proj-1",
        type: "character",
        name: "Alice",
        summary: "Base summary",
        content: "Base body",
        contextMode: "always",
      },
      [
        {
          entryId: "entry-1",
          definitionId: "detail-1",
          value: "Base detail",
          name: "Role",
        },
      ],
    );

    const result = await buildConsistencyPayload(
      "proj-1",
      "scene-1",
      "gpt-4o-mini",
    );

    expect(result.codexPayload[0]?.detail_values).toEqual([]);
    expect(result.codexPayloadJson).not.toContain("Base detail");
  });

  it("uses definition metadata for a Phase-only context detail without a Base value row", async () => {
    mockResolveCodexState.mockReturnValue({
      summary: "Phase summary",
      content: "Phase body",
      contextMode: "always",
      detailValues: new Map([["detail-phase-only", "Phase role"]]),
      appliedPhaseIds: ["phase-1"],
      activePhaseId: "phase-1",
      activePhaseLabel: "Current",
      axisUsed: "reading",
      fallbackReason: null,
    });
    const sceneChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockResolvedValue([{ content: "{}" }]),
    };
    const entriesChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockResolvedValue([
        {
          id: "entry-1",
          projectId: "proj-1",
          type: "character",
          name: "Alice",
          summary: "Base summary",
          content: "Base body",
          contextMode: "always",
        },
      ]),
    };
    const detailsChain = {
      from: vi.fn().mockReturnThis(),
      innerJoin: vi.fn().mockReturnThis(),
      leftJoin: vi.fn().mockReturnThis(),
      where: vi.fn().mockResolvedValue([
        {
          entryId: "entry-1",
          definitionId: "detail-phase-only",
          value: null,
          name: "Role",
        },
      ]),
    };
    mockDb.select
      .mockReturnValueOnce(sceneChain)
      .mockReturnValueOnce(entriesChain)
      .mockReturnValueOnce(detailsChain);

    const result = await buildConsistencyPayload(
      "proj-1",
      "scene-1",
      "gpt-4o-mini",
    );

    expect(detailsChain.leftJoin).toHaveBeenCalledTimes(1);
    expect(result.codexPayload[0]?.detail_values).toEqual([
      { name: "Role", value: "Phase role" },
    ]);
    expect(result.codexPayloadJson).not.toContain("detail-phase-only");
  });

  it("ノードがゼロのとき scenes は空配列", async () => {
    mockGetState.mockReturnValue({ nodes: [] });

    const result = await buildMultiPayload(
      "proj-1",
      "project",
      null,
      "gpt-4o-mini",
      "intra_scene_consistency",
    );
    expect(result.scenes).toEqual([]);
  });

  it("project scope で全シーンのエントリを生成する", async () => {
    const nodes: TreeNodeData[] = [
      makeNode("s1", "scene", null),
      makeNode("s2", "scene", null),
      makeNode("folder", "folder", null),
    ];
    mockGetState.mockReturnValue({ nodes });
    mockComputeInputHash.mockResolvedValue("hash-multi");

    const result = await buildMultiPayload(
      "proj-1",
      "project",
      null,
      "gpt-4o-mini",
      "intra_scene_consistency",
    );
    expect(result.scenes).toHaveLength(2);
    const ids = result.scenes.map((s) => s.scene_id);
    expect(ids).toContain("s1");
    expect(ids).toContain("s2");
  });

  it("multi consistency は各 payload をその scene anchor で AI 向けに解決する（N1）", async () => {
    const nodes = [makeNode("s1", "scene"), makeNode("s2", "scene")];
    mockGetState.mockReturnValue({ nodes });
    const sceneTimeIndex = buildSceneTimeIndex(nodes);
    mockPhaseGetState.mockReturnValue({
      sceneTimeIndex,
      resolutionMode: "story",
    });

    const sceneChain = () => ({
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockResolvedValue([{ content: "{}" }]),
    });
    const entriesChain = () => ({
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockResolvedValue([
        {
          id: "entry-1",
          projectId: "proj-1",
          type: "character",
          name: "アリス",
          summary: "主人公",
          content: "{}",
          contextMode: "always",
        },
      ]),
    });
    const detailsChain = () => ({
      from: vi.fn().mockReturnThis(),
      innerJoin: vi.fn().mockReturnThis(),
      leftJoin: vi.fn().mockReturnThis(),
      where: vi.fn().mockResolvedValue([]),
    });
    mockDb.select
      .mockReturnValueOnce(sceneChain())
      .mockReturnValueOnce(entriesChain())
      .mockReturnValueOnce(detailsChain())
      .mockReturnValueOnce(sceneChain())
      .mockReturnValueOnce(entriesChain())
      .mockReturnValueOnce(detailsChain());

    await buildMultiPayload(
      "proj-1",
      "project",
      null,
      "gpt-4o-mini",
      "consistency",
    );

    expect(mockResolveCodexState.mock.calls.map((call) => call[4])).toEqual([
      { kind: "scene", sceneId: "s1" },
      { kind: "scene", sceneId: "s2" },
    ]);
    expect(mockResolveCodexState.mock.calls[0]?.slice(5)).toEqual([
      sceneTimeIndex,
      "story",
      { foldForAi: true },
    ]);
    expect(mockResolveCodexState.mock.calls[1]?.slice(5)).toEqual([
      sceneTimeIndex,
      "story",
      { foldForAi: true },
    ]);
  });

  it.each([
    ["a hidden Phase with a null anchor", null],
    ["a hidden Phase whose anchor the reading order does not have", "deleted"],
  ])(
    "multi consistency: %s leaves only Base in each scene's payload (N5)",
    async (_label, anchorNodeId) => {
      const nodes = [makeNode("s1", "scene"), makeNode("s2", "scene")];
      mockGetState.mockReturnValue({ nodes });
      mockPhaseGetState.mockReturnValue({
        sceneTimeIndex: buildSceneTimeIndex(nodes),
        resolutionMode: "reading",
      });
      mockListPhases.mockResolvedValue([hiddenPhase(anchorNodeId)]);
      await mockWithRealPhaseResolver();
      mockConsistencyDb(baseCodex);
      mockConsistencyDb(baseCodex);

      const result = await buildMultiPayload(
        "proj-1",
        "project",
        null,
        "gpt-4o-mini",
        "consistency",
      );

      expect(result.scenes.map((entry) => entry.scene_id)).toEqual([
        "s1",
        "s2",
      ]);
      for (const entry of result.scenes) {
        expect(entry.codex_payload_json, entry.scene_id).toBe(
          JSON.stringify(baseCodexPayload),
        );
      }
      // 鍵には各場面の送信用 Codex だけを含める。
      expect(
        JSON.stringify(mockComputeInputHash.mock.calls[0]![0]),
      ).not.toContain("Hidden Phase");
      expect(mockComputeInputHash.mock.calls[0]![0].codex).toEqual(
        result.scenes.map((scene) => JSON.parse(scene.codex_payload_json)),
      );
    },
  );

  describe("校閲の入力鍵", () => {
    const nodes = [makeNode("s1", "scene"), makeNode("s2", "scene")];

    beforeEach(async () => {
      const { computeInputHash } =
        await vi.importActual<typeof import("./canonicalize")>(
          "./canonicalize",
        );
      mockComputeInputHash.mockImplementation(computeInputHash);
      await mockWithRealPhaseResolver();
      mockGetState.mockReturnValue({ nodes });
      mockPhaseGetState.mockReturnValue({
        sceneTimeIndex: buildSceneTimeIndex(nodes),
        resolutionMode: "reading",
      });
    });

    function build({
      entry = baseCodex,
      detail = "Guide",
      phaseBody = "Second body",
      others = [] as (typeof baseCodex)[],
    } = {}) {
      mockListPhases.mockResolvedValue([
        {
          ...hiddenPhase("s2", null),
          summaryOverride: null,
          contentOverride: phaseBody,
        },
      ]);
      for (const _node of nodes) {
        mockConsistencyDb(
          entry,
          [
            {
              entryId: entry.id,
              definitionId: "role",
              name: "Role",
              value: detail,
            },
          ],
          "{}",
          others,
        );
      }
      return buildMultiPayload("proj-1", "project", null, "model");
    }

    it.each([
      ["名前", { entry: { ...baseCodex, name: "Bob" } }],
      ["要約", { entry: { ...baseCodex, summary: "New summary" } }],
      ["本文", { entry: { ...baseCodex, content: "New body" } }],
      ["詳細", { detail: "Reader" }],
      ["フェーズ別の本文上書き", { phaseBody: "New second body" }],
    ] as const)("Codex の%sを変えると鍵が変わる", async (_, change) => {
      const before = await build();
      const after = await build(change);
      expect(after.inputHash).not.toBe(before.inputHash);
    });

    it("Codex 項目を hidden にすると送信対象から外れ、鍵が変わる", async () => {
      const before = await build();
      const after = await build({
        entry: { ...baseCodex, contextMode: "hidden" },
      });
      expect(after.scenes.map((s) => s.codex_payload_json)).toEqual([
        "[]",
        "[]",
      ]);
      expect(after.inputHash).not.toBe(before.inputHash);
    });

    it("Codex 項目を追加・削除すると鍵が変わる", async () => {
      const before = await build();
      const added = await build({ others: [{ ...baseCodex, id: "entry-2" }] });
      const removed = await build();
      expect(added.inputHash).not.toBe(before.inputHash);
      expect(removed.inputHash).not.toBe(added.inputHash);
      expect(removed.inputHash).toBe(before.inputHash);
    });

    it("入力が同じなら同じ鍵になる", async () => {
      const before = await build();
      expect((await build()).inputHash).toBe(before.inputHash);
    });

    it("場面ごとの解決値を送信順に鍵へ含める", async () => {
      const { scenes } = await build();
      const sent = scenes.map((s) => s.codex_payload_json);
      expect(sent.map((s) => JSON.parse(s)[0].content_plain)).toEqual([
        baseCodex.content,
        "Second body",
      ]);
      const { codex } = mockComputeInputHash.mock.calls[0][0];
      expect(codex?.map((value: unknown) => JSON.stringify(value))).toEqual(
        sent,
      );
    });

    it("場面がないときは空配列を鍵へ含める", async () => {
      mockGetState.mockReturnValue({ nodes: [] });
      await buildMultiPayload("proj-1", "project", null, "model");
      expect(mockComputeInputHash.mock.calls[0][0].codex).toEqual([]);
    });

    it("単場面の校閲の鍵を維持する", async () => {
      mockConsistencyDb(baseCodex);
      const single = await buildConsistencyPayload("proj-1", "s1", "model");
      expect(single.inputHash).toBe(
        "d970507473831e0e0adfbf5c2cbafc2a51d71209edaa8d1f726ffd4343cb249e",
      );
    });

    it.each([
      [
        "typo_detection",
        "6e932de274b171da5e11c730025bf35bb1b1c2aeb6ebe5a405f00d6e1ecb30e7",
      ],
      [
        "review",
        "268b66f24bc6eb214b20022912a08adee9e655b0e5b11a3af47b50fb230fe2b3",
      ],
      [
        "meta_structure",
        "33222d32809be2cfdd4946c20c698cc6a59daed6b08c05b29368133dcc1dab34",
      ],
      [
        "intra_scene_consistency",
        "70d93ea1f5ab5876b4aa894a0000baa1f45064c33bdb5fbee0d2b45a2a64ce47",
      ],
    ] as const)("多場面の %s の鍵を維持する", async (effect, expected) => {
      const result = await buildMultiPayload(
        "proj-1",
        "project",
        null,
        "model",
        effect,
      );
      expect(result.inputHash).toBe(expected);
      expect(mockComputeInputHash.mock.calls[0][0]).not.toHaveProperty("codex");
    });
  });

  it("intra_scene_consistency では codex_payload_json が '[]'", async () => {
    mockGetState.mockReturnValue({
      nodes: [makeNode("s1", "scene", null)],
    });
    mockComputeInputHash.mockResolvedValue("hash-x");

    const result = await buildMultiPayload(
      "proj-1",
      "project",
      null,
      "gpt-4o-mini",
      "intra_scene_consistency",
    );
    expect(result.scenes[0].codex_payload_json).toBe("[]");
  });

  it("inputHash が scope 毎に異なる値を使う (scope 文字列が異なる)", async () => {
    const nodes: TreeNodeData[] = [makeNode("s1", "scene", null)];
    mockGetState.mockReturnValue({ nodes });
    mockComputeInputHash
      .mockResolvedValueOnce("hash-project")
      .mockResolvedValueOnce("hash-folder");

    const r1 = await buildMultiPayload(
      "proj-1",
      "project",
      null,
      "gpt-4o-mini",
      "intra_scene_consistency",
    );
    const r2 = await buildMultiPayload(
      "proj-1",
      "folder",
      "folder-1",
      "gpt-4o-mini",
      "intra_scene_consistency",
    );

    // computeInputHash に渡した scope 引数が異なることを確認
    const call1 = mockComputeInputHash.mock.calls[0][0] as { scope: string };
    const call2 = mockComputeInputHash.mock.calls[1][0] as { scope: string };
    expect(call1.scope).toBe("project:all");
    expect(call2.scope).toBe("folder:folder-1");
    expect(r1.inputHash).not.toBe(r2.inputHash);
  });

  it("consistency では promptVersion に CONSISTENCY_PROMPT_VERSION を使う", async () => {
    mockGetState.mockReturnValue({
      nodes: [makeNode("s1", "scene", null)],
    });
    mockComputeInputHash.mockResolvedValue("hash-c");

    await buildMultiPayload(
      "proj-1",
      "project",
      null,
      "gpt-4o-mini",
      "consistency",
    );

    const call = mockComputeInputHash.mock.calls[0][0] as {
      promptVersion: string;
    };
    expect(CONSISTENCY_PROMPT_VERSION).toBe("consistency_v1.4");
    expect(call.promptVersion).toBe(CONSISTENCY_PROMPT_VERSION);
  });

  it("intra_scene_consistency では promptVersion に INTRA_CONSISTENCY_PROMPT_VERSION を使う", async () => {
    mockGetState.mockReturnValue({
      nodes: [makeNode("s1", "scene", null)],
    });
    mockComputeInputHash.mockResolvedValue("hash-i");

    await buildMultiPayload(
      "proj-1",
      "project",
      null,
      "gpt-4o-mini",
      "intra_scene_consistency",
    );

    const call = mockComputeInputHash.mock.calls[0][0] as {
      promptVersion: string;
    };
    expect(call.promptVersion).toBe(INTRA_CONSISTENCY_PROMPT_VERSION);
  });

  it("review では promptVersion に REVIEW_PROMPT_VERSION を使う", async () => {
    mockGetState.mockReturnValue({
      nodes: [makeNode("s1", "scene", null)],
    });
    mockComputeInputHash.mockResolvedValue("hash-r");

    await buildMultiPayload("proj-1", "project", null, "gpt-4o-mini", "review");

    const call = mockComputeInputHash.mock.calls[0][0] as {
      promptVersion: string;
    };
    expect(call.promptVersion).toBe(REVIEW_PROMPT_VERSION);
  });

  it("meta_structure では promptVersion に META_STRUCTURE_PROMPT_VERSION を使う", async () => {
    mockGetState.mockReturnValue({
      nodes: [makeNode("s1", "scene", null)],
    });
    mockComputeInputHash.mockResolvedValue("hash-m");

    await buildMultiPayload(
      "proj-1",
      "project",
      null,
      "gpt-4o-mini",
      "meta_structure",
    );

    const call = mockComputeInputHash.mock.calls[0][0] as {
      promptVersion: string;
    };
    expect(call.promptVersion).toBe(META_STRUCTURE_PROMPT_VERSION);
  });
});
