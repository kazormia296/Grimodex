import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import * as chat from "@/features/chat/chatApi";
import { usePhaseStore } from "@/features/codex/phaseStore";
import * as tauri from "@/lib/tauri";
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
function withMentions(
  ...mentions: { id: string; label?: string; kind?: string }[]
) {
  return JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "道" },
          ...mentions.map((attrs) => ({ type: "mention", attrs })),
          { type: "text", text: "を歩く" },
        ],
      },
    ],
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
    storyTimeOrder: null as string | null,
    archivedAt: null as string | null,
    sourceUri: null as string | null,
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
    notes: "作者専用の覚え書き",
    summary: null as string | null,
    contextMode,
    aliases: JSON.stringify([alias]),
    excludedAliases: "[]",
    version: 1,
  };
}
/** 筋・結び・枝・計画の書込みの命令名。読み取りの命令は含めない。書込みは invoke の 1 つの口を通る。 */
const PLOT_WRITE_COMMANDS = new Set([
  "plot_thread_create",
  "plot_thread_update",
  "plot_thread_delete",
  "plot_thread_delete_snapshot",
  "plot_thread_restore_snapshot",
  "plot_thread_link_create",
  "plot_thread_link_update",
  "plot_thread_link_delete",
  "plot_thread_branch_create",
  "plot_thread_branch_update",
  "plot_thread_branch_delete",
  "plot_thread_move_marker_bundle",
  "plot_thread_plan_create",
  "plot_thread_plan_update",
  "plot_thread_plan_delete",
  "plot_thread_plan_delete_snapshot",
  "plot_thread_plan_restore_snapshot",
]);

function writeCommandsIn(ipc: { mock: { calls: unknown[][] } }) {
  return ipc.mock.calls
    .map(([name]) => name)
    .filter(
      (name) => typeof name === "string" && PLOT_WRITE_COMMANDS.has(name),
    );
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
    projectId,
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
  const override = {
    projectId,
    phaseId: phase.id,
    definitionId: "def",
    value: doc("青"),
  };
  const detail = {
    projectId,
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
    projectId,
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
    getProject: async () => ({ ...project }),
    listNodes: async () => nodes.map((n) => ({ ...n })),
    listCodexEntriesForContext: async () => entries.map((e) => ({ ...e })),
    listContextDetailsByEntryIds: async () => [{ ...detail }],
    listPhasesByEntryIds: async () => [{ ...phase }],
    listDetailOverridesByPhaseIds: async () => [{ ...override }],
    listPlotThreads: async () => threads.map((t) => ({ ...t })),
    listPlotThreadLinks: vi.fn(async () => links.map((l) => ({ ...l }))),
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
    override,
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
  it.each([chapters("first"), chapters("first", "last"), all])(
    "送信の準備は範囲と注意を返し、同じ範囲だけを読み直す（%j）",
    async (scope) => {
      const { prepareD4PlotReview } = await import("./aiTasks/d4ReviewSend");
      const f = fixture();
      const send = vi.spyOn(chat, "sendChatMessageWithThinking");
      const prepared = await prepareD4PlotReview(projectId, scope, f.services);
      if (!prepared.ok) throw new Error(prepared.reason);
      expect(prepared.notices).toContain("includes-codex");
      expect(prepared.estimate).toEqual((await f.material(scope)).estimate);
      if (scope.kind === "chapters") scope.folderIds[0] = "last";
      expect(await prepared.request.refresh()).toEqual(
        prepared.request.approved,
      );
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("本文が空白の場面は確認時の上限と送信の両方から外す", async () => {
    const { prepareD4PlotReview } = await import("./aiTasks/d4ReviewSend");
    const f = fixture();
    f.nodes.length = 0;
    f.links.length = 0;
    for (let i = 0; i < 61; i++)
      f.nodes.push(node(String(i), null, `a${String(i).padStart(2, "0")}`));
    f.nodes[0].content = doc("　");
    const result = await prepareD4PlotReview(projectId, all, f.services);
    if (!result.ok) throw new Error(result.reason);
    expect(result.estimate.scenes).toBe(60);
    expect(result.request.approved.scenes).toHaveLength(60);
    expect(await result.request.refresh()).toEqual(result.request.approved);
  });

  it("範囲が大きすぎるときは注意と見積もりだけを返す", async () => {
    const { prepareD4PlotReview } = await import("./aiTasks/d4ReviewSend");
    const f = fixture();
    f.scene("a").content = doc("字".repeat(100_001));
    const result = await prepareD4PlotReview(projectId, all, f.services);
    expect(result).toMatchObject({
      ok: false,
      reason: "over-estimate",
      notices: ["narrow-scope"],
      estimate: { scenes: 4 },
    });
    expect(result).not.toHaveProperty("request");
  });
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
      /thread-|link-|筋の説明|印のメモ|作者専用の覚え書き/,
    );
    expect(input).toMatchObject({
      customInstruction: "短く",
      language: "ja",
      capsMaxOutputTokens: 8000,
    });
  });

  it.each([
    [
      "除外項目の名前と保存ラベルを出さない",
      [{ id: "非公開", label: "旧秘密" }, { id: "非公開" }],
      "道を歩く",
    ],
    [
      "改名前の保存ラベルを現在の名前に置き換える",
      [{ id: "公開", label: "旧名" }],
      "道@名公開を歩く",
    ],
    [
      "公開項目の言及を残す",
      [{ id: "公開", kind: "codex" }],
      "道@名公開を歩く",
    ],
    [
      "削除済みと別作品の言及を空にする",
      [
        { id: "削除済み", label: "削除前" },
        { id: "別作品" },
        { id: "公開", kind: "note" },
      ],
      "道を歩く",
    ],
    [
      "対象の一場面で非公開になる言及を空にする",
      [{ id: "段階", label: "旧名" }],
      "道を歩く",
    ],
  ] as const)("%s", async (_, mentions, expected) => {
    const f = fixture();
    f.scene("a").content = withMentions(...mentions);
    const { input, units } = await f.material();
    expect(input.scenes[0].bodyText).toBe(expected);
    expect(units.snapshot.documents[0].canonical.text).toBe(expected);
    expect(units.sourceViews[0].text).toBe(expected);
  });

  it.each([
    ["hidden", "mentioned", "a"],
    ["hidden", "always", "a"],
    ["unknown", "mentioned", "a"],
    ["mentioned", "unknown", "c"],
  ])(
    "基が%s、段階が%sなら言及の名前を本文と写しに出さない",
    async (base, override, anchor) => {
      const f = fixture();
      f.entries[1].contextMode = base;
      f.phase.entryId = f.entries[1].id;
      f.phase.anchorNodeId = anchor;
      f.phase.contextModeOverride = override;
      f.scene("a").content = withMentions({
        id: f.phase.entryId,
        label: "旧秘密",
      });
      const { input, units } = await f.material(chapters("first"));
      expect(input.codexEntries).toEqual([]);
      expect(input.scenes[0].bodyText).toBe("道を歩く");
      expect(units.snapshot.documents[0].canonical.text).toBe("道を歩く");
      expect(JSON.stringify(units.snapshot)).not.toMatch(/名非公開|旧秘密/);
      expect(units.sourceViews[0].text).toBe("道を歩く");
    },
  );

  it("画面の索引に起点がなくても作品の木の先頭から非公開の段階を適用する", async () => {
    const f = fixture();
    f.phase.anchorNodeId = "a";
    f.scene("b").content = doc("月と星");
    const index = usePhaseStore.getState().sceneTimeIndex;
    const readingOrder = new Map(index.readingOrder);
    readingOrder.delete("a");
    usePhaseStore.setState({ sceneTimeIndex: { ...index, readingOrder } });
    const { input } = await f.material(chapters("inner"));
    expect(input.codexEntries.map((e) => e.name)).toEqual(["名公開"]);
  });

  it("画面の索引だけが更新されても材料は変わらない", async () => {
    const f = fixture();
    f.services.listPlotThreadLinks.mockImplementationOnce(async () => {
      usePhaseStore.setState({
        sceneTimeIndex: usePhaseStore.getInitialState().sceneTimeIndex,
      });
      return f.links;
    });
    const { input, recheck } = await f.material();
    expect(await recheck()).toBe(input.planDigest);
  });

  it.each([false, true])(
    "途中の場面を外しても引用と文書の印が同じ場面を指す（言及あり：%s）",
    async (mention) => {
      const f = fixture();
      if (mention)
        f.scene("b").content = withMentions(
          { id: "非公開", label: "旧秘密" },
          { id: "公開", label: "旧名" },
        );
      const quote = mention ? "道@名公開を歩く" : "帰り道を見つける";
      const { input, units } = await f.material(chapters("first"));
      if (mention) {
        expect(
          units.snapshot.documents[1].canonical.projection.segments.at(-1),
        ).toMatchObject({ from: 4, to: 7 });
      }
      const parse = parsePlotReviewResponse(
        JSON.stringify({
          version: "plot-review-response@1",
          candidates: [
            {
              name: "帰還",
              description: "旅",
              centralConcern: "帰路を探す",
              developments: [
                ["S0002", quote, "progresses"],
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
        quote,
      });
    },
  );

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
      "印の版",
      (f) => {
        f.links[0].version++;
      },
    ],
    [
      "筋の版",
      (f) => {
        f.threads[0].version++;
      },
    ],
    [
      "項目の版",
      (f) => {
        f.entries[0].version++;
      },
    ],
    [
      "索引",
      (f) => {
        f.scene("outside").storyTimeOrder = "a1";
      },
    ],
    [
      "段階の詳細",
      (f) => {
        f.override.value = doc("赤");
      },
    ],
    ["解決モード", () => usePhaseStore.setState({ resolutionMode: "story" })],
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

  it("再確認で本文が同じでも対象が作品全体でなくなったことを検出する", async () => {
    const f = fixture();
    f.scene("hidden").contextMode = null;
    const { input, recheck } = await f.material();
    f.nodes.push(node("extra", null, "a5", "scene", "hidden"));
    expect(await recheck()).not.toBe(input.planDigest);
  });

  it.each<[string, (f: Fixture) => void]>([
    [
      "項目の除外",
      (f) => {
        f.entries[0].contextMode = "hidden";
      },
    ],
    [
      "項目の改名",
      (f) => {
        f.entries[0].name = "変更";
      },
    ],
    [
      "詳細の更新",
      (f) => {
        f.detail.value = doc("変更");
      },
    ],
    [
      "段階の更新",
      (f) => {
        f.phase.label = "変更";
      },
    ],
    [
      "段階の詳細の更新",
      (f) => {
        f.override.value = doc("変更");
      },
    ],
    [
      "筋の更新",
      (f) => {
        f.threads[0].version++;
      },
    ],
    [
      "印の更新",
      (f) => {
        f.links[0].nodeId = "a";
      },
    ],
    [
      "作品の言語の変更",
      (f) => {
        f.project.language = "en";
      },
    ],
    ["追加の指示の更新", () => instruction("変更")],
    [
      "索引の更新",
      (f) => {
        f.scene("outside").storyTimeOrder = "a1";
      },
    ],
    [
      "解決モードの更新",
      () => usePhaseStore.setState({ resolutionMode: "story" }),
    ],
    [
      "対象の網羅範囲の変更",
      (f) => {
        f.nodes.push(node("extra", null, "a5", "scene", "hidden"));
      },
    ],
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
    f.scene("hidden").contextMode = null;
    f.services.listPlotThreadLinks.mockImplementationOnce(async () => {
      const links = f.links.map((l) => ({ ...l }));
      change(f);
      return links;
    });
    expect(await f.collect()).toEqual({ ok: false, reason: "changed" });
    expect(f.openReadPhase).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalledOnce();
  });

  it.each<[string, (f: Fixture) => void, PlotReviewScope?]>([
    ["追加の指示", () => instruction("変更")],
    ["解決モード", () => usePhaseStore.setState({ resolutionMode: "story" })],
    [
      "索引",
      (f) => {
        f.scene("c").storyTimeOrder = "a1";
      },
    ],
    [
      "範囲外の場面の索引",
      (f) => {
        f.scene("c").storyTimeOrder = "a1";
      },
      chapters("first"),
    ],
    [
      "範囲外の場面のアーカイブ",
      (f) => {
        f.scene("c").archivedAt = "2026-01-02T00:00:00Z";
      },
      chapters("first"),
    ],
    [
      "保存待ち",
      (f) => {
        f.save.hasPendingAutoSave.mockReturnValue(true);
      },
    ],
  ])("最後の読み直し中の変更を拒む：%s", async (_, change, scope) => {
    const f = fixture();
    f.services.listPlotThreadLinks
      .mockResolvedValueOnce(f.links)
      .mockImplementationOnce(async () => {
        change(f);
        return f.links;
      });
    expect(await f.collect(scope)).toEqual({ ok: false, reason: "changed" });
  });

  it.each([
    ["別作品", { projectId: "other" }],
    ["未読込", { isLoaded: false }],
  ] as const)("設定が%sなら読み取らない", async (_, state) => {
    const f = fixture();
    useSettingsStore.setState(state);
    expect(await f.collect()).toEqual({ ok: false, reason: "changed" });
    expect(f.save.loadSourceRows).not.toHaveBeenCalled();
  });

  it("本文を読んだ直後の保存待ちを写しに渡す", async () => {
    const f = fixture();
    const load = f.save.loadSourceRows.getMockImplementation()!;
    f.save.loadSourceRows.mockImplementationOnce(async (...args) => {
      f.save.hasPendingAutoSave.mockImplementation((id) => id === "b");
      return load(...args);
    });
    expect(await f.collect()).toEqual({
      ok: false,
      reason: "unsettled-edit",
      sceneId: "b",
    });
  });

  it.each(["開始時", "最終確認時"])(
    "%sに別窓が開いていれば閉じる理由を返す",
    async (when) => {
      const f = fixture();
      if (when === "最終確認時")
        f.save.canFlushCompleteScope.mockResolvedValueOnce(true);
      f.save.canFlushCompleteScope.mockResolvedValue(false);
      expect(await f.collect()).toEqual({ ok: false, reason: "panel-open" });
    },
  );

  it("読取失敗で本文や名前を含む例外を返さない", async () => {
    const f = fixture();
    f.save.loadSourceRows.mockRejectedValue(new Error("本文と名公開"));
    expect(await f.collect()).toEqual({ ok: false, reason: "read-failed" });
    expect(f.release).toHaveBeenCalledOnce();
  });

  it.each([
    ["言及", '{"type":"mention"'],
    ["Unicode エスケープ", '{"text":"\\u'],
  ])("%sを含む壊れた本文は場面付きの診断を返す", async (_, content) => {
    const f = fixture();
    f.scene("b").content = content;
    expect(await f.collect()).toMatchObject({
      ok: false,
      reason: "snapshot-invalid",
      diagnostics: [
        {
          code: "SNAPSHOT_INVALID_PM_JSON",
          documentSourceKey: "project:scene:b",
        },
      ],
    });
  });

  it("一括で読める900場面は材料の見積もりまで進む", async () => {
    const f = fixture();
    f.nodes.length = 0;
    for (let i = 0; i < 900; i++) f.nodes.push(node(String(i), null, `n${i}`));
    expect(await f.collect()).toMatchObject({
      ok: false,
      reason: "over-estimate",
      estimate: { scenes: 900 },
    });
  });

  it("一括で読めない901場面は範囲を絞る理由を返す", async () => {
    const f = fixture();
    f.nodes.length = 0;
    for (let i = 0; i < 901; i++) f.nodes.push(node(String(i), null, `n${i}`));
    f.save.loadSourceRows.mockRejectedValue(new RangeError());
    expect(await f.collect()).toEqual({ ok: false, reason: "scope-too-large" });
    expect(f.save.loadSourceRows).not.toHaveBeenCalled();
  });

  it("全場面が除外なら対象なしを返す", async () => {
    const f = fixture();
    for (const n of f.nodes)
      if (n.nodeType === "scene") n.contextMode = "hidden";
    expect(await f.collect()).toEqual({ ok: false, reason: "no-scenes" });
  });

  it("空の章は対象なしを返す", async () => {
    const f = fixture();
    f.nodes.push(node("empty", null, "a3", "folder"));
    expect(await f.collect(chapters("empty"))).toEqual({
      ok: false,
      reason: "no-scenes",
    });
  });

  it("本文が空なら理由を返す", async () => {
    const f = fixture();
    f.scene("b").content = "{}";
    expect(await f.collect(chapters("inner"))).toEqual({
      ok: false,
      reason: "empty-body",
    });
  });

  it("章の並び順の重複は選んだ範囲に関係なく拒む", async () => {
    const f = fixture();
    f.nodes.push(node("another", "last", "a0"));
    for (const id of ["first", "last"]) {
      expect(await f.collect(chapters(id))).toEqual({
        ok: false,
        reason: "invalid-tree",
      });
    }
  });

  it("除外した場面の保存待ちと外部衝突は対象にしない", async () => {
    const f = fixture();
    f.scene("c").contextMode = "hidden";
    f.save.hasPendingAutoSave.mockImplementation((id) => id === "hidden");
    f.save.flushAutoSaves.mockRejectedValue(new Error());
    f.save.hasExternalConflict.mockImplementation((id) => id === "c");
    expect((await f.collect()).ok).toBe(true);
    expect(f.save.flushAutoSaves).not.toHaveBeenCalled();
    expect(f.save.loadSourceRows).toHaveBeenCalledWith(projectId, [
      "a",
      "b",
      "outside",
    ]);
  });

  it("除外場面があっても対象の外部ファイルは確定前と本文取得後に照合する", async () => {
    const f = fixture();
    const sourceUri = "external-root://root/a.md";
    f.scene("first").sourceUri = "external-root://root/.mount";
    f.scene("hidden").sourceUri = "external-root://root/hidden.md";
    f.scene("a").sourceUri = sourceUri;
    const settleExternal = vi.fn(async () => {});
    const result = await collectPlotReviewMaterial(
      { projectId, scope: chapters("first"), capsMaxOutputTokens: 8000 },
      { ...f.services, settleExternal },
    );
    expect(result.ok).toBe(true);
    expect(settleExternal.mock.calls).toEqual([
      [[sourceUri], [{ sourceUri }]],
      [[sourceUri], [{ sourceUri, content: f.scene("a").content }]],
    ]);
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
        f.links[0].projectId = "other";
      },
    ],
    [
      "印の参照先",
      (f) => {
        f.links[0].threadId = "other";
      },
    ],
    [
      "段階",
      (f) => {
        f.phase.projectId = "other";
      },
    ],
    [
      "段階の詳細",
      (f) => {
        f.override.projectId = "other";
      },
    ],
    [
      "詳細",
      (f) => {
        f.detail.projectId = "other";
      },
    ],
  ])("別の作品の行を拒む：%s", async (_, change) => {
    const f = fixture();
    change(f);
    expect(await f.collect()).toEqual({ ok: false, reason: "changed" });
  });

  it.each([
    [60, 100000, false],
    [61, 100000, true],
    [60, 100001, true],
    [1, 100001, true],
  ] as const)(
    "%i場面・%i字で見積もりと上限の判定が一致する",
    async (count, chars, over) => {
      const f = fixture();
      f.nodes.length = 0;
      f.links.length = 0;
      for (let i = 0; i < count; i++)
        f.nodes.push(node(String(i), null, `a${String(i).padStart(2, "0")}`));
      if (count === 1) {
        f.threads.length = 0;
        instruction("");
      }
      const rest = f.nodes.slice(1).reduce((n, s) => n + `文${s.id}`.length, 0);
      const names = f.threads.reduce((n, t) => n + t.name.length, 0);
      f.nodes[0].content = doc(
        "文".repeat(chars - rest - names - (count === 1 ? 0 : "短く".length)),
      );
      const material = await f.collect();
      expect(material.ok).toBe(!over);
      const estimate = { scenes: count, totalChars: chars };
      if (over) {
        expect(material).toEqual({
          ok: false,
          reason: "over-estimate",
          estimate,
        });
        return;
      }
      if (!material.ok) throw new Error(material.reason);
      expect(material.estimate).toEqual(estimate);
      const result = await runPlotReviewExtractionCore(material.input, {
        workspace: { capture: () => workspace, isCurrent: () => true },
        recheck: material.recheck,
        send: vi.fn(),
      });
      expect(result).toEqual({ ok: false, reason: "undecided-band" });
    },
  );

  it("送信・提案の保存・筋や印の書込みをしない", async () => {
    const spies = [
      vi.spyOn(chat, "sendChatMessageWithThinking"),
      vi.spyOn(chat, "sendChatMessage"),
      vi.spyOn(proposals, "saveProposalSet"),
    ];
    const ipc = vi.spyOn(tauri, "invoke").mockResolvedValue(undefined);
    const { recheck } = await fixture().material();
    await recheck();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(writeCommandsIn(ipc)).toEqual([]);
  });

  it("書込みの命令は見張りに入る（見張りの対象の確かめ）", async () => {
    const ipc = vi.spyOn(tauri, "invoke").mockResolvedValue(undefined);
    await tauri.invoke("plot_thread_create", {});
    await tauri.invoke("plot_thread_link_delete", {});
    expect(writeCommandsIn(ipc)).toEqual([
      "plot_thread_create",
      "plot_thread_link_delete",
    ]);
  });
});
