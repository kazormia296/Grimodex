import { beforeEach, describe, expect, it, vi } from "vitest";

// Codex の hidden（AI に秘匿）は、agent tool のどの読み出しでも model に渡らない。
// where を解釈しない fake db が、project の全 Codex を返す。hidden の除外は
// executor 側の責務なので、除外されなければ hidden の行が結果に残る。

interface FakeEntry {
  id: string;
  projectId: string;
  parentId: string | null;
  name: string;
  type: string;
  aliases: string | null;
  summary: string | null;
  content: string;
  tagsCache: string | null;
  contextMode: string;
}

const h = vi.hoisted(() => ({
  entries: [] as FakeEntry[],
  update: vi.fn(),
  onPhaseRead: vi.fn(),
  invoke: vi.fn(),
  activeSceneId: "scene-1" as string | null,
  phases: [] as Array<Record<string, unknown>>,
  overrides: [] as Array<Record<string, unknown>>,
  defs: [] as Array<Record<string, unknown>>,
  vals: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/tauri", () => ({ invoke: h.invoke }));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: {
    getState: () => ({ projectId: "proj-A", activeSceneId: h.activeSceneId }),
  },
}));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "proj-A",
}));
vi.mock("@/features/codex/phaseApi", () => ({
  listPhasesByEntryIds: async (ids: string[]) => {
    h.onPhaseRead();
    return h.phases.filter((p) => ids.includes(String(p["entryId"])));
  },
  listDetailOverridesByPhaseIds: async (ids: string[]) =>
    h.overrides.filter((o) => ids.includes(String(o["phaseId"]))),
}));
vi.mock("@/features/codex/prosemirrorTextExtractor", () => ({
  extractPlainText: (s: string) => s,
}));
vi.mock("../contextBuilder", () => ({
  countTokens: (s: string) => (s ? s.length : 0),
}));
vi.mock("@/features/tree/api", () => ({
  loadSceneContent: vi.fn(),
  updateNode: vi.fn(),
}));
vi.mock("@/features/agent-writes/codex", () => ({
  agentCreateCodexEntry: vi.fn(),
  agentUpdateCodexEntry: h.update,
}));
vi.mock("@/features/agent-writes/snippet", () => ({
  agentCreateSnippet: vi.fn(),
}));
vi.mock("@/features/agent-writes/foreshadow", () => ({
  agentCreateForeshadow: vi.fn(),
  agentUpdateForeshadow: vi.fn(),
}));
vi.mock("@/features/agent-writes/event", () => ({
  agentCreateEvent: vi.fn(),
  agentUpdateEvent: vi.fn(),
  agentDeleteEvent: vi.fn(),
  agentSetEventParticipants: vi.fn(),
  agentLinkSceneEvent: vi.fn(),
  agentUnlinkSceneEvent: vi.fn(),
  agentAddEventRelation: vi.fn(),
  agentRemoveEventRelation: vi.fn(),
}));
vi.mock("@/features/foreshadow/api", () => ({
  listOpenForeshadowsForContext: vi.fn(),
}));

vi.mock("@/db/client", async () => {
  const { codexEntries, codexDetailDefinitions, codexDetailValues } =
    await import("@/db/schema");
  const project = (cols: Record<string, unknown> | undefined) =>
    h.entries.map((entry) => {
      if (!cols) return { ...entry };
      const row: Record<string, unknown> = {};
      for (const [key, column] of Object.entries(cols)) {
        row[key] =
          column === codexEntries.summary
            ? entry.summary
            : (entry as unknown as Record<string, unknown>)[key];
      }
      return row;
    });
  const query = (cols: Record<string, unknown> | undefined) => {
    let table: unknown;
    const chain: Record<string, unknown> = {
      from: (t: unknown) => {
        table = t;
        return chain;
      },
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: () => chain,
      groupBy: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      then: (
        resolve: (v: unknown[]) => unknown,
        reject: (r: unknown) => unknown,
      ) =>
        Promise.resolve(
          table === codexEntries
            ? project(cols)
            : table === codexDetailDefinitions
              ? h.defs
              : table === codexDetailValues
                ? h.vals
                : [],
        ).then(resolve, reject),
    };
    return chain;
  };
  return { db: { select: query, selectDistinct: query } };
});

import { executeTool, executeReadOnlyTool } from "./toolExecutors";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import i18next from "@/lib/i18n";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

const entry = (over: Partial<FakeEntry> & { id: string }): FakeEntry => ({
  projectId: "proj-A",
  parentId: null,
  name: over.id,
  type: "character",
  aliases: null,
  summary: `${over.id} の要約`,
  content: `${over.id} の本文`,
  tagsCache: JSON.stringify([{ name: "t" }]),
  contextMode: "mentioned",
  ...over,
});

const VISIBLE = entry({ id: "e-visible", name: "公開の人物" });
const HIDDEN = entry({
  id: "e-hidden",
  name: "秘匿の人物",
  summary: "作者が秘匿した要約",
  contextMode: "hidden",
});
const SUPPRESS = entry({ id: "e-suppress", contextMode: "suppress" });

function ids(content: unknown): string[] {
  return (content as Array<{ id: string }>).map((r) => r.id);
}

beforeEach(() => {
  h.entries = [VISIBLE, HIDDEN, SUPPRESS];
  h.phases = [];
  h.overrides = [];
  h.defs = [];
  h.vals = [];
  h.activeSceneId = "scene-1";
  h.invoke.mockReset();
  h.invoke.mockImplementation((cmd: string) => {
    if (cmd === "fts_search") {
      return Promise.resolve([
        { sourceType: "codex", id: "e-visible" },
        { sourceType: "codex", id: "e-hidden" },
      ]);
    }
    return Promise.resolve([]);
  });
  usePhaseStore.setState({
    sceneTimeIndex: buildSceneTimeIndex([]),
    resolutionMode: "reading",
  });
  setCurrentWorkspaceIdentity({
    path: "/workspace/codex-hidden-test",
    openRevision: 1,
  });
});

describe("agent tool は hidden の Codex を model に渡さない", () => {
  it("search_codex: FTS 経路", async () => {
    const res = await executeTool("search_codex", "c", {
      query: "ドラクタール",
    });
    expect(res.error).toBeUndefined();
    expect(ids(res.content)).toContain("e-visible");
    expect(ids(res.content)).not.toContain("e-hidden");
    expect(JSON.stringify(res)).not.toContain("作者が秘匿した要約");
  });

  it("search_codex: LIKE 経路（短い語）", async () => {
    const res = await executeTool("search_codex", "c", { query: "龍" });
    expect(ids(res.content)).not.toContain("e-hidden");
  });

  it("search_codex: dense だけが hidden を返しても落とす", async () => {
    h.invoke.mockImplementation((cmd: string) => {
      if (cmd === "codex_semantic_search") {
        return Promise.resolve([
          {
            entryId: "e-hidden",
            entryName: "秘匿の人物",
            entryType: "character",
            summary: "作者が秘匿した要約",
            score: 0.99,
          },
        ]);
      }
      if (cmd === "fts_search") return Promise.resolve([]);
      return Promise.resolve([]);
    });
    const res = await executeTool("search_codex", "c", { query: "龍" });
    expect(ids(res.content)).not.toContain("e-hidden");
    expect(JSON.stringify(res)).not.toContain("作者が秘匿した要約");
  });

  it("list_codex_by_type", async () => {
    const res = await executeTool("list_codex_by_type", "c", {
      type: "character",
    });
    expect(ids(res.content)).toContain("e-visible");
    expect(ids(res.content)).not.toContain("e-hidden");
  });

  it("search_codex_by_tags", async () => {
    const res = await executeTool("search_codex_by_tags", "c", {
      tags: ["t"],
    });
    expect(ids(res.content)).toContain("e-visible");
    expect(ids(res.content)).not.toContain("e-hidden");
  });

  it("find_related_entries: 結果から hidden を落とす", async () => {
    h.entries = [VISIBLE, HIDDEN];
    const res = await executeTool("find_related_entries", "c", {
      id: "e-visible",
    });
    expect(ids(res.content)).not.toContain("e-hidden");
  });

  it("find_related_entries: 起点が hidden なら存在しない id と同じ応答", async () => {
    const missing = await executeTool("find_related_entries", "c", {
      id: "e-none",
    });
    h.entries = [HIDDEN, VISIBLE];
    const res = await executeTool("find_related_entries", "c", {
      id: "e-hidden",
    });
    // fake db は where を解釈しないので、missing は空の project で作る。
    h.entries = [];
    const absent = await executeTool("find_related_entries", "c", {
      id: "e-hidden",
    });
    expect(missing.summary).toBe(absent.summary);
    expect(res.summary).toBe(absent.summary);
    expect(res.content).toEqual(absent.content);
  });

  it("get_codex_entry: hidden は存在しない id と同じ応答（本体を返さない）", async () => {
    h.entries = [];
    const absent = await executeTool("get_codex_entry", "c", {
      id: "e-hidden",
    });
    h.entries = [
      {
        ...HIDDEN,
        content: JSON.stringify({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                { type: "text", text: HIDDEN.content },
                {
                  type: "ruby",
                  attrs: { base: "秘蔵品", annotation: "ひぞうひん" },
                },
              ],
            },
          ],
        }),
      },
    ];
    const res = await executeTool("get_codex_entry", "c", { id: "e-hidden" });
    expect(res.content).toEqual(absent.content);
    expect(res.summary).toBe(absent.summary);
    expect(res.error).toBeUndefined();
    expect(JSON.stringify(res)).not.toContain("作者が秘匿した要約");
    expect(JSON.stringify(res)).not.toContain("e-hidden の本文");
    expect(JSON.stringify(res)).not.toMatch(/秘蔵品|ひぞうひん/u);
  });

  it("get_codex_entry: children の hidden も落とす", async () => {
    const parent = entry({ id: "e-parent", name: "親" });
    const child = entry({ id: "e-child", parentId: "e-parent" });
    const hiddenChild = entry({
      id: "e-hidden-child",
      parentId: "e-parent",
      contextMode: "hidden",
      summary: "秘匿の子の要約",
    });
    h.entries = [parent, child, hiddenChild];
    const res = await executeTool("get_codex_entry", "c", { id: "e-parent" });
    const childIds = ids((res.content as { children: unknown }).children);
    expect(childIds).toContain("e-child");
    expect(childIds).not.toContain("e-hidden-child");
    expect(JSON.stringify(res)).not.toContain("秘匿の子の要約");
  });

  it("sub-agent（executeReadOnlyTool）も同じ", async () => {
    const res = await executeReadOnlyTool("list_codex_by_type", "c", {
      type: "character",
    });
    expect(ids(res.content)).not.toContain("e-hidden");
  });

  it("hidden 以外（suppress・mentioned）は今のまま渡す", async () => {
    const res = await executeTool("list_codex_by_type", "c", {
      type: "character",
    });
    expect(ids(res.content)).toEqual(["e-visible", "e-suppress"]);
  });

  it("現在の場面の hidden Phase を飛ばし、未知の override は場面に従い閉じる（N1・N3）", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const node = (id: string, sortOrder: string) => ({
      id,
      projectId: "proj-A",
      parentId: null,
      nodeType: "scene" as const,
      title: id,
      synopsis: null,
      intent: null,
      sortOrder,
      status: null,
      storyTimeOrder: null,
      storyTimeLabel: null,
      povCharacterId: null,
      locationId: null,
      charCount: 0,
      createdAt: now,
      updatedAt: now,
    });
    usePhaseStore.setState({
      sceneTimeIndex: buildSceneTimeIndex([
        node("scene-1", "a0"),
        node("scene-2", "a1"),
      ]),
      resolutionMode: "reading",
    });
    h.entries = [VISIBLE, entry({ id: "e-unknown" })];
    h.phases = [
      {
        id: "ph-1",
        entryId: "e-visible",
        anchorNodeId: "scene-2",
        label: "後半",
        summaryOverride: "HIDDEN_PHASE_SUMMARY",
        contentOverride: null,
        contextModeOverride: "hidden",
        version: 0,
        createdAt: now,
        updatedAt: now,
      },
    ];
    h.phases.push({
      ...h.phases[0]!,
      id: "ph-unknown",
      entryId: "e-unknown",
      contextModeOverride: "unknown-mode",
    });
    h.activeSceneId = "scene-1";
    const turnContext = { currentSceneId: h.activeSceneId };
    h.activeSceneId = "scene-2";
    const pinnedList = await executeTool(
      "list_codex_by_type",
      "c",
      { type: "character" },
      undefined,
      turnContext,
    );
    const pinnedEntry = await executeTool(
      "get_codex_entry",
      "c",
      { id: "e-visible" },
      undefined,
      turnContext,
    );
    expect(ids(pinnedList.content)).toEqual(["e-visible", "e-unknown"]);
    expect(pinnedEntry.summary).not.toBe("Entry not found");

    const live = await executeTool("list_codex_by_type", "c", {
      type: "character",
    });
    expect(ids(live.content)).toEqual(["e-visible"]);
    expect(JSON.stringify(live.content)).not.toContain("HIDDEN_PHASE_SUMMARY");
  });

  describe.each([
    ["bogus", false],
    ["", false],
    [null, false],
    ["reading", true],
    ["story", true],
    ["auto", true],
  ] as const)("Agent Codex reads (mode %j)", (mode, visible) => {
    it.each([
      ["search_codex", { query: "公開の人物" }],
      ["get_codex_entry", { id: VISIBLE.id }],
      ["list_codex_by_type", { type: "character" }],
    ] as const)(
      "%s exposes Base only for a known Phase mode",
      async (tool, args) => {
        usePhaseStore.setState({
          sceneTimeIndex: {
            ...buildSceneTimeIndex([]),
            readingOrder: new Map([["scene-1", 0]]),
          },
          resolutionMode: mode as "reading",
        });
        h.entries = [{ ...VISIBLE, contextMode: "always" }];
        h.phases = [
          {
            id: "phase-hide",
            entryId: VISIBLE.id,
            anchorNodeId: "scene-1",
            label: "Private phase",
            summaryOverride: "Private Phase summary",
            contextModeOverride: "hidden",
          },
        ];

        const result = await executeTool(tool, "c", args);
        expect(JSON.stringify(result.content).includes(VISIBLE.name)).toBe(
          visible,
        );
        expect(JSON.stringify(result)).not.toContain("Private Phase summary");
      },
    );
  });

  it("起点を失った hidden Phase を飛ばし、起点を失った未知の override は閉じる（N1・N5）", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const node = (id: string, sortOrder: string) => ({
      id,
      projectId: "proj-A",
      parentId: null,
      nodeType: "scene" as const,
      title: id,
      synopsis: null,
      intent: null,
      sortOrder,
      status: null,
      storyTimeOrder: null,
      storyTimeLabel: null,
      povCharacterId: null,
      locationId: null,
      charCount: 0,
      createdAt: now,
      updatedAt: now,
    });
    usePhaseStore.setState({
      sceneTimeIndex: buildSceneTimeIndex([node("scene-1", "a0")]),
      resolutionMode: "reading",
    });
    const orphan = (
      id: string,
      entryId: string,
      anchorNodeId: string | null,
    ) => ({
      id,
      entryId,
      anchorNodeId,
      label: id,
      summaryOverride: null,
      contentOverride: null,
      contextModeOverride: "hidden",
      version: 0,
      createdAt: now,
      updatedAt: now,
    });
    h.entries = [
      entry({ id: "e-unknown" }),
      entry({ id: "e-null" }),
      entry({ id: "e-gone" }),
      entry({ id: "e-valid" }),
    ];
    h.phases = [
      {
        ...orphan("ph-unknown", "e-unknown", null),
        contextModeOverride: "unknown-mode",
      },
      orphan("ph-null", "e-null", null),
      orphan("ph-gone", "e-gone", "deleted-scene"),
      orphan("ph-valid", "e-valid", "scene-1"),
    ];
    h.activeSceneId = "scene-1";
    const res = await executeTool("list_codex_by_type", "c", {
      type: "character",
    });
    expect(ids(res.content)).toEqual(["e-null", "e-gone", "e-valid"]);
  });

  it("Phase が hidden を解除した Codex は base の hidden の文でなく Phase 解決後の文を返す", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const node = (id: string, sortOrder: string) => ({
      id,
      projectId: "proj-A",
      parentId: null,
      nodeType: "scene" as const,
      title: id,
      synopsis: null,
      intent: null,
      sortOrder,
      status: null,
      storyTimeOrder: null,
      storyTimeLabel: null,
      povCharacterId: null,
      locationId: null,
      charCount: 0,
      createdAt: now,
      updatedAt: now,
    });
    usePhaseStore.setState({
      sceneTimeIndex: buildSceneTimeIndex([
        node("scene-1", "a0"),
        node("scene-2", "a1"),
      ]),
      resolutionMode: "reading",
    });
    h.entries = [
      entry({
        id: "e-reveal",
        summary: "base の秘匿の要約",
        content: "base の秘匿の本文",
        contextMode: "hidden",
      }),
    ];
    h.phases = [
      {
        id: "ph-reveal",
        entryId: "e-reveal",
        anchorNodeId: "scene-2",
        label: "公開",
        summaryOverride: "公開された要約",
        contentOverride: "公開された本文",
        contextModeOverride: "mentioned",
        version: 0,
        createdAt: now,
        updatedAt: now,
      },
    ];
    h.activeSceneId = "scene-2";
    const got = await executeTool("get_codex_entry", "c", { id: "e-reveal" });
    const list = await executeTool("list_codex_by_type", "c", {
      type: "character",
    });
    for (const res of [got, list]) {
      const text = JSON.stringify(res);
      expect(text).toContain("公開された要約");
      expect(text).not.toContain("base の秘匿の要約");
      expect(text).not.toContain("base の秘匿の本文");
    }
    expect(JSON.stringify(got)).toContain("公開された本文");
    // 解除の前の場面では hidden のまま。
    h.activeSceneId = "scene-1";
    const before = await executeTool("get_codex_entry", "c", {
      id: "e-reveal",
    });
    expect(before.content).toBeNull();
  });
  describe("Phase 解決後の文・詳細", () => {
    const now = "2026-01-01T00:00:00.000Z";
    const node = (id: string, sortOrder: string) => ({
      id,
      projectId: "proj-A",
      parentId: null,
      nodeType: "scene" as const,
      title: id,
      synopsis: null,
      intent: null,
      sortOrder,
      status: null,
      storyTimeOrder: null,
      storyTimeLabel: null,
      povCharacterId: null,
      locationId: null,
      charCount: 0,
      createdAt: now,
      updatedAt: now,
    });
    it("移動の確定前は保存済みの場面順で公開を判定する", async () => {
      const { useTreeStore } = await vi.importActual<
        typeof import("@/features/tree/treeStore")
      >("@/features/tree/treeStore");
      const { updateNode } = await import("@/features/tree/api");
      publishCurrentProjectId("proj-A");
      const nodes = [node("scene-1", "a0"), node("scene-2", "a1")];
      useTreeStore.setState({
        nodes,
        projectId: "proj-A",
        activeSceneId: "scene-1",
      });
      usePhaseStore.getState().recomputeSceneOrder(nodes);
      h.activeSceneId = "scene-1";
      h.entries = [HIDDEN];
      h.phases = [
        {
          id: "reveal",
          entryId: HIDDEN.id,
          anchorNodeId: "scene-2",
          contextModeOverride: "mentioned",
          summaryOverride: "公開後の要約",
        },
      ];
      let reject!: () => void;
      vi.mocked(updateNode).mockImplementationOnce(
        () =>
          new Promise((_, fail) => {
            reject = () => fail(new Error("refused"));
          }),
      );
      const move = useTreeStore.getState().moveNode("scene-2", null, null);
      try {
        await vi.waitFor(() => expect(updateNode).toHaveBeenCalled());
        const read = await executeTool("list_codex_by_type", "c", {
          type: "character",
        });
        expect(read.error).toBeUndefined();
        expect(ids(read.content)).not.toContain(HIDDEN.id);
      } finally {
        reject();
        await move;
      }
      vi.mocked(updateNode).mockResolvedValueOnce({
        updatedAt: now,
      } as NonNullable<Awaited<ReturnType<typeof updateNode>>>);
      await useTreeStore.getState().moveNode("scene-2", null, null);
      const committed = await executeTool("list_codex_by_type", "c", {
        type: "character",
      });
      expect(ids(committed.content)).toContain(HIDDEN.id);
    });

    const phase = (entryId: string, over: Record<string, unknown>) => ({
      id: `ph-${entryId}`,
      entryId,
      anchorNodeId: "scene-2",
      label: "後半",
      summaryOverride: null,
      contentOverride: null,
      contextModeOverride: null,
      version: 0,
      createdAt: now,
      updatedAt: now,
      ...over,
    });
    beforeEach(() => {
      usePhaseStore.setState({
        sceneTimeIndex: buildSceneTimeIndex([
          node("scene-1", "a0"),
          node("scene-2", "a1"),
        ]),
        resolutionMode: "reading",
      });
      h.activeSceneId = "scene-2";
      h.defs = [
        {
          id: "d-secret",
          name: "正体",
          typeSlug: "character",
          includeInContext: true,
        },
        {
          id: "d-age",
          name: "年齢",
          typeSlug: "character",
          includeInContext: true,
        },
      ];
    });

    describe.each([false, true])(
      "項目の対象の解決（記録 %s）",
      (includeSourceBasis) => {
        const grant = {
          capability: "grant",
          chatMessageId: "message",
          executionId: "execution",
          mainOwnedProvenanceId: "provenance",
          toolCallId: "update",
        };
        const target = {
          ...entry({
            id: "target",
            name: "MARK_NAME",
            type: "MARK_TYPE",
            summary: "MARK_SUMMARY",
            content: "MARK_BODY",
          }),
          version: 7,
        };
        const update = (currentSceneId?: string | null) =>
          executeTool(
            "update_codex_entry",
            "update",
            { id: target.id, summary: "new" },
            grant,
            { currentSceneId, includeSourceBasis },
          );
        beforeEach(() => {
          publishCurrentProjectId("proj-A");
          h.defs = [];
          h.entries = [target];
          h.update
            .mockReset()
            .mockResolvedValue(
              includeSourceBasis
                ? { entityId: target.id, version: target.version }
                : target,
            );
          return () => {
            h.onPhaseRead.mockReset();
            publishCurrentProjectId(null);
          };
        });

        it.each([
          ["基本が非公開", "hidden", null, "scene-2", false],
          ["現在の段階が非公開", "mentioned", "hidden", "scene-2", true],
          ["現在の段階で公開", "hidden", "mentioned", "scene-2", true],
          ["別の場面の段階が非公開", "mentioned", "hidden", "scene-1", true],
          ["作品にない項目", null, null, "scene-2", false],
          ["場面が null", "hidden", "mentioned", null, false],
          ["場面が空", "hidden", "mentioned", "", false],
          ["場面が未指定", "hidden", "mentioned", undefined, true],
          ["読取失敗", "mentioned", null, "scene-2", false, "error"],
          ["不明な mode", "unknown", null, "scene-2", false],
          ["現在の段階が不明な mode", "mentioned", "unknown", "scene-2", false],
          ["読取中の作品切替", "mentioned", null, "scene-2", false, "switch"],
        ] as const)(
          "%s",
          async (
            _,
            contextMode,
            override,
            currentSceneId,
            found,
            effect?: "error" | "switch",
          ) => {
            h.entries = contextMode ? [{ ...target, contextMode }] : [];
            if (currentSceneId === "scene-2") h.activeSceneId = "scene-1";
            if (override)
              h.phases = [phase(target.id, { contextModeOverride: override })];
            if (effect === "error")
              h.onPhaseRead.mockImplementation(() => {
                throw new Error(`${target.name} ${target.summary}`);
              });
            if (effect === "switch")
              h.onPhaseRead.mockImplementation(() => {
                usePhaseStore.setState(({ projectEpoch }) => ({
                  projectEpoch: projectEpoch + 1,
                }));
              });
            const read = await executeTool(
              "get_codex_entry",
              "read",
              { id: target.id },
              undefined,
              { currentSceneId, includeSourceBasis },
            );
            const result = await update(currentSceneId);
            expect(read.content !== null).toBe(found);
            expect(h.update).toHaveBeenCalledTimes(found ? 1 : 0);
            if (found) {
              expect(result.error).toBeUndefined();
              expect(result.content).toEqual(
                includeSourceBasis
                  ? { id: target.id }
                  : { id: target.id, name: target.name, type: target.type },
              );
              const { capability, ...ids } = grant;
              expect(h.update).toHaveBeenCalledWith(
                expect.objectContaining({
                  entryId: target.id,
                  summary: "new",
                  requestId: expect.any(String),
                }),
                grant.chatMessageId,
                {
                  baseVersion: target.version,
                  writeOpts: {
                    ...ids,
                    agentAuthorityCapability: capability,
                    sceneId: currentSceneId,
                  },
                },
                includeSourceBasis,
              );
            } else {
              if (effect === "error") expect(read.error).toBeTruthy();
              else expect(read.summary).toBe("Entry not found");
              const error = includeSourceBasis
                ? i18next.t("common.error")
                : "Entry not found";
              expect(result).toEqual({
                toolCallId: "update",
                name: "update_codex_entry",
                content: null,
                error,
                summary: error,
                tokensUsed: 0,
              });
              expect(JSON.stringify(result)).not.toContain("MARK_");
            }
          },
        );

        it("読取完了時の作品を確認する", async () => {
          h.onPhaseRead.mockImplementation(() =>
            publishCurrentProjectId("proj-B"),
          );
          const result = await update();
          expect(h.update).not.toHaveBeenCalled();
          expect(result.error).toBeTruthy();
          expect(JSON.stringify(result)).not.toContain("MARK_");
        });

        it.each([null, "proj-B"])("作品の確認: %s", async (projectId) => {
          publishCurrentProjectId(projectId);
          const result = await update();
          expect(h.update).not.toHaveBeenCalled();
          expect(result.error).toBeTruthy();
          expect(JSON.stringify(result)).not.toContain("MARK_");
        });
      },
    );

    it("get_codex_entry: Phase で解除された hidden の詳細は base でなく解決後（null は消去）", async () => {
      h.entries = [
        entry({ id: "e-reveal", contextMode: "hidden", summary: "base" }),
      ];
      h.vals = [
        {
          entryId: "e-reveal",
          definitionId: "d-secret",
          value: "base の秘匿の正体",
        },
        {
          entryId: "e-reveal",
          definitionId: "d-age",
          value: "base の秘匿の年齢",
        },
      ];
      h.phases = [phase("e-reveal", { contextModeOverride: "mentioned" })];
      h.overrides = [
        {
          id: "o1",
          phaseId: "ph-e-reveal",
          definitionId: "d-secret",
          value: "公開された正体",
        },
        {
          id: "o2",
          phaseId: "ph-e-reveal",
          definitionId: "d-age",
          value: null,
        },
      ];
      const res = await executeTool("get_codex_entry", "c", { id: "e-reveal" });
      const details = (
        res.content as { details: Array<{ field: string; value: unknown }> }
      ).details;
      expect(details).toEqual([
        { field: "正体", value: "公開された正体" },
        { field: "年齢", value: null },
      ]);
      expect(JSON.stringify(res)).not.toContain("base の秘匿");
    });

    it("hidden でない項目の詳細は Phase の override があっても base のまま（範囲を足さない）", async () => {
      h.entries = [entry({ id: "e-ok", contextMode: "mentioned" })];
      h.vals = [
        { entryId: "e-ok", definitionId: "d-secret", value: "base の正体" },
      ];
      h.phases = [phase("e-ok", {})];
      h.overrides = [
        {
          id: "o1",
          phaseId: "ph-e-ok",
          definitionId: "d-secret",
          value: "Phase の正体",
        },
      ];
      const res = await executeTool("get_codex_entry", "c", { id: "e-ok" });
      const details = (
        res.content as { details: Array<{ field: string; value: unknown }> }
      ).details;
      expect(details).toContainEqual({ field: "正体", value: "base の正体" });
    });

    it("hidden でない項目の文は Phase の override があっても base のまま（8 経路の代表）", async () => {
      for (const mode of ["always", "mentioned", "suppress"]) {
        const id = `e-${mode}`;
        h.entries = [
          entry({
            id,
            contextMode: mode,
            summary: "base の要約",
            content: "base の本文",
          }),
        ];
        h.phases = [
          phase(id, {
            summaryOverride: "Phase の要約",
            contentOverride: "Phase の本文",
          }),
        ];
        const got = await executeTool("get_codex_entry", "c", { id });
        const content = got.content as { summary: string; body: string };
        expect(content.summary).toBe("base の要約");
        expect(content.body).toBe("base の本文");
        for (const tool of ["list_codex_by_type", "search_codex_by_tags"]) {
          const res = await executeTool(tool, "c", {
            type: "character",
            tags: ["t"],
          });
          expect(JSON.stringify(res.content)).toContain("base の要約");
          expect(JSON.stringify(res.content)).not.toContain("Phase の要約");
        }
        const search = await executeTool("search_codex", "c", { query: "龍" });
        expect(JSON.stringify(search.content)).toContain("base の要約");
        expect(JSON.stringify(search.content)).not.toContain("Phase の要約");
      }
    });

    it("search_codex: summary は null にならず空文字（Phase 解除で summary が null でも）", async () => {
      h.entries = [
        entry({ id: "e-r", contextMode: "hidden", summary: "base" }),
      ];
      h.phases = [
        phase("e-r", {
          contextModeOverride: "mentioned",
          summaryOverride: null,
        }),
      ];
      const res = await executeTool("search_codex", "c", { query: "龍" });
      for (const row of res.content as Array<{ summary: unknown }>) {
        expect(typeof row.summary).toBe("string");
      }
    });
  });
});
