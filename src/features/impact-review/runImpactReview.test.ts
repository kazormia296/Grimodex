import { describe, it, expect, vi, beforeEach } from "vitest";
import type { CodexSnapshot } from "./diff";
import { sceneDoc } from "@/lib/__fixtures__/sceneBodies";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";

// --- module mocks ---------------------------------------------------------
vi.mock("./snapshot", () => ({ buildCodexSnapshot: vi.fn() }));
vi.mock("./baseline", () => ({ getBaseline: vi.fn(), saveBaseline: vi.fn() }));
const narrowingDeps = vi.hoisted(() => ({
  semanticSearch: vi.fn(),
  invoke: vi.fn(),
}));
vi.mock("./narrowing", () => ({ narrowCandidateScenes: vi.fn() }));
const detailOverrideRows = vi.hoisted(() => ({
  list: vi.fn(
    async (_ids: string[]) =>
      [] as Array<{
        phaseId: string;
        definitionId: string;
        value: string | null;
      }>,
  ),
}));
vi.mock("@/features/codex/phaseApi", () => ({
  listPhasesByEntry: vi.fn(
    async (entryId: string) =>
      usePhaseStore.getState().phasesByEntry[entryId] ?? [],
  ),
  listDetailOverridesByPhaseIds: detailOverrideRows.list,
}));
vi.mock("@/features/semantic-search/api", () => ({
  semanticSearch: narrowingDeps.semanticSearch,
}));
vi.mock("@/lib/tauri", () => ({ invoke: narrowingDeps.invoke }));
vi.mock("@/features/post-effect/api", () => ({ runPostEffectMulti: vi.fn() }));
vi.mock("@/features/post-effect/consistencyPayloadBuilder", () => ({
  IMPACT_REVIEW_PROMPT_VERSION: "impact_review_v1.1",
}));
vi.mock("@/prompts/index", () => ({
  loadPostEffectPrompts: async () => ({ impactReviewSystem: "SYS" }),
}));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectLanguage: () => "ja",
}));
const aiSettings = { model: "m1" } as { model?: string };
vi.mock("@/features/chat/store", () => ({
  useAiSettingsStore: { getState: () => ({ settings: aiSettings }) },
}));
vi.mock("@/lib/prosemirror", async (importOriginal) => {
  const { prosemirrorToText } =
    await importOriginal<typeof import("@/lib/prosemirror")>();
  return {
    prosemirrorToText: (value: string) =>
      value === "{}" ? "scene body text" : prosemirrorToText(value),
  };
});
const dbWhere = vi.fn(() =>
  Promise.resolve([
    { id: "s2", content: "{}" },
    { id: "s1", content: "{}" },
  ]),
);
const dbSelect = vi.fn(() => ({
  from: () => ({
    where: dbWhere,
  }),
}));
vi.mock("@/db/client", () => ({
  db: {
    select: (...args: unknown[]) => dbSelect(...(args as [])),
  },
}));

import { runImpactReview } from "./runImpactReview";
import { readImpactPending } from "./readImpactPending";
import { buildCodexSnapshot } from "./snapshot";
import { getBaseline, saveBaseline } from "./baseline";
import { narrowCandidateScenes } from "./narrowing";
import { runPostEffectMulti } from "@/features/post-effect/api";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { resolveApplicablePhases } from "@/features/codex/context/resolveApplicablePhases";
import type { CodexEntryPhase } from "@/features/codex/phaseApi";

const snap: CodexSnapshot = {
  name: "アリス",
  aliases: ["アリー"],
  summary: "15歳。",
  contentPlain: "町に住む。",
  details: [
    { definitionId: "def-年齢", name: "年齢", value: "15", fieldType: "text" },
  ],
};

const sourceRevision = {
  kind: "sqlite_write_clock_v1" as const,
  expected_lineage: "5c469be051e34f31a95e0bf457806c56",
  expected_seq: "10",
};

const built = {
  snapshot: snap,
  includedDetails: new Map([["def-年齢", "年齢"]]),
  projectId: "p1",
  entryType: "character",
  entryName: snap.name,
  sourceRevision,
  contextMode: "mentioned",
  hasRestrictedPhases: false,
  summaryUnreadable: false,
  unreadablePhaseSummaryIds: new Set<string>(),
};

beforeEach(() => {
  vi.clearAllMocks();
  detailOverrideRows.list.mockReset();
  detailOverrideRows.list.mockResolvedValue([]);
  usePhaseStore.setState({
    phasesByEntry: {},
    detailOverrides: {},
    sceneTimeIndex: {
      readingOrder: new Map(),
      explicitStoryOrder: new Map(),
      inheritedStoryOrder: new Map(),
      liveSceneCount: 0,
      scheduledSceneCount: 0,
      revision: 0,
    },
    resolutionMode: "reading",
  });
  aiSettings.model = "m1";
  dbWhere.mockResolvedValue([
    { id: "s2", content: "{}" },
    { id: "s1", content: "{}" },
  ]);
  narrowingDeps.semanticSearch.mockReset();
  narrowingDeps.invoke.mockReset();
  vi.mocked(buildCodexSnapshot).mockResolvedValue(built);
  vi.mocked(narrowCandidateScenes).mockResolvedValue([]);
  vi.mocked(runPostEffectMulti).mockResolvedValue({
    runId: "r1",
    cleanup: () => {},
  });
});

describe("runImpactReview", () => {
  it("doc JSON の影響確認の本文と入力ハッシュを保つ", async () => {
    dbWhere.mockResolvedValue([{ id: "s1", content: sceneDoc }]);
    vi.mocked(getBaseline).mockResolvedValue({ ...snap, summary: "以前" });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([
      { sceneId: "s1", score: 1, matchedBy: ["dense"] },
    ]);
    await runImpactReview("e1");
    const request = vi.mocked(runPostEffectMulti).mock.calls[0][0];
    expect(request.scenes.map((s) => s.scene_text)).toEqual(["前後\n拍"]);
    expect(request.input_hash).toBe(
      "274a2179077d5d964c5b3162fe391ff36a3ef0d4192186c92850800a5f14825e",
    );
  });

  it("builds each scene payload from the phases resolved at that scene", async () => {
    const phases = [
      {
        id: "p1",
        entryId: "e1",
        anchorNodeId: "s1",
        summaryOverride: "前段階の要約",
        contentOverride: "前段階の変更",
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "p2",
        entryId: "e1",
        anchorNodeId: "s2",
        contentOverride: "後の変更",
        createdAt: "2026-01-02T00:00:00Z",
      },
    ] as CodexEntryPhase[];
    const index = {
      readingOrder: new Map([
        ["s1", 0],
        ["s2", 1],
      ]),
      explicitStoryOrder: new Map<string, string>(),
      inheritedStoryOrder: new Map<string, string>(),
      liveSceneCount: 2,
      scheduledSceneCount: 0,
      revision: 1,
    };
    usePhaseStore.setState({
      phasesByEntry: { e1: phases },
      sceneTimeIndex: index,
      resolutionMode: "reading",
    });
    const current = {
      ...snap,
      summary: "現在の基本概要",
      phases: [
        {
          phaseId: "p1",
          label: "前段階",
          summary: "前段階の要約",
          contentPlain: "前段階の変更",
          details: [],
        },
        {
          phaseId: "p2",
          label: "後段階",
          summary: null,
          contentPlain: "後の変更",
          details: [],
        },
      ],
    };
    vi.mocked(buildCodexSnapshot).mockResolvedValue({
      ...built,
      snapshot: current,
    });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([
      { sceneId: "s1", score: 1, matchedBy: ["dense"] },
      { sceneId: "s2", score: 1, matchedBy: ["dense"] },
    ]);
    vi.mocked(runPostEffectMulti).mockResolvedValue({
      runId: "r1",
      cleanup: () => {},
    });
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      summary: "以前の基本概要",
      phases: [
        {
          phaseId: "p1",
          label: "前段階",
          summary: "以前の要約",
          contentPlain: "前の前段階",
          details: [],
        },
        {
          phaseId: "p2",
          label: "後段階",
          summary: null,
          contentPlain: "前の内容",
          details: [],
        },
      ],
    });

    await runImpactReview("e1");

    const request = vi.mocked(runPostEffectMulti).mock.calls[0][0];
    const payloadByScene = new Map(
      request.scenes.map((scene) => [
        scene.scene_id,
        JSON.parse(scene.codex_payload_json) as {
          change_id: string;
          change_summary: string;
          changes: Array<{
            field: string;
            name: string | null;
            phase?: string;
            new: string;
          }>;
        },
      ]),
    );
    const resolvedIds = (sceneId: string) =>
      resolveApplicablePhases({
        phases,
        index,
        mode: "reading",
        anchor: { kind: "scene", sceneId },
      }).applicablePhases.map((phase) => phase.id);
    expect(resolvedIds("s1")).toEqual(["p1"]);
    expect(resolvedIds("s2")).toEqual(["p1", "p2"]);
    expect(
      payloadByScene
        .get("s1")
        ?.changes.map((change) => [change.phase, change.field, change.new]),
    ).toEqual([
      ["前段階", "phase_summary", "前段階の要約"],
      ["前段階", "phase_content", "前段階の変更"],
    ]);
    expect(
      payloadByScene
        .get("s2")
        ?.changes.map((change) => [change.phase, change.field, change.new]),
    ).toEqual([
      ["前段階", "phase_summary", "前段階の要約"],
      ["後段階", "phase_content", "後の変更"],
    ]);
    expect(JSON.stringify(payloadByScene.get("s2"))).not.toContain(
      "前段階の変更",
    );
    expect(payloadByScene.get("s1")?.changes).not.toContainEqual(
      expect.objectContaining({ field: "summary", new: "現在の基本概要" }),
    );
    expect(payloadByScene.get("s2")?.changes).not.toContainEqual(
      expect.objectContaining({ field: "summary", new: "現在の基本概要" }),
    );
    expect(payloadByScene.get("s1")?.change_summary).toContain("前段階");
    expect(payloadByScene.get("s1")?.change_summary).not.toContain("後段階");
    expect(payloadByScene.get("s2")?.change_summary).toContain("前段階");
    expect(payloadByScene.get("s2")?.change_summary).toContain("後段階");
    expect(payloadByScene.get("s1")?.change_id).toBe(
      payloadByScene.get("s2")?.change_id,
    );
  });
  it("excludes basic changes after null and empty phase overrides", async () => {
    const phases = [
      {
        id: "p1",
        entryId: "e1",
        anchorNodeId: "s1",
        summaryOverride: null,
        contentOverride: "phase body one",
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "p2",
        entryId: "e1",
        anchorNodeId: "s2",
        summaryOverride: null,
        contentOverride: "phase body two",
        createdAt: "2026-01-02T00:00:00Z",
      },
    ] as CodexEntryPhase[];
    const index = {
      readingOrder: new Map([
        ["s0", 0],
        ["s1", 1],
        ["s2", 2],
      ]),
      explicitStoryOrder: new Map<string, string>(),
      inheritedStoryOrder: new Map<string, string>(),
      liveSceneCount: 3,
      scheduledSceneCount: 0,
      revision: 1,
    };
    usePhaseStore.setState({
      phasesByEntry: { e1: phases },
      detailOverrides: {},
      sceneTimeIndex: index,
      resolutionMode: "reading",
    });
    vi.mocked(buildCodexSnapshot).mockResolvedValue({
      ...built,
      snapshot: {
        ...snap,
        contentPlain: "新しい基本本文",
        phases: [
          {
            phaseId: "p1",
            label: "クリア",
            summary: null,
            contentPlain: "phase body one",
            details: [],
          },
          {
            phaseId: "p2",
            label: "空欄",
            summary: null,
            contentPlain: "phase body two",
            details: [
              {
                definitionId: "def-年齢",
                name: "年齢",
                value: "",
                fieldType: "text",
              },
            ],
          },
        ],
      },
    });
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      contentPlain: "以前の基本本文",
      details: [{ definitionId: "def-年齢", name: "年齢", value: "12" }],
      phases: [
        {
          phaseId: "p1",
          label: "クリア",
          summary: null,
          contentPlain: "以前の段階本文1",
          details: [
            {
              definitionId: "def-年齢",
              name: "年齢",
              value: "13",
              fieldType: "text",
            },
          ],
        },
        {
          phaseId: "p2",
          label: "空欄",
          summary: null,
          contentPlain: "以前の段階本文2",
          details: [
            {
              definitionId: "def-年齢",
              name: "年齢",
              value: "14",
              fieldType: "text",
            },
          ],
        },
      ],
    });
    detailOverrideRows.list.mockResolvedValue([
      { phaseId: "p1", definitionId: "def-年齢", value: null },
      { phaseId: "p2", definitionId: "def-年齢", value: "" },
    ]);
    vi.mocked(narrowCandidateScenes).mockResolvedValue(
      ["s0", "s1", "s2"].map((sceneId) => ({
        sceneId,
        score: 1,
        matchedBy: ["dense"],
      })),
    );
    dbWhere.mockResolvedValueOnce([
      { id: "s0", content: "{}" },
      { id: "s1", content: "{}" },
      { id: "s2", content: "{}" },
    ]);

    await runImpactReview("e1");

    const payloadByScene = new Map(
      vi.mocked(runPostEffectMulti).mock.calls[0][0].scenes.map((scene) => [
        scene.scene_id,
        JSON.parse(scene.codex_payload_json) as {
          changes: Array<{ field: string; name: string | null }>;
        },
      ]),
    );
    const hasBasicChange = (sceneId: string, field: string) =>
      payloadByScene
        .get(sceneId)
        ?.changes.some((change) =>
          field === "detail"
            ? change.field === field && change.name === "年齢"
            : change.field === field,
        );
    expect(hasBasicChange("s0", "content")).toBe(true);
    expect(hasBasicChange("s0", "detail")).toBe(true);
    expect(hasBasicChange("s1", "content")).toBe(false);
    expect(hasBasicChange("s1", "detail")).toBe(false);
    expect(hasBasicChange("s2", "content")).toBe(false);
    expect(hasBasicChange("s2", "detail")).toBe(false);
    expect(detailOverrideRows.list).toHaveBeenCalledWith(["p1", "p2"]);
  });

  it.each(["reading", "story", "auto"] as const)(
    "does not send changes from existing phases without a live position (%s)",
    async (resolutionMode) => {
      const phases = [
        {
          id: "null-anchor",
          entryId: "e1",
          anchorNodeId: null,
          summaryOverride: null,
          contentOverride: "new null-anchor value",
          createdAt: "2026-01-01T00:00:00Z",
        },
        {
          id: "archived",
          entryId: "e1",
          anchorNodeId: "archived-scene",
          summaryOverride: null,
          contentOverride: "new archived value",
          createdAt: "2026-01-02T00:00:00Z",
        },
      ] as CodexEntryPhase[];
      usePhaseStore.setState({
        phasesByEntry: { e1: phases },
        sceneTimeIndex: {
          readingOrder: new Map([["s1", 0]]),
          explicitStoryOrder: new Map(),
          inheritedStoryOrder: new Map(),
          liveSceneCount: 1,
          scheduledSceneCount: 0,
          revision: 1,
        },
        resolutionMode,
      });
      vi.mocked(buildCodexSnapshot).mockResolvedValue({
        ...built,
        snapshot: {
          ...snap,
          phases: phases.map((phase) => ({
            phaseId: phase.id,
            label: phase.id,
            summary: null,
            contentPlain: phase.contentOverride ?? "",
            details: [],
          })),
        },
      });
      vi.mocked(getBaseline).mockResolvedValue({
        ...snap,
        phases: phases.map((phase) => ({
          phaseId: phase.id,
          label: phase.id,
          summary: null,
          contentPlain: "old value",
          details: [],
        })),
      });
      vi.mocked(narrowCandidateScenes).mockResolvedValue([
        { sceneId: "s1", score: 1, matchedBy: ["dense"] },
      ]);

      const result = await runImpactReview("e1");

      expect(result.status).toBe("no-candidates");
      expect(runPostEffectMulti).not.toHaveBeenCalled();
      expect(saveBaseline).toHaveBeenCalled();
    },
  );

  it("does not send a phase change when its starting scene is missing", async () => {
    const phase = {
      id: "null-anchor",
      entryId: "e1",
      anchorNodeId: null,
      summaryOverride: null,
      contentOverride: "new value without a starting scene",
      createdAt: "2026-01-01T00:00:00Z",
    } as CodexEntryPhase;
    usePhaseStore.setState({
      phasesByEntry: { e1: [phase] },
      sceneTimeIndex: {
        readingOrder: new Map([["s1", 0]]),
        explicitStoryOrder: new Map(),
        inheritedStoryOrder: new Map(),
        liveSceneCount: 1,
        scheduledSceneCount: 0,
        revision: 1,
      },
    });
    vi.mocked(buildCodexSnapshot).mockResolvedValue({
      ...built,
      snapshot: {
        ...snap,
        phases: [
          {
            phaseId: phase.id,
            label: phase.id,
            summary: null,
            contentPlain: phase.contentOverride,
            details: [],
          },
        ],
      },
    });
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      phases: [
        {
          phaseId: phase.id,
          label: phase.id,
          summary: null,
          contentPlain: "old value",
          details: [],
        },
      ],
    });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([
      { sceneId: "s1", score: 1, matchedBy: ["dense"] },
    ]);

    const result = await runImpactReview("e1");

    expect(result.status).toBe("no-candidates");
    expect(runPostEffectMulti).not.toHaveBeenCalled();
    expect(saveBaseline).toHaveBeenCalled();
  });

  it("keeps sending a change for a deleted phase", async () => {
    vi.mocked(buildCodexSnapshot).mockResolvedValue({
      ...built,
      snapshot: {
        ...snap,
        phases: [
          {
            phaseId: "deleted",
            label: "削除済み",
            summary: "new deleted-phase value",
            contentPlain: null,
            details: [],
          },
        ],
      },
    });
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      phases: [
        {
          phaseId: "deleted",
          label: "削除済み",
          summary: "old deleted-phase value",
          contentPlain: null,
          details: [],
        },
      ],
    });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([
      { sceneId: "s1", score: 1, matchedBy: ["dense"] },
    ]);

    const result = await runImpactReview("e1");

    expect(result.status).toBe("started");
    const payload = JSON.parse(
      vi.mocked(runPostEffectMulti).mock.calls[0][0].scenes[0]
        .codex_payload_json,
    );
    expect(payload.changes).toContainEqual(
      expect.objectContaining({
        field: "phase_summary",
        phase: "削除済み",
        new: "new deleted-phase value",
      }),
    );
  });

  it("sends a basic summary change to scenes with no phase summary override", async () => {
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      summary: "以前の基本概要",
    });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([
      { sceneId: "s1", score: 1, matchedBy: ["dense"] },
    ]);

    const result = await runImpactReview("e1");

    expect(result.status).toBe("started");
    const payload = JSON.parse(
      vi.mocked(runPostEffectMulti).mock.calls[0][0].scenes[0]
        .codex_payload_json,
    );
    expect(payload.changes).toContainEqual({
      field: "summary",
      name: null,
      old: "以前の基本概要",
      new: snap.summary,
    });
  });

  it("returns no-change and does NOT run when baseline equals current", async () => {
    vi.mocked(getBaseline).mockResolvedValue({ ...snap });
    const res = await runImpactReview("e1");
    expect(res.status).toBe("no-change");
    expect(res.changeCount).toBe(0);
    expect(runPostEffectMulti).not.toHaveBeenCalled();
    expect(saveBaseline).not.toHaveBeenCalled();
  });

  it("returns no-candidates and advances baseline when diff exists but no scenes match", async () => {
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([]);
    const res = await runImpactReview("e1");
    expect(res.status).toBe("no-candidates");
    expect(res.changeCount).toBeGreaterThan(0);
    expect(runPostEffectMulti).not.toHaveBeenCalled();
    expect(saveBaseline).toHaveBeenCalledWith(
      "p1",
      "e1",
      snap,
      undefined,
      sourceRevision,
    );
  });

  it("advances baseline when candidates yield no live scenes", async () => {
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([
      { sceneId: "s1", score: 1, matchedBy: ["dense"] },
    ]);
    dbWhere.mockResolvedValue([]);

    const result = await runImpactReview("e1");

    expect(result.status).toBe("no-candidates");
    expect(saveBaseline).toHaveBeenCalled();
    expect(runPostEffectMulti).not.toHaveBeenCalled();
  });

  it("does not advance baseline when zero live scenes include archived candidates", async () => {
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([
      { sceneId: "s1", score: 1, matchedBy: ["dense"] },
    ]);
    dbWhere
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "s1", content: "{}" }]);

    const result = await runImpactReview("e1");

    expect(result.status).toBe("no-candidates");
    expect(saveBaseline).not.toHaveBeenCalled();
    expect(runPostEffectMulti).not.toHaveBeenCalled();
  });

  it("passes the changed entry id so narrowing can load semantic-linked scenes", async () => {
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([]);

    await runImpactReview("e1");

    expect(narrowCandidateScenes).toHaveBeenCalledWith(
      "p1",
      "e1",
      expect.any(String),
      ["アリス", "アリー"],
      { limit: 30 },
    );
  });

  it("keeps pending changes when live and excluded archived candidates coexist", async () => {
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    });
    const candidates = [
      { sceneId: "s1", score: 1, matchedBy: ["dense"] as const },
    ] as Awaited<ReturnType<typeof narrowCandidateScenes>>;
    candidates.excludedArchivedSceneIds = ["s2"];
    vi.mocked(narrowCandidateScenes).mockResolvedValue(candidates);
    dbWhere.mockResolvedValueOnce([{ id: "s1", content: "{}" }]);
    vi.mocked(runPostEffectMulti).mockResolvedValue({
      runId: "r1",
      cleanup: () => {},
    });

    const result = await runImpactReview("e1");
    expect(result.status).toBe("started");
    const [request, callbacks] = vi.mocked(runPostEffectMulti).mock.calls[0];
    expect(request.scenes.map((scene) => scene.scene_id)).toEqual(["s1"]);
    await callbacks.onDone?.({ run_id: "r1", annotation_count: 0 });

    expect(saveBaseline).not.toHaveBeenCalled();
    expect(await readImpactPending("e1")).toEqual({
      state: "pending",
      changeCount: 1,
    });
  });

  it("keeps pending changes when actual narrowing finds only an archived FTS match", async () => {
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    });
    dbWhere.mockResolvedValueOnce([]);
    narrowingDeps.semanticSearch.mockResolvedValue([]);
    narrowingDeps.invoke.mockImplementation(async (_command, args) =>
      args.scope === "scenes"
        ? [{ sourceType: "scene", id: "archived-scene" }]
        : [],
    );
    const { narrowCandidateScenes: actualNarrow } =
      await vi.importActual<typeof import("./narrowing")>("./narrowing");
    vi.mocked(narrowCandidateScenes).mockImplementation(actualNarrow);

    const result = await runImpactReview("e1");

    expect(result.status).toBe("no-candidates");
    expect(saveBaseline).not.toHaveBeenCalled();
    expect(await readImpactPending("e1")).toEqual({
      state: "pending",
      changeCount: 1,
    });
  });

  it("keeps pending changes after a real narrowing run finds live and archived candidates", async () => {
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    });
    const archivedCandidateRows = [
      { id: "live-scene", content: "{}", archivedAt: null },
      {
        id: "archived-scene",
        content: JSON.stringify({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                {
                  type: "text",
                  text: "アリス",
                  marks: [
                    {
                      type: "codexSemanticLink",
                      attrs: { entryId: "e1", label: "アリス" },
                    },
                  ],
                },
              ],
            },
          ],
        }),
        archivedAt: "2025-01-01T00:00:00.000Z",
      },
      { id: "live-scene", content: "{}" },
    ];
    dbWhere.mockResolvedValue(archivedCandidateRows);
    narrowingDeps.semanticSearch.mockResolvedValue([]);
    narrowingDeps.invoke.mockImplementation(async (_command, args) =>
      args.scope === "scenes"
        ? [{ sourceType: "scene", id: "archived-scene" }]
        : args.scope === "scenes_live"
          ? [{ sourceType: "scene", id: "live-scene" }]
          : [],
    );
    const { narrowCandidateScenes: actualNarrow } =
      await vi.importActual<typeof import("./narrowing")>("./narrowing");
    vi.mocked(narrowCandidateScenes).mockImplementation(actualNarrow);
    vi.mocked(runPostEffectMulti).mockResolvedValue({
      runId: "r1",
      cleanup: () => {},
    });

    const result = await runImpactReview("e1");

    expect(result.status).toBe("started");
    const [, callbacks] = vi.mocked(runPostEffectMulti).mock.calls[0];
    await callbacks.onDone?.({ run_id: "r1", annotation_count: 0 });

    expect(saveBaseline).not.toHaveBeenCalled();
    expect(await readImpactPending("e1")).toEqual({
      state: "pending",
      changeCount: 1,
    });
  });

  it("keeps pending changes when every returned scene is archived", async () => {
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([
      { sceneId: "archived-scene", score: 1, matchedBy: ["dense"] },
    ]);
    dbWhere
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "archived-scene", content: "{}" }]);

    const result = await runImpactReview("e1");

    expect(result.status).toBe("no-candidates");
    expect(saveBaseline).not.toHaveBeenCalled();
    expect(await readImpactPending("e1")).toEqual({
      state: "pending",
      changeCount: 1,
    });
  });

  it("uses an empty recorded model before settings are loaded and preserves a saved model", async () => {
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([
      { sceneId: "s1", score: 1, matchedBy: ["dense"] },
    ]);
    vi.mocked(runPostEffectMulti).mockResolvedValue({
      runId: "r1",
      cleanup: () => {},
    });

    aiSettings.model = undefined;
    await runImpactReview("e1");
    expect(vi.mocked(runPostEffectMulti).mock.calls[0][0].model).toBe("");

    vi.mocked(runPostEffectMulti).mockClear();
    aiSettings.model = "saved-model";
    await runImpactReview("e1");
    expect(vi.mocked(runPostEffectMulti).mock.calls[0][0].model).toBe(
      "saved-model",
    );
  });

  it("starts a run with impact_review payload when candidates exist", async () => {
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([
      { sceneId: "s1", score: 1, matchedBy: ["dense"] },
      { sceneId: "s2", score: 0.5, matchedBy: ["sparse"] },
    ]);
    vi.mocked(runPostEffectMulti).mockResolvedValue({
      runId: "r1",
      cleanup: () => {},
    });

    const res = await runImpactReview("e1");
    expect(res.status).toBe("started");
    expect(res.candidateSceneCount).toBe(2);
    expect(res.runId).toBe("r1");

    const [req] = vi.mocked(runPostEffectMulti).mock.calls[0];
    expect(req.effect_type).toBe("impact_review");
    expect(req.prompt_version).toBe("impact_review_v1.1");
    expect(req.source_guard).toEqual(sourceRevision);
    expect(req.scenes).toHaveLength(2);
    const payload = JSON.parse(req.scenes[0].codex_payload_json);
    expect(payload.entry_id).toBe("e1");
    expect(payload.entry_name).toBe("アリス");
    expect(payload.change_id).toBeTruthy();
    expect(
      payload.changes.some((c: { name: string }) => c.name === "年齢"),
    ).toBe(true);
    // baseline only advances AFTER the run completes (onDone)
    expect(saveBaseline).not.toHaveBeenCalled();
  });

  it("sends a plain summary diff while retaining the stored summary for the baseline", async () => {
    const current = {
      ...snap,
      summary: summaryDocFromPlain("テストの概要\n二行目"),
    };
    vi.mocked(buildCodexSnapshot).mockResolvedValue({
      ...built,
      snapshot: current,
    });
    vi.mocked(getBaseline).mockResolvedValue({
      ...current,
      summary: summaryDocFromPlain("一行目"),
    });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([
      { sceneId: "s1", score: 1, matchedBy: ["dense"] },
    ]);
    vi.mocked(runPostEffectMulti).mockResolvedValue({
      runId: "r1",
      cleanup: () => {},
    });

    expect((await runImpactReview("e1")).status).toBe("started");
    const [req, callbacks] = vi.mocked(runPostEffectMulti).mock.calls[0];
    expect(JSON.parse(req.scenes[0].codex_payload_json).changes).toEqual([
      {
        field: "summary",
        name: null,
        old: "一行目",
        new: "テストの概要\n二行目",
      },
    ]);
    expect(req.scenes[0].codex_payload_json).not.toContain(
      '\\"type\\":\\"doc\\"',
    );
    await callbacks.onDone?.({ run_id: "r1", annotation_count: 0 });
    expect(saveBaseline).toHaveBeenCalledWith(
      "p1",
      "e1",
      current,
      undefined,
      sourceRevision,
    );
  });

  it("fetches scene texts in a single batched query, preserving candidate order", async () => {
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([
      { sceneId: "s1", score: 1, matchedBy: ["dense"] },
      { sceneId: "s2", score: 0.5, matchedBy: ["sparse"] },
    ]);
    vi.mocked(runPostEffectMulti).mockResolvedValue({
      runId: "r1",
      cleanup: () => {},
    });

    await runImpactReview("e1");
    expect(dbSelect).toHaveBeenCalledTimes(1); // per-candidate ではなく一括 SELECT
    const [req] = vi.mocked(runPostEffectMulti).mock.calls[0];
    // DB が s2, s1 の順で返しても candidates の順序を維持する
    expect(req.scenes.map((s) => s.scene_id)).toEqual(["s1", "s2"]);
  });

  it("advances the baseline when the run completes (onDone wrapper)", async () => {
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([
      { sceneId: "s1", score: 1, matchedBy: ["dense"] },
    ]);
    let captured: ((e: unknown) => void | Promise<void>) | undefined;
    vi.mocked(runPostEffectMulti).mockImplementation(async (_req, cbs) => {
      captured = cbs.onDone as typeof captured;
      return { runId: "r1", cleanup: () => {} };
    });
    const onDone = vi.fn();

    await runImpactReview("e1", { onDone });
    expect(saveBaseline).not.toHaveBeenCalled();
    await captured?.({ run_id: "r1", annotation_count: 3 });
    expect(saveBaseline).toHaveBeenCalledWith(
      "p1",
      "e1",
      snap,
      undefined,
      sourceRevision,
    );
    expect(onDone).toHaveBeenCalled(); // user callback still fires
  });

  it("aborts before dispatch when beforeStart observes a changed final snapshot", async () => {
    const changed = {
      ...built,
      snapshot: { ...snap, summary: "16歳。" },
    };
    vi.mocked(buildCodexSnapshot)
      .mockResolvedValueOnce(built)
      .mockResolvedValueOnce(changed);
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([
      { sceneId: "s1", score: 1, matchedBy: ["dense"] },
    ]);
    const dispatch = vi.fn(async () => ({
      run_id: "r1",
      from_cache: false,
    }));
    vi.mocked(runPostEffectMulti).mockImplementation(
      async (_req, callbacks) => {
        await callbacks.beforeStart?.();
        const result = await dispatch();
        return { runId: result.run_id, cleanup: () => {} };
      },
    );

    const result = await runImpactReview("e1");

    expect(result.status).toBe("source-changed");
    expect(result.candidateSceneCount).toBe(1);
    expect(buildCodexSnapshot).toHaveBeenCalledTimes(2);
    expect(dispatch).not.toHaveBeenCalled();
    expect(saveBaseline).not.toHaveBeenCalled();
  });

  it("rebases the guard after unrelated writes when the exact source payload is unchanged", async () => {
    const changedRevision = {
      ...sourceRevision,
      expected_seq: "11",
    };
    vi.mocked(buildCodexSnapshot)
      .mockResolvedValueOnce(built)
      .mockResolvedValueOnce({
        ...built,
        sourceRevision: changedRevision,
      });
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([
      { sceneId: "s1", score: 1, matchedBy: ["dense"] },
    ]);
    vi.mocked(runPostEffectMulti).mockImplementation(async (req, callbacks) => {
      await callbacks.beforeStart?.();
      expect(req.source_guard).toEqual(changedRevision);
      return { runId: "r1", cleanup: () => {} };
    });

    const result = await runImpactReview("e1");

    expect(result.status).toBe("started");
    expect(buildCodexSnapshot).toHaveBeenCalledTimes(2);
    expect(dbWhere).toHaveBeenCalledTimes(2);
  });

  it("aborts when candidate membership changes before the final source guard", async () => {
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    });
    vi.mocked(narrowCandidateScenes)
      .mockResolvedValueOnce([
        { sceneId: "s1", score: 1, matchedBy: ["dense"] },
      ])
      .mockResolvedValueOnce([
        { sceneId: "s1", score: 1, matchedBy: ["dense"] },
        { sceneId: "s2", score: 1, matchedBy: ["semantic"] },
      ]);
    const dispatch = vi.fn();
    vi.mocked(runPostEffectMulti).mockImplementation(
      async (_req, callbacks) => {
        await callbacks.beforeStart?.();
        dispatch();
        return { runId: "r1", cleanup: () => {} };
      },
    );

    const result = await runImpactReview("e1");

    expect(result.status).toBe("source-changed");
    expect(dispatch).not.toHaveBeenCalled();
    expect(saveBaseline).not.toHaveBeenCalled();
  });

  it("aborts when another review advances the baseline before dispatch", async () => {
    const initialBaseline = {
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    };
    vi.mocked(getBaseline)
      .mockResolvedValueOnce(initialBaseline)
      .mockResolvedValueOnce({
        ...initialBaseline,
        details: [{ name: "年齢", value: "13", fieldType: "text" }],
      });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([
      { sceneId: "s1", score: 1, matchedBy: ["dense"] },
    ]);
    const dispatch = vi.fn();
    vi.mocked(runPostEffectMulti).mockImplementation(
      async (_req, callbacks) => {
        await callbacks.beforeStart?.();
        dispatch();
        return { runId: "r1", cleanup: () => {} };
      },
    );

    const result = await runImpactReview("e1");

    expect(result.status).toBe("source-changed");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("rejects a changed baseline payload even when its stored hash is unchanged", async () => {
    const contentHashSymbol = Symbol.for(
      "grimodex.impactReviewBaseline.contentHash",
    );
    const initialBaseline = {
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    };
    const changedBaseline = {
      ...initialBaseline,
      details: [{ name: "年齢", value: "13", fieldType: "text" }],
    };
    Object.defineProperty(initialBaseline, contentHashSymbol, {
      value: "deadbeef",
    });
    Object.defineProperty(changedBaseline, contentHashSymbol, {
      value: "deadbeef",
    });
    vi.mocked(getBaseline)
      .mockResolvedValueOnce(initialBaseline)
      .mockResolvedValueOnce(changedBaseline);
    vi.mocked(narrowCandidateScenes).mockResolvedValue([
      { sceneId: "s1", score: 1, matchedBy: ["dense"] },
    ]);
    const dispatch = vi.fn();
    vi.mocked(runPostEffectMulti).mockImplementation(
      async (_req, callbacks) => {
        await callbacks.beforeStart?.();
        dispatch();
        return { runId: "r1", cleanup: () => {} };
      },
    );

    const result = await runImpactReview("e1");

    expect(result.status).toBe("source-changed");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("does not advance a zero-candidate baseline when a semantic candidate appears", async () => {
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    });
    vi.mocked(narrowCandidateScenes)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { sceneId: "s1", score: 1, matchedBy: ["semantic"] },
      ]);

    const result = await runImpactReview("e1");

    expect(result.status).toBe("source-changed");
    expect(saveBaseline).not.toHaveBeenCalled();
    expect(runPostEffectMulti).not.toHaveBeenCalled();
  });

  it("aborts when a selected scene changed before the final source guard", async () => {
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([
      { sceneId: "s1", score: 1, matchedBy: ["dense"] },
    ]);
    dbWhere
      .mockResolvedValueOnce([{ id: "s1", content: "{}" }])
      .mockResolvedValueOnce([
        {
          id: "s1",
          content: "__changed__",
        },
      ]);
    const dispatch = vi.fn();
    vi.mocked(runPostEffectMulti).mockImplementation(
      async (_req, callbacks) => {
        await callbacks.beforeStart?.();
        dispatch();
        return { runId: "r1", cleanup: () => {} };
      },
    );

    const result = await runImpactReview("e1");

    expect(result.status).toBe("source-changed");
    expect(result.candidateSceneCount).toBe(1);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("maps an atomic backend source mismatch to retryable source-changed without advancing baseline", async () => {
    vi.mocked(getBaseline).mockResolvedValue({
      ...snap,
      details: [{ name: "年齢", value: "12", fieldType: "text" }],
    });
    vi.mocked(narrowCandidateScenes).mockResolvedValue([
      { sceneId: "s1", score: 1, matchedBy: ["dense"] },
    ]);
    vi.mocked(runPostEffectMulti).mockRejectedValue(
      new Error("IMPACT_SOURCE_CHANGED: sqlite revision mismatch"),
    );

    const result = await runImpactReview("e1");

    expect(result.status).toBe("source-changed");
    expect(result.candidateSceneCount).toBe(1);
    expect(saveBaseline).not.toHaveBeenCalled();
  });
});
