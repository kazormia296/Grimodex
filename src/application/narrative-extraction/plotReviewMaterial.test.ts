import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import * as chat from "@/features/chat/chatApi";
import { usePhaseStore } from "@/features/codex/phaseStore";
import * as plot from "@/features/plot-threads/api";
import { matchPlotThreadForReview } from "@/features/plot-threads/extraction/existingThreadMatcher";
import { parsePlotReviewResponse } from "@/features/plot-threads/extraction/plotReviewInput";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { runPlotReviewExtractionCore } from "./aiTasks/plotReviewExtractionCore";
import { buildD4PlotReviewUnits } from "./d4PlotReviewUnits";
import {
  collectPlotReviewMaterial,
  type PlotReviewMaterialServices,
  type PlotReviewScope,
} from "./plotReviewMaterial";
import { defaultProjectSnapshotAdapterServices } from "./projectSnapshotAdapter";
import * as proposals from "./proposalRepository";

const projectId = "project";
const workspace = { path: "workspace", openRevision: 1 };
const all = { kind: "project" } as const;
const chapters = (...folderIds: [string, ...string[]]) => ({
  kind: "chapters" as const,
  folderIds,
});
function instruction(value: string) {
  useSettingsStore.setState({ cache: { "aiPrompt.custom.plotThread": value } });
}

beforeEach(() => {
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity(workspace);
  useSettingsStore.setState({ projectId, isLoaded: true });
  instruction("短く");
  usePhaseStore.setState({
    sceneTimeIndex: {
      readingOrder: new Map(
        ["a", "hidden", "b", "outside", "c"].map((id, i) => [id, i]),
      ),
      explicitStoryOrder: new Map(),
      inheritedStoryOrder: new Map(),
      liveSceneCount: 5,
      scheduledSceneCount: 0,
      revision: 1,
    },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
  useSettingsStore.setState(useSettingsStore.getInitialState());
  usePhaseStore.setState(usePhaseStore.getInitialState());
});

function doc(text: string) {
  return JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
}
function node(
  id: string,
  parentId: string | null,
  sortOrder: string,
  nodeType = "scene",
  contextMode: string | null = null,
) {
  return {
    id,
    projectId,
    parentId,
    sortOrder,
    nodeType,
    contextMode,
    title: `題${id}`,
    content: doc(`文${id}`),
    storyTimeOrder: null,
    sourceUri: null,
    version: 1,
    updatedAt: "2026-01-01T00:00:00Z",
  };
}
function entry(id: string, alias: string, contextMode = "mentioned") {
  return {
    id,
    projectId,
    name: `名${id}`,
    content: doc(`本文${id}`),
    summary: null as string | null,
    contextMode,
    aliases: JSON.stringify([alias]),
    excludedAliases: "[]",
    version: 1,
  };
}
function fixture() {
  const nodes = [
    node("c", "last", "a0"),
    node("last", null, "a2", "folder"),
    node("outside", null, "a1"),
    node("b", "inner", "a0"),
    node("inner", "first", "a3", "folder"),
    node("hidden", "first", "a2", "scene", "hidden"),
    node("note", "first", "a1", "note", "hidden"),
    node("a", "first", "a0"),
    node("first", null, "a0", "folder"),
  ];
  const scene = (id: string) => nodes.find((n) => n.id === id)!;
  scene("a").content = doc("旅に出る。星、海、月、山。");
  scene("b").content = doc("帰り道を見つける。");
  const entries = [
    entry("公開", "星"),
    entry("非公開", "海", "hidden"),
    entry("段階", "月"),
    entry("破損", "山"),
  ];
  entries[3].excludedAliases = "{";
  const phase = {
    id: "phase",
    entryId: "段階",
    anchorNodeId: "b",
    label: "変化",
    version: 1,
    contextModeOverride: "hidden",
    contentOverride: null,
    summaryOverride: null,
    createdAt: "",
    updatedAt: "",
  };
  const detail = {
    entryId: "公開",
    definitionId: "def",
    fieldType: "text",
    fieldName: "色",
    value: doc("白色"),
  };
  const threads = ["同名", "同名", "", "範囲外"].map((name, i) => ({
    id: `thread-${i}`,
    projectId,
    name,
    version: i + 1,
    description: "筋の説明",
  }));
  const links = ["b", "hidden", "outside"].map((nodeId, i) => ({
    id: `link-${i}`,
    nodeId,
    threadId: i === 2 ? "thread-3" : "thread-0",
    phaseType: "develop" as const,
    version: 3,
    note: "印のメモ",
  }));
  const project = { id: projectId, language: "ja" };
  const release = vi.fn();
  const openReadPhase = vi.fn();
  const save = {
    ...defaultProjectSnapshotAdapterServices,
    canFlushCompleteScope: vi.fn(async () => true),
    acquireSourceReadLease: async () => ({ openReadPhase, release }),
    hasPendingAutoSave: vi.fn((_id: string) => false),
    hasPendingDraft: () => false,
    hasPendingDocumentMutation: () => false,
    hasPendingWriteBack: () => false,
    hasExternalConflict: vi.fn((_id: string) => false),
    flushAutoSaves: vi.fn(async () => {}),
    loadSourceRows: vi.fn(async (id: string, ids: readonly string[]) =>
      ids.map((nodeId, orderIndex) => ({
        ...scene(nodeId),
        projectId: id,
        nodeId,
        orderIndex,
      })),
    ),
  };
  const services = {
    save,
    getProject: async () => project,
    listNodes: async () => nodes.map((n) => ({ ...n })),
    listCodexEntriesForContext: async () => entries,
    listContextDetailsByEntryIds: async () => [detail],
    listPhasesByEntryIds: async () => [phase],
    listDetailOverridesByPhaseIds: async () => [],
    listPlotThreads: async () => threads,
    listPlotThreadLinks: vi.fn(async () => links),
  } satisfies PlotReviewMaterialServices;
  const collect = (scope: PlotReviewScope = all) =>
    collectPlotReviewMaterial(
      { projectId, scope, capsMaxOutputTokens: 8000 },
      services,
    );
  async function material(scope: PlotReviewScope = all) {
    const result = await collect(scope);
    if (!result.ok) throw new Error(result.reason);
    return result;
  }
  return {
    nodes,
    scene,
    entries,
    phase,
    detail,
    threads,
    links,
    project,
    save,
    services,
    collect,
    material,
    release,
    openReadPhase,
  };
}

describe("保存済みの作品から筋の確認材料を集める", () => {
  it.each([
    [chapters("first"), ["a", "b"]],
    [chapters("last", "inner", "first", "first"), ["a", "b", "c"]],
    [all, ["a", "b", "outside", "c"]],
  ] as const)(
    "選択範囲を読む順に一度ずつ並べる %j",
    async (scope, expected) => {
      const { input, units } = await fixture().material(scope);
      expect(input.scenes.map((s) => s.sceneId)).toEqual(expected);
      expect(units.snapshot.documents.map((d) => d.origin.nodeId)).toEqual(
        expected,
      );
      expect([...units.sceneDocumentRefs.keys()]).toEqual(expected);
      expect(units.sourceViews.map((v) => v.text)).toEqual(
        input.scenes.map((s) => s.bodyText),
      );
      expect(units).toMatchObject({
        coverage: "partial",
        scopeEntry: "unknown",
        hasStableClosureEvidence: false,
      });
    },
  );

  it("全場面がそろった時だけ完全とする", async () => {
    const f = fixture();
    f.scene("hidden").contextMode = null;
    expect((await f.material()).units.coverage).toBe("complete");
    expect((await f.material(chapters("first"))).units.coverage).toBe(
      "partial",
    );
  });

  it("除外した場面・ノート・項目は写しにも選別にも残さない", async () => {
    const { input, units } = await fixture().material();
    expect(JSON.stringify({ input, units })).not.toMatch(
      /題hidden|文hidden|題note|文note|非公開|段階|破損/,
    );
    expect(input.codexEntries).toMatchObject([
      {
        name: "名公開",
        content: "本文公開",
        details: [{ label: "色", value: "白色" }],
      },
    ]);
    expect(input.existingThreadNames).toEqual(["同名", "同名", "", "範囲外"]);
    expect(JSON.stringify([input, units.catalog])).not.toMatch(
      /thread-|link-|筋の説明|印のメモ/,
    );
    expect(input).toMatchObject({
      customInstruction: "短く",
      language: "ja",
      capsMaxOutputTokens: 8000,
    });
  });

  it("途中の場面を外しても引用と文書の印が同じ場面を指す", async () => {
    const { input, units } = await fixture().material(chapters("first"));
    const parse = parsePlotReviewResponse(
      JSON.stringify({
        version: "plot-review-response@1",
        candidates: [
          {
            name: "帰還",
            description: "旅",
            centralConcern: "帰路を探す",
            developments: [
              ["S0002", "帰り道を見つける", "progresses"],
              ["S0001", "旅に出る", "establishes"],
            ].map(([sourceRef, quote, advancement]) => ({
              advancement,
              materiality: "major",
              centrality: "primary",
              explanation: quote,
              citations: [{ sourceRef, quote }],
            })),
          },
        ],
      }),
      {
        sources: new Map(input.scenes.map((s) => [s.sourceRef, s.sceneId])),
        entryIds: new Set(),
      },
    );
    if (!parse.ok) throw new Error(parse.reason);
    let id = 0;
    const result = await buildD4PlotReviewUnits({
      ...units,
      parse,
      prominence: "supporting",
      createId: () => `id-${++id}`,
    });
    expect(result.drops).toEqual([]);
    expect(units.sceneDocumentRefs.get("b")).toBe("D000002");
    expect(result.items[0].anchors[0]).toMatchObject({
      documentRef: "D000002",
      quote: "帰り道を見つける",
    });
  });

  it("名前や場面が重なっても自動確定せず、確定した筋だけ印を引く", async () => {
    const { units, threadRows, markerRows } = await fixture().material(
      chapters("first"),
    );
    expect(units.catalog.map((r) => r.markerDocumentRefs)).toEqual([
      ["D000002"],
      [],
      [],
      [],
    ]);
    for (const nameSuggestion of ["同名", "", "範囲外"]) {
      expect(
        matchPlotThreadForReview(
          {
            nameSuggestion,
            coreKind: "composite",
            markerDocumentRefs: ["D000002"],
          },
          units.catalog,
        ).status,
      ).not.toBe("resolved");
    }
    expect(threadRows.get("PT0001")).toEqual({ id: "thread-0", version: 1 });
    const bound = {
      existingResolution: {
        status: "resolved",
        ref: "PT0001",
        method: "user-confirmed",
      },
    } as const;
    const marker = { documentRef: "D000002", primaryPhase: "develop" } as const;
    const existing = units.resolveExistingMarker(bound, marker);
    if (existing.status !== "same") throw new Error(existing.status);
    expect(markerRows.get(existing.markerRef)).toEqual({
      id: "link-0",
      version: 3,
    });
    expect(markerRows.size).toBe(1);
    expect(
      units.resolveExistingMarker(bound, {
        ...marker,
        primaryPhase: "introduce",
      }),
    ).toEqual({
      status: "same-scene-different-phase",
      markerRefs: [existing.markerRef],
    });
    expect(
      units.resolveExistingMarker(
        { existingResolution: { status: "none" } },
        marker,
      ),
    ).toEqual({ status: "absent" });
  });

  it("再確認は最初の範囲だけを使い、作品の開き直しを拒む", async () => {
    const scope = chapters("first");
    const { recheck, input } = await fixture().material(scope);
    scope.folderIds[0] = "last";
    expect(await recheck()).toBe(input.planDigest);
    setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 });
    await expect(recheck()).rejects.toThrow();
  });

  type Fixture = ReturnType<typeof fixture>;
  it.each<[string, (f: Fixture) => void]>([
    [
      "本文",
      (f) => {
        f.scene("b").content = doc("変更");
      },
    ],
    [
      "項目の本文",
      (f) => {
        f.entries[0].content = doc("変更");
      },
    ],
    [
      "詳細",
      (f) => {
        f.detail.value = doc("変更");
      },
    ],
    [
      "段階",
      (f) => {
        f.phase.contextModeOverride = "mentioned";
      },
    ],
    [
      "除外別名",
      (f) => {
        f.entries[0].excludedAliases = '["星"]';
      },
    ],
    [
      "場面の除外",
      (f) => {
        f.scene("b").contextMode = "hidden";
      },
    ],
    [
      "筋の名前",
      (f) => {
        f.threads[0].name = "変更";
      },
    ],
    ["追加の指示", () => instruction("変更")],
    [
      "作品の言語",
      (f) => {
        f.project.language = "en";
      },
    ],
  ])("再確認で%sの変更を検出する", async (_, change) => {
    const f = fixture();
    const { recheck, input } = await f.material();
    change(f);
    expect(await recheck()).not.toBe(input.planDigest);
  });

  it.each<[string, (f: Fixture) => void]>([
    ["作品の切り替え", () => publishCurrentProjectId("other")],
    ["作業場の切り替え", () => setCurrentWorkspaceIdentity(null)],
    [
      "段階の作品世代の更新",
      () =>
        usePhaseStore.setState((s) => ({ projectEpoch: s.projectEpoch + 1 })),
    ],
    [
      "本文の保存",
      (f) => {
        f.scene("a").version++;
      },
    ],
    [
      "場面の移動",
      (f) => {
        f.scene("b").parentId = "first";
        f.scene("b").sortOrder = "a4";
      },
    ],
  ])("読み取り中の%sで材料を返さない", async (_, change) => {
    const f = fixture();
    f.services.listPlotThreadLinks.mockImplementationOnce(async () => {
      change(f);
      return f.links;
    });
    expect(await f.collect()).toEqual({ ok: false, reason: "changed" });
    expect(f.openReadPhase).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalledOnce();
  });

  it("最後のパネル確認中に保存された本文を返さない", async () => {
    const f = fixture();
    f.save.canFlushCompleteScope
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(async () => {
        f.scene("a").version++;
        return true;
      });
    expect(await f.collect()).toEqual({ ok: false, reason: "changed" });
  });

  it("保存できない場面と外部衝突をまとめて返す", async () => {
    const f = fixture();
    f.save.hasPendingAutoSave.mockImplementation((id) => id === "a");
    f.save.flushAutoSaves.mockRejectedValue(new Error());
    f.save.hasExternalConflict.mockImplementation((id) => id === "b");
    expect(await f.collect()).toEqual({
      ok: false,
      reason: "blocked",
      blockedDocuments: [
        { sceneId: "a", reason: "save-failed" },
        { sceneId: "b", reason: "external-conflict" },
      ],
    });
    expect(f.release).toHaveBeenCalledOnce();
  });

  it("本文を確定してから材料を読む", async () => {
    const f = fixture();
    f.save.hasPendingAutoSave.mockReturnValueOnce(true);
    f.save.flushAutoSaves.mockImplementationOnce(async () => {
      f.scene("a").content = doc("確定後");
    });
    expect((await f.material()).input.scenes[0].bodyText).toBe("確定後");
  });

  it("存在しない章や壊れた木を部分的に採用しない", async () => {
    const f = fixture();
    expect((await f.collect(chapters("first", "missing"))).ok).toBe(false);
    f.scene("inner").parentId = "inner";
    expect((await f.collect()).ok).toBe(false);
    f.scene("inner").parentId = "absent";
    expect((await f.collect()).ok).toBe(false);
    f.scene("inner").parentId = "first";
    f.scene("inner").sortOrder = "a0";
    expect((await f.collect()).ok).toBe(false);
  });

  it.each<[string, (f: Fixture) => void]>([
    [
      "作品",
      (f) => {
        f.project.id = "other";
      },
    ],
    [
      "木",
      (f) => {
        f.scene("b").projectId = "other";
      },
    ],
    [
      "本文",
      (f) => {
        const load = f.save.loadSourceRows.getMockImplementation()!;
        f.save.loadSourceRows.mockImplementation((_, ids) =>
          load("other", ids),
        );
      },
    ],
    [
      "項目",
      (f) => {
        f.entries[0].projectId = "other";
      },
    ],
    [
      "筋",
      (f) => {
        f.threads[0].projectId = "other";
      },
    ],
    [
      "印",
      (f) => {
        f.links[0].threadId = "other";
      },
    ],
  ])("別の作品の行を拒む：%s", async (_, change) => {
    const f = fixture();
    change(f);
    expect((await f.collect()).ok).toBe(false);
  });

  it.each([
    [60, 100000, false],
    [61, 100000, true],
    [60, 100001, true],
  ] as const)(
    "%i場面・%i字で見積もりと上限の判定が一致する",
    async (count, chars, over) => {
      const f = fixture();
      f.nodes.length = 0;
      f.links.length = 0;
      for (let i = 0; i < count; i++)
        f.nodes.push(node(String(i), null, `a${String(i).padStart(2, "0")}`));
      const rest = f.nodes.slice(1).reduce((n, s) => n + `文${s.id}`.length, 0);
      const names = f.threads.reduce((n, t) => n + t.name.length, 0);
      f.nodes[0].content = doc(
        "文".repeat(chars - rest - names - "短く".length),
      );
      const { input, estimate, recheck } = await f.material();
      expect(estimate).toEqual({ scenes: count, totalChars: chars });
      const result = await runPlotReviewExtractionCore(input, {
        workspace: { capture: () => workspace, isCurrent: () => true },
        recheck,
        send: vi.fn(),
      });
      expect(result).toEqual(
        over
          ? { ok: false, reason: "over-estimate", estimate }
          : { ok: false, reason: "undecided-band" },
      );
    },
  );

  it("送信・提案の保存・筋や印の書込みをしない", async () => {
    const spies = [
      vi.spyOn(chat, "sendChatMessageWithThinking"),
      vi.spyOn(chat, "sendChatMessage"),
      vi.spyOn(proposals, "saveProposalSet"),
      ...(
        [
          "createPlotThread",
          "updatePlotThread",
          "deletePlotThread",
          "createPlotThreadLink",
          "updatePlotThreadLink",
          "deletePlotThreadLink",
        ] as const
      ).map((name) => vi.spyOn(plot, name)),
    ];
    const { recheck } = await fixture().material();
    await recheck();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});
