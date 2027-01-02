import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
const { approvedCodexFilterMock } = vi.hoisted(() => ({
  approvedCodexFilterMock: vi.fn(),
}));
vi.mock(
  "@/features/narrative-semantic-core/nir1EntityRelationRevisionApi",
  async (importOriginal) => ({
    ...(await importOriginal()),
    readApprovedNir1EntityRelationCodexEntryIds: approvedCodexFilterMock,
  }),
);
import type { CodexEntryPhase, CodexPhaseDetailOverride } from "@/db/schema";
import type { CodexContextEntry } from "@/features/codex/api";
import { decideCodexAiVisibility } from "@/../electron/shared/readDomain/features/codex/context/codexAiVisibility";
import {
  readableSummaries,
  unreadableSummary,
  englishMark,
} from "@/../electron/shared/summaryTestCases";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import type { TreeNodeData } from "@/features/tree/treeStore";
import type { PinnedCodexEntryWithData } from "../../chatApi";
import type { ChatMessage } from "../../chatTypes";
import { buildSystemPrompt, countTokens } from "../../contextBuilder";
import { createApprovedCodexRanker } from "../../context/approvedCodexRank";
import { createSceneTurnContextRequest } from "../turnContextRequest";
import { CodexContextReadError, stripCodexContent } from "./codexContextIndex";
import { contextReadSequence } from "./codexPhaseRead.testSupport";
import { resolveChatTurnRoute } from "../../turn/resolveTurnRoute";
import { DEFAULT_AI_SETTINGS, type AiSettings } from "../../types";
import {
  collectSceneContext,
  createSceneContextSourceDeps,
  type SceneContextSourceDeps,
} from "./sceneContextSource";

const NOW = "2026-01-01T00:00:00.000Z";

function doc(text: string): string {
  return JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
}

function semanticDoc(
  text: string,
  entryId: string,
  fallbackLabel: string,
): string {
  return JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text,
            marks: [
              {
                type: "codexSemanticLink",
                attrs: { entryId, label: fallbackLabel },
              },
            ],
          },
        ],
      },
    ],
  });
}

function entry(
  overrides: Partial<CodexContextEntry> &
    Pick<CodexContextEntry, "id" | "name">,
): CodexContextEntry {
  return {
    projectId: "project-1",
    parentId: null,
    type: "character",
    aliases: null,
    excludedAliases: null,
    summary: "Base summary",
    content: doc("Base body"),
    tagsCache: null,
    contextMode: "mentioned",
    childrenBudget: "compact",
    sourceChatMessageId: null,
    createdAt: NOW,
    updatedAt: NOW,
    version: 0,
    ...overrides,
  };
}

function phase(
  overrides: Partial<CodexEntryPhase> & Pick<CodexEntryPhase, "id" | "entryId">,
): CodexEntryPhase {
  return {
    anchorNodeId: "scene-1",
    label: "Current",
    summaryOverride: null,
    contentOverride: null,
    contextModeOverride: null,
    version: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

const sceneNode: TreeNodeData = {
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
  charCount: 0,
  createdAt: NOW,
  updatedAt: NOW,
};

interface RequestOverrides {
  purpose?: "live" | "send";
  includeBodies?: boolean;
  entries?: CodexContextEntry[];
  sceneContent?: string;
  sceneContentJson?: string;
  /** A povName already present on the immutable snapshot scene (must never be trusted). */
  snapshotPovName?: string;
  inputPinnedEntryIds?: string[];
  activeTabId?: string;
  prefetch?: boolean;
  messages?: ChatMessage[];
  outgoingUserMessage?: string;
  mentionedCodexIds?: string[];
  sessionId?: string | null;
  excludedAutoEntryIds?: string[];
  semanticRecallEnabled?: boolean;
  hybridRecallEnabled?: boolean;
  semanticRerankerMode?: "off" | "shadow" | "apply";
  /** The current scene id of the request (default "scene-1"). */
  sceneId?: string;
  chronicleEnabled?: boolean;
  route?: ReturnType<typeof resolveChatTurnRoute> | null;
  workspaceIdentity?: {
    workspaceKey: string;
    workspaceOpenRevision: number;
  };
}

function request(overrides: RequestOverrides = {}) {
  return createSceneTurnContextRequest({
    requestId: "request-1",
    purpose: overrides.purpose ?? "live",
    projectId: "project-1",
    ...(overrides.workspaceIdentity
      ? { workspaceIdentity: overrides.workspaceIdentity }
      : {}),
    sessionId: overrides.sessionId ?? null,
    sceneId: overrides.sceneId ?? "scene-1",
    mode: "chat",
    route: overrides.route ?? null,
    budget: { contextWindow: 16_384, deliveryMode: "plain" },
    messages: overrides.messages ?? [],
    outgoingUserMessage: overrides.outgoingUserMessage ?? "",
    mentionedSceneIds: [],
    mentionedCodexIds: overrides.mentionedCodexIds ?? [],
    inputPinnedEntryIds: overrides.inputPinnedEntryIds ?? [],
    excludedAutoEntryIds: overrides.excludedAutoEntryIds ?? [],
    sessionStableCodexIds: [],
    includeBodies: overrides.includeBodies ?? true,
    map: { enabled: false, boardId: null, activeBoardId: null },
    activeTab: overrides.activeTabId
      ? { nodeId: overrides.activeTabId, contentType: "codex" }
      : null,
    settings: {
      injectBeats: false,
      chronicleEnabled: overrides.chronicleEnabled ?? false,
      semanticRecallEnabled: overrides.semanticRecallEnabled ?? false,
      episodicRecallEnabled: false,
      hybridRecallEnabled: overrides.hybridRecallEnabled ?? false,
      semanticRerankerMode: overrides.semanticRerankerMode ?? "off",
      customChatInstruction: "",
    },
    trackRecallPromote: false,
    sourceSnapshot: {
      scene: {
        id: overrides.sceneId ?? "scene-1",
        title: "Scene",
        content: overrides.sceneContent ?? "Body",
        ...(overrides.snapshotPovName !== undefined
          ? { povName: overrides.snapshotPovName }
          : {}),
        ...(overrides.sceneContentJson
          ? { contentJson: overrides.sceneContentJson }
          : {}),
      },
      project: { title: "Project", language: "en" },
      ...(overrides.prefetch === false
        ? {}
        : { prefetchedCodexEntries: overrides.entries ?? [] }),
    },
  });
}

function semanticLinksFrom(
  result: Awaited<ReturnType<typeof collectSceneContext>>,
): Array<{ entryId: string; entryName: string; text: string }> {
  return (
    (
      result.promptInput.scene as typeof result.promptInput.scene & {
        semanticLinks?: Array<{
          entryId: string;
          entryName: string;
          text: string;
        }>;
      }
    ).semanticLinks ?? []
  );
}

function pinnedCodex(
  candidate: CodexContextEntry,
  pinSource: "manual" | "chat_mention" = "manual",
  withChildren = false,
): PinnedCodexEntryWithData {
  return {
    ...candidate,
    icon: null,
    readings: null,
    notes: null,
    withChildren,
    pinnedType: "codex",
    pinSource,
  };
}

interface PhaseDepsOptions {
  detailOverrides?: CodexPhaseDetailOverride[];
  rawDetails?: Array<{
    entryId: string;
    definitionId: string;
    value: string | null;
  }>;
  contextDetails?: Array<{
    entryId: string;
    definitionId: string;
    fieldName: string;
    fieldType: string;
    value: string | null;
  }>;
}

function phaseDeps(phases: CodexEntryPhase[], options: PhaseDepsOptions = {}) {
  return createSceneContextSourceDeps({
    listTreeNodes: () => [sceneNode],
    getTemporalResolution: () => ({
      sceneTimeIndex: buildSceneTimeIndex([sceneNode]),
      resolutionMode: "reading",
    }),
    listPhases: async (entryIds) =>
      phases.filter((candidate) => entryIds.includes(candidate.entryId)),
    listPhaseDetailOverrides: async (phaseIds) =>
      (options.detailOverrides ?? []).filter((override) =>
        phaseIds.includes(override.phaseId),
      ),
    listRawDetailValues: async (entryIds) =>
      (options.rawDetails ?? []).filter((detail) =>
        entryIds.includes(detail.entryId),
      ),
    listContextDetails: async (entryIds) =>
      (options.contextDetails ?? []).filter((detail) =>
        entryIds.includes(detail.entryId),
      ),
    findMentionedEntries: async (text, targets) =>
      targets.filter((target) => text.includes(target.name)),
  });
}

/** 途中で切れた要約が 3 つ続いた会話。1 つ目は送らない。 */
const cutSummaries = () =>
  [1, 2, 3].map((generation) => ({
    id: String(generation),
    sessionId: "session-1",
    summary: `<!-- gen=${generation} source_msg_count=1 last_msg_id=a generated_at=b cut=1 -->\n\n${generation} 世代目の要約`,
    sourceMessageIds: [`source-${generation}`],
    sourceMsgCount: 1,
    generation,
    createdAt: `2026-01-0${generation}T00:00:00.000Z`,
  }));

describe("collectSceneContext", () => {
  it("要約は最新の世代だけを渡し、履歴に並ぶ要約は重ねない", async () => {
    const summaries = [1, 2].map((generation) => ({
      id: String(generation),
      sessionId: "session-1",
      summary: `${generation} 世代目の要約`,
      sourceMessageIds: [`source-${generation}`],
      sourceMsgCount: 1,
      generation,
      createdAt: `2026-01-0${generation}T00:00:00.000Z`,
    }));
    const collect = async (markerIds: string[]) =>
      (
        await collectSceneContext(
          request({
            sessionId: "session-1",
            messages: markerIds.map((id) => ({
              id,
              sessionId: "session-1",
              role: "assistant" as const,
              content: "要約",
              createdAt: "2026-01-02T00:00:00.000Z",
            })),
          }),
          { ...phaseDeps([]), listSummaries: async () => summaries },
        )
      ).promptInput.conversationSummary;
    expect(await collect([])).toBe("2 世代目の要約");
    expect(await collect(["summary-2"])).toBeUndefined();
    // 途中で切れた要約だけが履歴に並ぶ時は、引き継がれていない前の要約を渡す。
    summaries[1]!.summary =
      "<!-- gen=2 source_msg_count=1 last_msg_id=a generated_at=b cut=1 -->\n\n切れた要約";
    expect(await collect(["summary-2"])).toBe("1 世代目の要約");
    // 元の行が削除された要約は渡さない。
    summaries[1]!.sourceMessageIds = [];
    expect(await collect([])).toBe("1 世代目の要約");
    summaries[0]!.sourceMessageIds = [];
    expect(await collect([])).toBeUndefined();
  });

  it("送る要約に入っていない返答の数を記録し、送る文は変えない", async () => {
    const { promptInput } = await collectSceneContext(
      request({ sessionId: "session-1", messages: [] }),
      { ...phaseDeps([]), listSummaries: async () => cutSummaries() },
    );
    const { prompt, contextPlan } = buildSystemPrompt(promptInput);
    expect(contextPlan?.decisions).toContainEqual(
      expect.objectContaining({ reason: "missing-from-summary", count: 1 }),
    );
    expect(prompt).toBe(
      buildSystemPrompt({ ...promptInput, contextDecisions: [] }).prompt,
    );
  });

  it.each(["同じ指定", "項目", "Phase", "取得", "解決"])(
    "読み順と照合の結果を確認する（%s）",
    async (step) => {
      const { deps, check } = contextReadSequence(step);
      await check(
        collectSceneContext(
          request({ prefetch: false }),
          createSceneContextSourceDeps(deps),
        ),
      );
    },
  );

  it("snapshot の行に対して Phase を照合する", async () => {
    const child = entry({
      id: "b",
      name: "乙",
      parentId: "a",
      contextMode: "hidden",
    });
    const parent = entry({ id: "a", name: "甲", contextMode: "always" });
    const deps = phaseDeps([]);
    const metadata = vi.fn(deps.listCodexContextMetadata);
    const full = vi.fn(deps.listCodexEntriesByIds);
    const phases = vi
      .fn(deps.listPhases)
      .mockResolvedValueOnce([
        phase({ id: "p", entryId: child.id, contextModeOverride: "mentioned" }),
      ])
      .mockResolvedValueOnce([]);
    const snapshot = vi.fn(async () => ({
      entries: [parent, child].map(stripCodexContent),
      phases: [
        phase({ id: "p", entryId: child.id, contextModeOverride: "hidden" }),
      ],
    }));
    await expect(
      collectSceneContext(request({ entries: [parent, child] }), {
        ...deps,
        listCodexContextSnapshot: snapshot,
        listPhases: phases,
        listCodexContextMetadata: metadata,
        listCodexEntriesByIds: full,
      }),
    ).rejects.toBeInstanceOf(CodexContextReadError);
    expect(phases.mock.calls).toEqual([[["a", "b"]], [["a"]]]);
    expect(snapshot).toHaveBeenCalledExactlyOnceWith(parent.projectId);
    expect(metadata).not.toHaveBeenCalled();
    expect(full).not.toHaveBeenCalled();
  });

  it("場面の地図に Phase 解決後の全項目と参照できる項目、会話の除外を渡す", async () => {
    const entries = [
      entry({ id: "p", name: "親", aliases: '["別名"]' }),
      entry({ id: "c", name: "子", parentId: "p" }),
      entry({ id: "s", name: "手動", contextMode: "suppress" }),
      entry({ id: "x", name: "除外" }),
    ];
    const loadMapBoardMarkdown =
      vi.fn<SceneContextSourceDeps["loadMapBoardMarkdown"]>();
    await collectSceneContext(
      request({ entries, excludedAutoEntryIds: ["x", "note"] }),
      {
        ...phaseDeps([
          phase({ id: "ph", entryId: "p", contextModeOverride: "suppress" }),
        ]),
        loadMapBoardMarkdown,
      },
    );
    const [, eligible, { effectiveIndexEntries, excludedAutoIds }] =
      loadMapBoardMarkdown.mock.calls[0]!;
    expect(eligible.map((row) => row.id)).toEqual(["c"]);
    expect(effectiveIndexEntries).toMatchObject([
      { id: "p", aliases: '["別名"]', contextMode: "suppress" },
      { id: "c", parentId: "p" },
      { id: "s", contextMode: "suppress" },
      { id: "x", contextMode: "mentioned" },
    ]);
    expect(excludedAutoIds).toEqual(new Set(["x", "note"]));
  });

  async function sceneSummaryPrompt(summary: string | null) {
    const parent = entry({
      id: "parent",
      name: "Parent",
      contextMode: "always",
      summary,
    });
    const child = entry({
      id: "child",
      name: "Child",
      parentId: parent.id,
      contextMode: "always",
      summary,
      content: doc("BODY-7Q2-FALLBACK"),
    });
    const manual = entry({ id: "manual", name: "Pin", summary });
    const result = await collectSceneContext(
      request({ entries: [parent, child, manual], sessionId: "session-1" }),
      {
        ...phaseDeps([]),
        listPinnedCodex: async () => [pinnedCodex(manual, "manual")],
      },
    );
    return buildSystemPrompt(result.promptInput).prompt;
  }

  it("場面と pin と子の読めない概要を印にする", async () => {
    const prompt = await sceneSummaryPrompt(unreadableSummary);
    expect(prompt).not.toMatch(/TEXT-|TAIL|EXTRA-|META|BODY-7Q2|FALLBACK/u);
    expect(prompt).toContain(`Summary: ${englishMark}`);
    expect(prompt).toContain(`Child: ${englishMark}`);
    expect(prompt).toBe(await sceneSummaryPrompt(englishMark));
  });

  it("CLI とコピー・比較の組立てでも pin の印を保つ", async () => {
    const { flattenMessagesForCli } =
      await import("@/application/chat/chatTurnPayload");
    const { createChatContextStoreActions } =
      await import("@/application/chat/chatContextStoreActions");
    const prompt = await sceneSummaryPrompt(unreadableSummary);
    const expected = await sceneSummaryPrompt(englishMark);
    const actions = createChatContextStoreActions({
      set: vi.fn(),
      get: () => ({
        messages: [],
        agentMode: false,
        ragEnabled: false,
        refreshContextLayers: async () => ({ prompt }),
      }),
    } as unknown as Parameters<typeof createChatContextStoreActions>[0]);
    expect(await actions.buildPromptForCopy("質問")).toBe(
      `[system]\n${expected}\n\n---\n\n[user]\n質問`,
    );
    expect(flattenMessagesForCli([{ role: "system", content: prompt }])).toBe(
      `[system]\n${expected}`,
    );
  });

  it.each(readableSummaries)(
    "場面・子・pin の文脈: $name",
    async ({ stored, plain }) => {
      const prompt = await sceneSummaryPrompt(stored);
      const template = await sceneSummaryPrompt(plain?.trim() ? "FIXED" : null);
      expect(prompt).toBe(
        template.replaceAll("FIXED", () => plain?.trim() ?? ""),
      );
    },
  );

  it("renders document summaries for base, child and manual Phase contexts as plain text", async () => {
    const parent = entry({
      id: "parent",
      name: "親項目",
      contextMode: "always",
      summary: summaryDocFromPlain("テストの概要"),
    });
    const child = entry({
      id: "child",
      name: "子項目",
      parentId: parent.id,
      contextMode: "always",
      summary: summaryDocFromPlain("子の概要"),
    });
    const manual = entry({ id: "manual", name: "手動項目" });
    const manualChild = entry({
      id: "manual-child",
      name: "手動の子項目",
      parentId: manual.id,
      summary: summaryDocFromPlain("手動の子の概要"),
    });
    const result = await collectSceneContext(
      request({
        entries: [parent, child, manual, manualChild],
        sessionId: "session-1",
      }),
      {
        ...phaseDeps([
          phase({
            id: "phase-1",
            entryId: manual.id,
            summaryOverride: summaryDocFromPlain("一行目\n二行目"),
          }),
        ]),
        listPinnedCodex: async () => [pinnedCodex(manual, "manual", true)],
      },
    );

    const prompt = buildSystemPrompt(result.promptInput).prompt;
    expect(prompt).toContain("Summary: テストの概要");
    expect(prompt).toContain("子項目: 子の概要");
    expect(prompt).toContain("一行目\n二行目");
    expect(prompt).toContain("手動の子の概要");
    expect(prompt).not.toContain('"type":"doc"');
  });

  it.each([undefined, null, summaryDocFromPlain('{"type":"doc"}')])(
    "解決済みの概要を本文 fallback に変えない (%s)",
    async (summaryOverride) => {
      const plain = '{"type":"doc"}';
      const candidate = entry({
        id: "x",
        name: "項目",
        contextMode: "always",
        content: doc("別本文"),
        summary: summaryDocFromPlain(summaryOverride ? "別概要" : plain),
      });
      const result = await collectSceneContext(
        request({ entries: [candidate] }),
        phaseDeps(
          summaryOverride === undefined
            ? []
            : [phase({ id: "p", entryId: candidate.id, summaryOverride })],
        ),
      );
      expect(result.promptInput.codexEntries?.[0]).toMatchObject({
        summary: plain,
        contentFallback: undefined,
      });
      const prompt = buildSystemPrompt(result.promptInput).prompt;
      expect(prompt).toContain(`Summary: ${plain}`);
      expect(prompt).not.toContain("別本文");
    },
  );

  it("uses body fallback when a Phase clears the summary with an empty document", async () => {
    const candidate = entry({
      id: "candidate",
      name: "テスト項目",
      contextMode: "always",
      summary: "テストの概要",
      content: doc("テストの本文"),
    });
    const result = await collectSceneContext(
      request({ entries: [candidate] }),
      phaseDeps([
        phase({
          id: "clear",
          entryId: candidate.id,
          summaryOverride: summaryDocFromPlain(""),
        }),
      ]),
    );

    expect(result.promptInput.codexEntries?.[0]).toMatchObject({
      summary: "",
      contentFallback: "テストの本文",
    });
    const prompt = buildSystemPrompt(result.promptInput).prompt;
    expect(prompt).toContain("テストの本文");
    expect(prompt).not.toContain("テストの概要");
    expect(prompt).not.toContain('"type":"doc"');
  });
  it("does not call the approved Codex filter while the rank flag is closed", async () => {
    approvedCodexFilterMock.mockClear();
    const alice = entry({ id: "alice", name: "Alice" });
    const result = await collectSceneContext(
      request({
        workspaceIdentity: {
          workspaceKey: "/workspace",
          workspaceOpenRevision: 1,
        },
        mentionedCodexIds: ["alice"],
        entries: [alice],
      }),
      createSceneContextSourceDeps({ listTreeNodes: () => [sceneNode] }),
    );

    expect(
      result.promptInput.codexEntries?.some(
        (candidate) => candidate.id === "alice",
      ),
    ).toBe(true);
    expect(approvedCodexFilterMock).not.toHaveBeenCalled();
  });

  it("keeps the budget-selected L4 set when ranking from the scene source", async () => {
    const entries = ["first", "middle", "last"].map((id) =>
      entry({ id, name: id, summary: "設定".repeat(120) }),
    );
    const collected = await collectSceneContext(
      request({ mentionedCodexIds: entries.map(({ id }) => id), entries }),
      createSceneContextSourceDeps({ listTreeNodes: () => [sceneNode] }),
    );
    const input = {
      ...collected.promptInput,
      contextWindow: 1_200,
      outputReservationTokens: 100,
      conversationTokens: 0,
    };
    const baseline = buildSystemPrompt(input);
    const baselineKeys = baseline.contextPlan!.items.map((item) => item.key);
    const approvedId = baselineKeys.at(-1)!.slice("codex:".length);
    const ranked = buildSystemPrompt({
      ...input,
      approvedCodexRanker: createApprovedCodexRanker(new Set([approvedId])),
    });
    const rankedKeys = ranked.contextPlan!.items.map((item) => item.key);

    expect(baselineKeys.length).toBeLessThan(entries.length);
    expect(baselineKeys.length).toBeGreaterThan(1);
    expect(new Set(rankedKeys)).toEqual(new Set(baselineKeys));
    expect(rankedKeys[0]).toBe(`codex:${approvedId}`);
    expect(rankedKeys).not.toEqual(baselineKeys);
  });

  it("uses the request project id and source snapshot without global project lookup", async () => {
    const listCodexEntries = vi.fn(async () => []);
    const listCodexContextSnapshot = vi.fn(async () => ({
      entries: [],
      phases: [],
    }));
    const result = await collectSceneContext(
      request(),
      createSceneContextSourceDeps({
        listCodexEntries,
        listCodexContextSnapshot,
      }),
    );

    expect(listCodexContextSnapshot).toHaveBeenCalledExactlyOnceWith(
      "project-1",
    );
    expect(listCodexEntries).not.toHaveBeenCalled();
    expect(result.scene.id).toBe("scene-1");
    expect(result.project?.title).toBe("Project");
    expect(result.promptInput.scene.content).toBe("Body");
    expect(result).toMatchObject({ diagnostics: [] });
  });

  it("文脈に入れる時点で保存済み本文を照合できない候補は渡さない", async () => {
    const result = await collectSceneContext(
      request({
        purpose: "send",
        outgoingUserMessage: "Find related material",
        semanticRecallEnabled: true,
      }),
      createSceneContextSourceDeps({
        fetchSemanticRecall: async () => [
          { sceneId: "other", sceneTitle: "Other", chunkText: "old", score: 1 },
        ],
      }),
    );
    expect(result.promptInput.semanticRecall).toBeUndefined();
  });

  it("retains independent optional source failures as deterministic diagnostics", async () => {
    const result = await collectSceneContext(
      request({
        sessionId: "session-1",
        outgoingUserMessage: "Find related material",
        semanticRecallEnabled: true,
      }),
      createSceneContextSourceDeps({
        listTreeNodes: () => [sceneNode],
        listPinnedSnippets: async () => {
          throw new Error("snippet database offline");
        },
        fetchSemanticRecall: async () => {
          throw new Error("embedding service offline");
        },
      }),
    );

    expect(result.promptInput.pinnedSnippets).toBeUndefined();
    expect(result.promptInput.semanticRecall).toBeUndefined();
    expect(result).toMatchObject({
      diagnostics: [
        {
          source: "pinned-snippets",
          severity: "warning",
          code: "PINNED_SNIPPETS_UNAVAILABLE",
          message: "Pinned snippets are unavailable; continuing without them.",
          cause: expect.any(Error),
        },
        {
          source: "semantic-recall",
          severity: "warning",
          code: "SEMANTIC_RECALL_UNAVAILABLE",
          message: "Semantic recall is unavailable; continuing without it.",
          cause: expect.any(Error),
        },
      ],
    });
    for (const diagnostic of result.diagnostics) {
      expect(diagnostic.latencyMs).toEqual(expect.any(Number));
      expect(diagnostic.latencyMs).toBeGreaterThanOrEqual(0);
    }
  });

  it("passes the immutable apply mode and local route identity only at send time", async () => {
    const localSettings: AiSettings = {
      ...DEFAULT_AI_SETTINGS,
      provider: "openai-compatible",
      model: "local-model",
      openaiCompatibleEndpoints: [
        {
          id: "lm-studio",
          label: "LM Studio",
          baseUrl: "http://127.0.0.1:1234/v1",
        },
      ],
      activeOpenaiCompatibleEndpointId: "lm-studio",
    };
    const fetchSemanticRecall = vi.fn(async () => []);

    await collectSceneContext(
      request({
        purpose: "send",
        outgoingUserMessage: "Find the lighthouse promise",
        semanticRecallEnabled: true,
        hybridRecallEnabled: true,
        semanticRerankerMode: "apply",
        route: resolveChatTurnRoute({
          surface: "chat",
          activeSettings: localSettings,
          taskEffort: "medium",
        }),
        workspaceIdentity: {
          workspaceKey: "/private/workspace",
          workspaceOpenRevision: 9,
        },
      }),
      createSceneContextSourceDeps({ fetchSemanticRecall }),
    );

    expect(fetchSemanticRecall).toHaveBeenCalledWith(
      expect.objectContaining({
        reranker: expect.objectContaining({
          mode: "apply",
          localInferenceExpected: true,
          scope: {
            workspaceKey: "/private/workspace",
            workspaceOpenRevision: 9,
            projectId: "project-1",
          },
        }),
      }),
    );
  });

  it("never exposes an apply request from a live context refresh", async () => {
    const fetchSemanticRecall = vi.fn(async () => []);

    await collectSceneContext(
      request({
        purpose: "live",
        outgoingUserMessage: "Find the lighthouse promise",
        semanticRecallEnabled: true,
        hybridRecallEnabled: true,
        semanticRerankerMode: "apply",
        workspaceIdentity: {
          workspaceKey: "/private/workspace",
          workspaceOpenRevision: 9,
        },
      }),
      createSceneContextSourceDeps({ fetchSemanticRecall }),
    );

    expect(fetchSemanticRecall).toHaveBeenCalledWith(
      expect.not.objectContaining({ reranker: expect.anything() }),
    );
  });

  it("applies eco mode from the immutable request snapshot", async () => {
    const result = await collectSceneContext(
      request({ includeBodies: false }),
      createSceneContextSourceDeps(),
    );

    expect(result.scene.content).toBe("");
    expect(result.promptInput.scene.content).toBe("");
  });

  it("送信対象の設定だけに親文字を残し、hidden・自動除外の設定と除外した場面本文を送らない", async () => {
    const body = (base: string) =>
      JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "新" },
              { type: "ruby", attrs: { base, annotation: "ルビの読み" } },
              { type: "text", text: "駅" },
            ],
          },
        ],
      });
    const entries = [
      entry({ id: "open", name: "Open", summary: null, content: body("東京") }),
      entry({
        id: "hidden",
        name: "Hidden",
        contextMode: "hidden",
        summary: null,
        content: body("非公開"),
      }),
      entry({
        id: "skip",
        name: "Skip",
        contextMode: "always",
        summary: null,
        content: body("自動除外"),
      }),
    ];
    const { promptInput } = await collectSceneContext(
      request({
        purpose: "send",
        entries,
        inputPinnedEntryIds: ["open", "hidden"],
        excludedAutoEntryIds: ["skip"],
        includeBodies: false,
        sceneContent: "新場面除外駅",
        sceneContentJson: body("場面除外"),
      }),
      phaseDeps([]),
    );
    expect(promptInput.codexEntries?.map(({ id }) => id)).toEqual(["open"]);
    const { prompt } = buildSystemPrompt(promptInput);
    expect(prompt).not.toMatch(/非公開|自動除外|場面除外|ルビの読み/);
    expect(prompt).toContain("新東京駅");
  });

  it("loads full Codex bodies only after metadata selection", async () => {
    const alice = entry({
      id: "alice",
      name: "Alice",
      summary: null,
      content: doc("Alice full body"),
    });
    const bob = entry({
      id: "bob",
      name: "Bob",
      summary: null,
      content: doc("Bob full body"),
    });
    const allEntries = [alice, bob];
    const listCodexEntries = vi.fn(async () => {
      throw new Error("full all-entry load must not be used");
    });
    const listCodexContextMetadata = vi.fn(async () =>
      allEntries.map(({ content: _content, ...metadata }) => metadata),
    );
    const listCodexEntriesByIds = vi.fn(
      async (_projectId, ids: readonly string[]) =>
        ids.flatMap(
          (id) => allEntries.find((candidate) => candidate.id === id) ?? [],
        ),
    );

    const result = await collectSceneContext(
      request({
        prefetch: false,
        sceneContent: "Alice appears",
      }),
      {
        ...phaseDeps([]),
        listCodexEntries,
        listCodexContextMetadata,
        listCodexEntriesByIds,
      },
    );

    expect(listCodexContextMetadata).toHaveBeenCalledWith("project-1");
    expect(listCodexEntries).not.toHaveBeenCalled();
    expect(listCodexEntriesByIds).toHaveBeenCalledWith("project-1", ["alice"]);
    expect(result.promptInput.codexEntries?.map((item) => item.id)).toEqual([
      "alice",
    ]);
    expect(result.promptInput.codexEntries?.[0]?.contentFallback).toBe(
      "Alice full body",
    );
  });

  it("uses only the current turn and structured mentions as chat triggers", async () => {
    const alice = entry({ id: "alice", name: "Alice" });
    const historicalMessage: ChatMessage = {
      id: "message-1",
      sessionId: "session-1",
      role: "user",
      content: "Alice appeared in an earlier turn",
      createdAt: NOW,
    };

    const historicalOnly = await collectSceneContext(
      request({ entries: [alice], messages: [historicalMessage] }),
      phaseDeps([]),
    );
    expect(historicalOnly.promptInput.codexEntries).toEqual([]);

    const currentText = await collectSceneContext(
      request({ entries: [alice], outgoingUserMessage: "Ask about Alice" }),
      phaseDeps([]),
    );
    expect(
      currentText.promptInput.codexEntries?.map((item) => item.id),
    ).toEqual([alice.id]);

    const structured = await collectSceneContext(
      request({ entries: [alice], mentionedCodexIds: [alice.id] }),
      phaseDeps([]),
    );
    expect(structured.promptInput.codexEntries?.map((item) => item.id)).toEqual(
      [alice.id],
    );
  });

  it("selects a mentioned Codex entry from a semantic Mark and exposes its live-name mapping", async () => {
    const elara = entry({ id: "elara", name: "Elara" });
    const result = await collectSceneContext(
      request({
        entries: [elara],
        sceneContent: "The silver witch smiled.",
        sceneContentJson: semanticDoc(
          "The silver witch",
          elara.id,
          "Old fallback name",
        ),
      }),
      phaseDeps([]),
    );

    expect(result.detectedEntries.map((candidate) => candidate.id)).toEqual([
      elara.id,
    ]);
    expect(
      result.promptInput.codexEntries?.map((candidate) => candidate.id),
    ).toEqual([elara.id]);
    expect(semanticLinksFrom(result)).toEqual([
      {
        entryId: elara.id,
        entryName: "Elara",
        text: "The silver witch",
      },
    ]);
  });

  it.each(["hidden", "suppress"] as const)(
    "does not select a semantic Mark whose effective context mode is %s",
    async (contextMode) => {
      const privateEntry = entry({
        id: `private-${contextMode}`,
        name: "Private Entry",
        contextMode,
        summary: "Private summary",
      });
      const result = await collectSceneContext(
        request({
          entries: [privateEntry],
          sceneContent: "The silver witch smiled.",
          sceneContentJson: semanticDoc(
            "The silver witch",
            privateEntry.id,
            "Private Entry",
          ),
        }),
        phaseDeps([]),
      );

      expect(result.promptInput.codexEntries).toEqual([]);
      expect(result.detectedEntries).toEqual([]);
      expect(semanticLinksFrom(result)).toEqual([]);
      expect(JSON.stringify(result.promptInput)).not.toContain(
        "Private summary",
      );
    },
  );

  it("lets excludedAutoEntryIds suppress a semantic Mark candidate and mapping", async () => {
    const elara = entry({ id: "elara", name: "Elara" });
    const result = await collectSceneContext(
      request({
        entries: [elara],
        sceneContent: "The silver witch smiled.",
        sceneContentJson: semanticDoc("The silver witch", elara.id, "Elara"),
        excludedAutoEntryIds: [elara.id],
      }),
      phaseDeps([]),
    );

    expect(result.promptInput.codexEntries).toEqual([]);
    expect(result.detectedEntries).toEqual([]);
    expect(semanticLinksFrom(result)).toEqual([]);
  });

  it("does not use body semantic Marks when includeBodies is false", async () => {
    const elara = entry({ id: "elara", name: "Elara" });
    const result = await collectSceneContext(
      request({
        entries: [elara],
        includeBodies: false,
        sceneContent: "The silver witch smiled.",
        sceneContentJson: semanticDoc("The silver witch", elara.id, "Elara"),
      }),
      phaseDeps([]),
    );

    expect(result.promptInput.scene.content).toBe("");
    expect(result.promptInput.codexEntries).toEqual([]);
    expect(result.detectedEntries).toEqual([]);
    expect(semanticLinksFrom(result)).toEqual([]);
  });

  it("ignores a semantic Mark that points to a dangling Codex id", async () => {
    const result = await collectSceneContext(
      request({
        entries: [],
        sceneContent: "The silver witch smiled.",
        sceneContentJson: semanticDoc(
          "The silver witch",
          "deleted-entry",
          "Deleted Entry",
        ),
      }),
      phaseDeps([]),
    );

    expect(result.promptInput.codexEntries).toEqual([]);
    expect(result.detectedEntries).toEqual([]);
    expect(semanticLinksFrom(result)).toEqual([]);
  });

  it("does not promote a current-turn mention to an explicit pin", async () => {
    const suppressed = entry({
      id: "suppressed",
      name: "Suppressed",
      contextMode: "suppress",
      summary: "Must stay private",
    });

    for (const mention of [
      { outgoingUserMessage: "Ask about Suppressed" },
      { inputPinnedEntryIds: [suppressed.id] },
      { mentionedCodexIds: [suppressed.id] },
    ]) {
      const result = await collectSceneContext(
        request({ entries: [suppressed], ...mention }),
        phaseDeps([]),
      );

      expect(result.promptInput.codexEntries).toEqual([]);
      expect(result.promptInput.pinnedCodexEntries).toEqual([]);
      expect(JSON.stringify(result.promptInput)).not.toContain(
        "Must stay private",
      );
    }
  });

  it("ignores legacy persisted chat-mention pins", async () => {
    const suppressed = entry({
      id: "legacy-chat-mention",
      name: "Legacy",
      contextMode: "suppress",
      summary: "Legacy private body",
    });
    const result = await collectSceneContext(
      request({ entries: [suppressed], sessionId: "session-1" }),
      {
        ...phaseDeps([]),
        listPinnedCodex: async () => [pinnedCodex(suppressed, "chat_mention")],
      },
    );

    expect(result.promptInput.codexEntries).toEqual([]);
    expect(result.promptInput.pinnedCodexEntries).toEqual([]);
    expect(result.promptInput.contextDecisions).toEqual([]);
    expect(JSON.stringify(result.promptInput)).not.toContain(
      "Legacy private body",
    );
  });

  it("contains no direct Chat store or implicit current-project reads", () => {
    const source = readFileSync(
      new URL("./sceneContextSource.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/useChatStore/);
    expect(source).not.toMatch(/getCurrentProjectId/);
  });

  it.each(["hidden", "suppress"])(
    "folds Phase %s for Base-mentioned entries (N1 skips hidden, suppress still applies)",
    async (mode) => {
      const alice = entry({ id: "alice", name: "Alice" });
      const result = await collectSceneContext(
        request({
          entries: [alice],
          sceneContent: "Alice appears",
        }),
        phaseDeps([
          phase({
            id: "phase-1",
            entryId: alice.id,
            summaryOverride: "Phase secret",
            contentOverride: doc("Phase secret body"),
            contextModeOverride: mode,
          }),
        ]),
      );

      if (mode === "hidden") {
        expect(result.promptInput.codexEntries).toEqual([
          expect.objectContaining({ id: alice.id, summary: "Base summary" }),
        ]);
        expect(result.detectedEntries.map((entry) => entry.id)).toEqual([
          alice.id,
        ]);
      } else {
        expect(result.promptInput.codexEntries).toEqual([]);
        expect(result.detectedEntries).toEqual([]);
      }
      expect(result.promptInput.pinnedCodexEntries).toEqual([]);
      expect(JSON.stringify(result.promptInput)).not.toContain("Phase secret");
    },
  );

  it.each(["mentioned", "always"] as const)(
    "selects Base-hidden entries after Phase %s resolution",
    async (mode) => {
      const alice = entry({
        id: "alice",
        name: "Alice",
        contextMode: "hidden",
      });
      const result = await collectSceneContext(
        request({
          entries: [alice],
          sceneContent: mode === "mentioned" ? "Alice appears" : "No mention",
        }),
        phaseDeps([
          phase({
            id: "phase-1",
            entryId: alice.id,
            summaryOverride: "Phase summary",
            contentOverride: doc("Phase body"),
            contextModeOverride: mode,
          }),
        ]),
      );

      expect(result.promptInput.codexEntries).toEqual([
        expect.objectContaining({
          id: alice.id,
          summary: "Phase summary",
          phaseLabel: "Current",
        }),
      ]);
      const selected =
        mode === "mentioned"
          ? result.detectedEntries[0]
          : result.alwaysEntries[0];
      expect(selected).toMatchObject({
        id: alice.id,
        summary: "Phase summary",
        content: doc("Phase body"),
        contextMode: mode,
      });
    },
  );

  it("explains missing and effectively hidden explicit pins", async () => {
    const hidden = entry({
      id: "hidden-pin",
      name: "Hidden",
      contextMode: "hidden",
    });
    const result = await collectSceneContext(
      request({
        entries: [hidden],
        sessionId: "session-1",
      }),
      {
        ...phaseDeps([]),
        listPinnedCodex: async () => [
          pinnedCodex(hidden),
          pinnedCodex({ ...hidden, id: "missing-pin", name: "Missing" }),
        ],
      },
    );

    expect(result.promptInput.contextDecisions).toEqual([
      expect.objectContaining({
        key: `codex:${hidden.id}`,
        status: "excluded",
        reason: "policy-hidden",
      }),
      expect.objectContaining({
        key: "codex:missing-pin",
        status: "unavailable",
        reason: "missing-source",
      }),
    ]);
  });

  it("preserves always priority when an always entry is also mentioned", async () => {
    const alice = entry({
      id: "alice",
      name: "Alice",
      contextMode: "always",
    });
    const result = await collectSceneContext(
      request({ entries: [alice], sceneContent: "Alice appears" }),
      phaseDeps([]),
    );

    expect(result.detectedEntries.map((candidate) => candidate.id)).toEqual([
      alice.id,
    ]);
    expect(result.alwaysEntries).toEqual([]);
    expect(result.promptInput.alwaysEntryIds).toEqual([alice.id]);
  });

  it("allows Phase-suppress only through an explicit pin and uses Phase body", async () => {
    const alice = entry({
      id: "alice",
      name: "Alice",
      contextMode: "always",
    });
    const result = await collectSceneContext(
      request({
        entries: [alice],
        sceneContent: "No mention",
        sessionId: "session-1",
      }),
      {
        ...phaseDeps([
          phase({
            id: "phase-1",
            entryId: alice.id,
            summaryOverride: "Pinned phase summary",
            contentOverride: doc("Pinned phase body"),
            contextModeOverride: "suppress",
          }),
        ]),
        listPinnedCodex: async () => [pinnedCodex(alice)],
      },
    );

    expect(result.promptInput.codexEntries).toEqual([]);
    expect(result.promptInput.pinnedCodexEntries).toEqual([
      expect.objectContaining({
        id: alice.id,
        summary: "Pinned phase summary",
        fullContent: "Pinned phase body",
        phaseLabel: "Current",
      }),
    ]);
  });

  it("renders a Phase-only custom detail override for a detected entry", async () => {
    const alice = entry({ id: "alice", name: "Alice" });
    const currentPhase = phase({ id: "phase-1", entryId: alice.id });
    const result = await collectSceneContext(
      request({ entries: [alice], sceneContent: "Alice appears" }),
      phaseDeps([currentPhase], {
        detailOverrides: [
          {
            phaseId: currentPhase.id,
            definitionId: "detail-role",
            value: "Phase role",
          },
        ],
        // No Base value row: metadata still has to make the Phase-only
        // override renderable with a human-readable field name.
        contextDetails: [
          {
            entryId: alice.id,
            definitionId: "detail-role",
            fieldName: "Role",
            fieldType: "text",
            value: null,
          },
        ],
      }),
    );

    expect(result.promptInput.codexEntries?.[0]?.customDetails).toEqual([
      { fieldName: "Role", value: "Phase role" },
    ]);
  });

  it("keeps an explicit null Phase custom-detail clear absent for a pin", async () => {
    const alice = entry({ id: "alice", name: "Alice" });
    const currentPhase = phase({ id: "phase-1", entryId: alice.id });
    const result = await collectSceneContext(
      request({ entries: [alice], sessionId: "session-1" }),
      {
        ...phaseDeps([currentPhase], {
          detailOverrides: [
            {
              phaseId: currentPhase.id,
              definitionId: "detail-role",
              value: null,
            },
          ],
          rawDetails: [
            {
              entryId: alice.id,
              definitionId: "detail-role",
              value: "Base role",
            },
          ],
          contextDetails: [
            {
              entryId: alice.id,
              definitionId: "detail-role",
              fieldName: "Role",
              fieldType: "text",
              value: "Base role",
            },
          ],
        }),
        listPinnedCodex: async () => [pinnedCodex(alice)],
      },
    );

    expect(
      result.promptInput.pinnedCodexEntries?.[0]?.customDetails,
    ).toBeUndefined();
    expect(JSON.stringify(result.promptInput)).not.toContain("Base role");
  });

  it("evaluates each child effective mode and uses resolved child content", async () => {
    const parent = entry({
      id: "parent",
      name: "Parent",
      contextMode: "always",
    });
    const visibleChild = entry({
      id: "visible-child",
      name: "Visible child",
      parentId: parent.id,
      contextMode: "hidden",
      summary: "",
    });
    const mentionedChild = entry({
      id: "mentioned-child",
      name: "Mentioned child",
      parentId: parent.id,
      summary: "Mentioned child summary",
    });
    const hiddenChild = entry({
      id: "hidden-child",
      name: "Hidden child",
      parentId: parent.id,
      summary: "Base hidden summary",
    });
    const entries = [parent, visibleChild, mentionedChild, hiddenChild];
    const phases = [
      phase({
        id: "phase-visible",
        entryId: visibleChild.id,
        contentOverride: doc("Resolved child body"),
        contextModeOverride: "always",
      }),
      phase({
        id: "phase-hidden",
        entryId: hiddenChild.id,
        summaryOverride: "Phase hidden summary",
        contextModeOverride: "hidden",
      }),
    ];
    const listCodexEntriesByIds = vi.fn(
      async (_projectId: string, ids: readonly string[]) =>
        ids.flatMap(
          (id) => entries.find((candidate) => candidate.id === id) ?? [],
        ),
    );
    const result = await collectSceneContext(
      request({ entries, prefetch: false }),
      {
        ...phaseDeps(phases),
        listCodexContextMetadata: async () =>
          entries.map(({ content: _content, ...metadata }) => metadata),
        listCodexEntriesByIds,
      },
    );

    const parentContext = result.promptInput.codexEntries?.find(
      (candidate) => candidate.id === parent.id,
    );
    expect(parentContext?.childrenContext).toContain("Resolved child body");
    expect(parentContext?.childrenContext).not.toContain("Base body");
    expect(parentContext?.childrenContext).not.toContain(
      "Phase hidden summary",
    );
    expect(parentContext?.childrenContext).not.toContain(
      "Mentioned child summary",
    );
    expect(parentContext?.childrenContext).toContain("Mentioned child");
    const prompt = buildSystemPrompt(result.promptInput).prompt;
    expect(prompt).toContain("Mentioned child");
    expect(prompt).not.toContain("Mentioned child summary");
    const loadedIds = listCodexEntriesByIds.mock.calls.flatMap(([, ids]) => [
      ...ids,
    ]);
    expect(loadedIds).toEqual(
      expect.arrayContaining([parent.id, visibleChild.id]),
    );
    expect(loadedIds).not.toEqual(
      expect.arrayContaining([mentionedChild.id, hiddenChild.id]),
    );
  });

  it("treats every visible direct child of a manual withChildren pin as explicitly selected", async () => {
    const parent = entry({
      id: "manual-parent",
      name: "Manual parent",
      contextMode: "suppress",
      summary: "Parent summary",
    });
    const mentionedChild = entry({
      id: "manual-mentioned-child",
      name: "Manual mentioned child",
      parentId: parent.id,
      contextMode: "mentioned",
      summary: "MANUAL_MENTIONED_SUMMARY",
      content: doc("MANUAL_MENTIONED_BODY"),
      tagsCache: JSON.stringify(["manual-child-tag"]),
    });
    const suppressChild = entry({
      id: "manual-suppress-child",
      name: "Manual suppress child",
      parentId: parent.id,
      contextMode: "suppress",
      summary: "MANUAL_SUPPRESS_SUMMARY",
      content: doc("MANUAL_SUPPRESS_BODY"),
    });
    const alwaysChild = entry({
      id: "manual-always-child",
      name: "Manual always child",
      parentId: parent.id,
      contextMode: "always",
      summary: "MANUAL_ALWAYS_SUMMARY",
      content: doc("MANUAL_ALWAYS_BODY"),
    });
    const hiddenChild = entry({
      id: "manual-hidden-child",
      name: "Manual hidden child",
      parentId: parent.id,
      contextMode: "hidden",
      summary: "MANUAL_HIDDEN_SUMMARY",
      content: doc("MANUAL_HIDDEN_BODY"),
    });
    const entries = [
      parent,
      mentionedChild,
      suppressChild,
      alwaysChild,
      hiddenChild,
    ];
    const result = await collectSceneContext(
      request({ entries, sessionId: "session-1" }),
      {
        ...phaseDeps([], {
          contextDetails: [
            {
              entryId: suppressChild.id,
              definitionId: "role",
              fieldName: "Role",
              fieldType: "text",
              value: "Explicit child detail",
            },
          ],
        }),
        listPinnedCodex: async () => [pinnedCodex(parent, "manual", true)],
      },
    );

    const pinnedParent = result.promptInput.pinnedCodexEntries?.[0];
    expect(pinnedParent?.children?.map((child) => child.id)).toEqual(
      expect.arrayContaining([
        mentionedChild.id,
        suppressChild.id,
        alwaysChild.id,
      ]),
    );
    expect(pinnedParent?.children).toHaveLength(3);
    expect(pinnedParent?.childrenContext ?? "").not.toContain(
      "MANUAL_ALWAYS_SUMMARY",
    );
    const prompt = buildSystemPrompt(result.promptInput).prompt;
    expect(prompt).toContain("MANUAL_MENTIONED_BODY");
    expect(prompt).toContain("MANUAL_SUPPRESS_BODY");
    expect(prompt).toContain("MANUAL_ALWAYS_BODY");
    expect(prompt).toContain("manual-child-tag");
    expect(prompt).toContain("Explicit child detail");
    expect(prompt).not.toContain("MANUAL_HIDDEN_SUMMARY");
    expect(prompt).not.toContain("MANUAL_HIDDEN_BODY");
    expect(prompt.match(/MANUAL_ALWAYS_SUMMARY/g)).toHaveLength(1);
  });

  it("keeps an excluded outgoing and structured mention unloaded and unrendered", async () => {
    const excluded = entry({
      id: "dismissed-entry",
      name: "Dismissed Entry",
      summary: "DISMISSED_SECRET_SUMMARY",
      content: doc("DISMISSED_SECRET_BODY"),
    });
    const listCodexEntriesByIds = vi.fn(
      async (_projectId: string, ids: readonly string[]) =>
        ids.includes(excluded.id) ? [excluded] : [],
    );
    const result = await collectSceneContext(
      request({
        entries: [excluded],
        prefetch: false,
        outgoingUserMessage: "Ask about Dismissed Entry",
        mentionedCodexIds: [excluded.id],
        inputPinnedEntryIds: [excluded.id],
        excludedAutoEntryIds: [excluded.id],
      }),
      {
        ...phaseDeps([]),
        listCodexContextMetadata: async () => {
          const { content: _content, ...metadata } = excluded;
          return [metadata];
        },
        listCodexEntriesByIds,
        findMentionedEntries: async () => [excluded],
      },
    );

    const loadedIds = listCodexEntriesByIds.mock.calls.flatMap(([, ids]) =>
      ids ? [...ids] : [],
    );
    expect(loadedIds).not.toContain(excluded.id);
    const prompt = buildSystemPrompt(result.promptInput).prompt;
    expect(prompt).not.toContain("Dismissed Entry");
    expect(prompt).not.toContain("DISMISSED_SECRET_SUMMARY");
    expect(prompt).not.toContain("DISMISSED_SECRET_BODY");
  });

  it("keeps excluded automatic children and relations out of the prompt", async () => {
    const parent = entry({
      id: "parent",
      name: "Parent",
      contextMode: "always",
      summary: "Parent summary",
    });
    const child = entry({
      id: "excluded-child",
      name: "Excluded child",
      parentId: parent.id,
      contextMode: "always",
      summary: "Excluded child summary",
    });
    const related = entry({
      id: "excluded-relation",
      name: "Excluded relation",
      contextMode: "always",
      summary: "Excluded relation summary",
    });
    const result = await collectSceneContext(
      request({
        entries: [parent, child, related],
        excludedAutoEntryIds: [child.id, related.id],
      }),
      {
        ...phaseDeps([]),
        listCodexRelations: async () => [
          {
            id: "relation-1",
            projectId: "project-1",
            fromCodexId: parent.id,
            toCodexId: related.id,
            relationType: "ally",
            label: "ally",
            directionality: "directed",
            inverseLabel: null,
            semanticKey: `project-1|${parent.id}|${related.id}|ally|ally|directed`,
            version: 1,
            depthHint: null,
            sourceMapEdgeId: null,
            category: null,
            categorySource: null,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
      },
    );

    const parentContext = result.promptInput.codexEntries?.find(
      (candidate) => candidate.id === parent.id,
    );
    expect(parentContext?.childrenContext).toBeUndefined();
    expect(result.promptInput.relationCodexEntries).toBeUndefined();
    expect(result.alwaysEntries.map((candidate) => candidate.id)).toEqual([
      parent.id,
    ]);
    expect(JSON.stringify(result.promptInput)).not.toContain(
      "Excluded child summary",
    );
    expect(JSON.stringify(result.promptInput)).not.toContain(
      "Excluded relation summary",
    );
  });

  it("renders a mentioned relation target as identity-only", async () => {
    const parent = entry({
      id: "parent",
      name: "Parent",
      contextMode: "always",
      summary: "Parent summary",
    });
    const related = entry({
      id: "related",
      name: "Related identity",
      contextMode: "mentioned",
      summary: "Related secret summary",
      content: doc("Related secret body"),
    });
    const result = await collectSceneContext(
      request({ entries: [parent, related] }),
      {
        ...phaseDeps([]),
        listCodexRelations: async () => [
          {
            id: "relation-1",
            projectId: "project-1",
            fromCodexId: parent.id,
            toCodexId: related.id,
            relationType: "ally",
            label: "ally",
            directionality: "directed",
            inverseLabel: null,
            semanticKey: `project-1|${parent.id}|${related.id}|ally|ally|directed`,
            version: 1,
            depthHint: null,
            sourceMapEdgeId: null,
            category: null,
            categorySource: null,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
      },
    );
    const prompt = buildSystemPrompt(result.promptInput).prompt;

    expect(prompt).toContain("Related identity");
    expect(prompt).toContain("ally");
    expect(prompt).not.toContain("Related secret summary");
    expect(prompt).not.toContain("Related secret body");
  });

  it.each([
    ["bogus", false],
    ["", false],
    [null, false],
    ["reading", true],
    ["story", true],
    ["auto", true],
  ] as const)(
    "scene chat applies only known Phase modes (mode %j)",
    async (mode, visible) => {
      const alice = entry({
        id: "phase-mode-entry",
        name: "Phase mode entry",
        contextMode: "always",
      });
      const deps = phaseDeps([
        phase({
          id: "phase-hide",
          entryId: alice.id,
          summaryOverride: "Private Phase summary",
          contextModeOverride: "hidden",
        }),
      ]);
      const result = await collectSceneContext(request({ entries: [alice] }), {
        ...deps,
        getTemporalResolution: (projectId) => ({
          ...deps.getTemporalResolution(projectId),
          resolutionMode: mode,
        }),
      });
      const prompt = buildSystemPrompt(result.promptInput).prompt;

      expect(prompt.includes(alice.name)).toBe(visible);
      expect(prompt).not.toContain("Private Phase summary");
    },
  );

  it("場面の参照タブを短縮するときも印を分割しない", async () => {
    const active = entry({
      id: "tab",
      name: "Tab",
      content: "",
      summary: unreadableSummary,
    });
    const { promptInput } = await collectSceneContext(
      request({ entries: [active], activeTabId: active.id }),
      phaseDeps([]),
    );
    const input = {
      ...promptInput,
      scene: { ...promptInput.scene!, content: "scene" },
      conversationTokens: 0,
      outputReservationTokens: 0,
    };
    expect(input.activeTabContent?.content).toBe(englishMark);
    const limit = countTokens(buildSystemPrompt(input).prompt);
    let dropped = false;
    for (let delta = 0; delta < limit; delta++) {
      const { prompt } = buildSystemPrompt({
        ...input,
        contextWindow: limit - delta,
      });
      const text = prompt.replaceAll(englishMark, "");
      expect(text).not.toContain("cannot be read)");
      if (!prompt.includes(englishMark)) {
        dropped = true;
        break;
      }
    }
    expect(dropped).toBe(true);
  });

  it("uses the base body for an active tab with a hidden Phase (N1)", async () => {
    const alice = entry({ id: "alice", name: "Alice" });
    const result = await collectSceneContext(
      request({
        entries: [alice],
        activeTabId: alice.id,
      }),
      phaseDeps([
        phase({
          id: "phase-1",
          entryId: alice.id,
          contentOverride: doc("Hidden active-tab body"),
          contextModeOverride: "hidden",
        }),
      ]),
    );

    expect(result.promptInput.activeTabContent).toEqual({
      type: "codex",
      title: "Alice",
      content: "Base body",
    });
    expect(result.promptInput.pinnedCodexEntries).toEqual([]);
  });
});

describe("collectSceneContext scene POV name (CPL/1 V1・V2)", () => {
  function povDeps(
    povCharacterId: string | null,
    phases: CodexEntryPhase[] = [],
    node: Partial<TreeNodeData> = {},
  ) {
    const povNode: TreeNodeData = { ...sceneNode, povCharacterId, ...node };
    return {
      ...phaseDeps(phases),
      listTreeNodes: () => [povNode],
      getTemporalResolution: () => ({
        sceneTimeIndex: buildSceneTimeIndex([povNode]),
        resolutionMode: "reading" as const,
      }),
    };
  }

  const povNameOf = (result: Awaited<ReturnType<typeof collectSceneContext>>) =>
    result.promptInput.scene.povName;

  it("names a visible POV character and renders it in L3 between time label and synopsis", async () => {
    const alice = entry({ id: "alice", name: "Alice" });
    const result = await collectSceneContext(
      request({ entries: [alice] }),
      povDeps("alice", [], { storyTimeLabel: "Dusk", synopsis: "SYN" }),
    );
    expect(povNameOf(result)).toBe("Alice");
    const { prompt } = buildSystemPrompt({
      ...result.promptInput,
      scene: {
        ...result.promptInput.scene,
        storyTimeLabel: "Dusk",
        synopsis: "SYN",
      },
      lang: "en",
    });
    expect(prompt.indexOf("Time: Dusk")).toBeLessThan(
      prompt.indexOf("POV of this scene: Alice"),
    );
    expect(prompt.indexOf("POV of this scene: Alice")).toBeLessThan(
      prompt.indexOf("Synopsis: SYN"),
    );
  });

  it("names an always-mode POV character that is not mentioned in the body", async () => {
    const alice = entry({ id: "alice", name: "Alice", contextMode: "always" });
    const result = await collectSceneContext(
      request({ entries: [alice], sceneContent: "nobody here" }),
      povDeps("alice"),
    );
    expect(povNameOf(result)).toBe("Alice");
  });

  it("does not name a hidden POV character, and never trusts a povName on the snapshot", async () => {
    const hidden = entry({
      id: "alice",
      name: "Alice",
      contextMode: "hidden",
    });
    const result = await collectSceneContext(
      request({ entries: [hidden], snapshotPovName: "Injected" }),
      povDeps("alice"),
    );
    expect(povNameOf(result)).toBeUndefined();
    expect(JSON.stringify(result.promptInput.scene)).not.toContain("Alice");
    expect(JSON.stringify(result.promptInput.scene)).not.toContain("Injected");
  });

  it("names a character whose Phase at this scene lifts hidden", async () => {
    const alice = entry({ id: "alice", name: "Alice", contextMode: "hidden" });
    const result = await collectSceneContext(
      request({ entries: [alice] }),
      povDeps("alice", [
        phase({
          id: "phase-1",
          entryId: alice.id,
          contextModeOverride: "mentioned",
        }),
      ]),
    );
    expect(povNameOf(result)).toBe("Alice");
  });

  it("keeps the Codex name when a Phase at this scene overrides summary, content and mode", async () => {
    const alice = entry({ id: "alice", name: "Alice", contextMode: "always" });
    const result = await collectSceneContext(
      request({ entries: [alice] }),
      povDeps("alice", [
        phase({
          id: "phase-1",
          entryId: alice.id,
          summaryOverride: "Phase summary",
          contentOverride: "Phase content",
          contextModeOverride: "mentioned",
        }),
      ]),
    );
    expect(povNameOf(result)).toBe("Alice");
  });

  it("names a public POV character when its hidden Phase is skipped (N1)", async () => {
    const alice = entry({ id: "alice", name: "Alice", contextMode: "always" });
    const result = await collectSceneContext(
      request({ entries: [alice] }),
      povDeps("alice", [
        phase({
          id: "phase-1",
          entryId: alice.id,
          contextModeOverride: "hidden",
        }),
      ]),
    );
    expect(povNameOf(result)).toBe("Alice");
  });

  it("does not name a POV id that is absent from the Codex index", async () => {
    const bob = entry({ id: "bob", name: "Bob" });
    const result = await collectSceneContext(
      request({ entries: [bob] }),
      povDeps("ghost"),
    );
    expect(povNameOf(result)).toBeUndefined();
  });

  it("names a suppress POV character without a pin (name only, no content)", async () => {
    const alice = entry({
      id: "alice",
      name: "Alice",
      contextMode: "suppress",
      summary: "Alice private summary",
    });
    const result = await collectSceneContext(
      request({ entries: [alice], sceneContent: "Alice appears" }),
      povDeps("alice"),
    );
    expect(povNameOf(result)).toBe("Alice");
    expect(JSON.stringify(result.promptInput)).not.toContain(
      "Alice private summary",
    );
    expect(result.promptInput.codexEntries ?? []).toEqual([]);
  });

  it("names a suppress POV character that also has an explicit pin", async () => {
    const alice = entry({
      id: "alice",
      name: "Alice",
      contextMode: "suppress",
    });
    const result = await collectSceneContext(
      request({ entries: [alice], sessionId: "session-1" }),
      {
        ...povDeps("alice"),
        listPinnedCodex: async () => [pinnedCodex(alice)],
      },
    );
    expect(povNameOf(result)).toBe("Alice");
  });

  it("names a POV character the author excluded from automatic context this turn", async () => {
    const alice = entry({ id: "alice", name: "Alice", contextMode: "always" });
    const result = await collectSceneContext(
      request({ entries: [alice], excludedAutoEntryIds: ["alice"] }),
      povDeps("alice"),
    );
    expect(povNameOf(result)).toBe("Alice");
    expect(result.promptInput.codexEntries ?? []).toEqual([]);
  });

  it("does not name a POV character whose context mode is unreadable (fail closed)", async () => {
    const alice = entry({
      id: "alice",
      name: "Alice",
      contextMode: "garbled" as CodexContextEntry["contextMode"],
    });
    const result = await collectSceneContext(
      request({ entries: [alice] }),
      povDeps("alice"),
    );
    expect(povNameOf(result)).toBeUndefined();
  });

  it("adds nothing for a scene without a POV character", async () => {
    const alice = entry({ id: "alice", name: "Alice", contextMode: "always" });
    const withPovNull = await collectSceneContext(
      request({ entries: [alice] }),
      povDeps(null),
    );
    expect(povNameOf(withPovNull)).toBeUndefined();
    const { prompt } = buildSystemPrompt(withPovNull.promptInput);
    expect(prompt).not.toContain("この場面の視点");
    expect(prompt).not.toContain("POV of this scene");
  });

  it("does not name a POV character on a non-scene node that shares the id", async () => {
    const alice = entry({ id: "alice", name: "Alice", contextMode: "always" });
    const result = await collectSceneContext(
      request({ entries: [alice] }),
      povDeps("alice", [], { nodeType: "folder" }),
    );
    expect(povNameOf(result)).toBeUndefined();
  });

  it("does not render a blank Codex name", async () => {
    const blank = entry({ id: "alice", name: "   ", contextMode: "always" });
    const result = await collectSceneContext(
      request({ entries: [blank] }),
      povDeps("alice"),
    );
    expect(povNameOf(result)).toBeUndefined();
  });
});

describe("collectSceneContext previousScene reading order", () => {
  function treeNode(
    overrides: Partial<TreeNodeData> &
      Pick<TreeNodeData, "id" | "nodeType" | "sortOrder">,
  ): TreeNodeData {
    return {
      ...sceneNode,
      title: overrides.id,
      synopsis: null,
      ...overrides,
    };
  }

  // sortOrder は親ごとの fractional index。章 2 の 1 場面目（a0V）は
  // 現在場面（章 1 の 2 場面目、a1）より sortOrder の文字列比較では小さく、
  // 章 1 の 1 場面目（a0）より大きいので、旧実装では直前の場面に選ばれる。読む順では後。
  function nodesWith(chapter1Scene1Synopsis: string | null): TreeNodeData[] {
    return [
      treeNode({ id: "ch1", nodeType: "folder", sortOrder: "a0" }),
      treeNode({ id: "ch2", nodeType: "folder", sortOrder: "a1" }),
      treeNode({
        id: "c1s1",
        nodeType: "scene",
        parentId: "ch1",
        sortOrder: "a0",
        synopsis: chapter1Scene1Synopsis,
      }),
      treeNode({
        id: "scene-1",
        nodeType: "scene",
        parentId: "ch1",
        sortOrder: "a1",
      }),
      treeNode({
        id: "c2s1",
        nodeType: "scene",
        parentId: "ch2",
        sortOrder: "a0V",
        synopsis: "chapter-2-scene-1-synopsis",
      }),
    ];
  }

  async function collect(nodes: TreeNodeData[]) {
    return collectSceneContext(request(), {
      ...phaseDeps([]),
      listTreeNodes: () => nodes,
      getTemporalResolution: () => ({
        sceneTimeIndex: buildSceneTimeIndex(nodes),
        resolutionMode: "reading",
      }),
    });
  }

  it("uses the previous scene in the same chapter, never a later chapter's scene", async () => {
    const result = await collect(nodesWith("chapter-1-scene-1-synopsis"));

    expect(result.promptInput.previousScene).toEqual({
      title: "c1s1",
      synopsis: "chapter-1-scene-1-synopsis",
    });
    expect(result.promptInput.storySoFar).toContain(
      "chapter-1-scene-1-synopsis",
    );
    expect(result.promptInput.storySoFar).not.toContain(
      "chapter-2-scene-1-synopsis",
    );
  });

  it("has no previous scene when only a later chapter's scene has a synopsis", async () => {
    const result = await collect(nodesWith(null));

    expect(result.promptInput.previousScene).toBeUndefined();
    expect(result.promptInput.storySoFar).toBeUndefined();
  });
});

describe("collectSceneContext when the current scene cannot be resolved (DR-MP4-41 の向き)", () => {
  const SCENE_2 = "scene-2";
  const sceneTwo: TreeNodeData = {
    ...sceneNode,
    id: SCENE_2,
    title: "Scene 2",
    sortOrder: "a1",
  };
  const noteNode: TreeNodeData = {
    ...sceneNode,
    id: "n-note",
    title: "Note",
    nodeType: "note",
  };

  /** Base entries used to distinguish the different context paths. */
  const ENTRIES = {
    aria: entry({
      id: "aria",
      name: "Aria",
      summary: "ARIA_SUM",
      content: doc("ARIA_BODY"),
    }),
    borin: entry({
      id: "borin",
      name: "Borin",
      contextMode: "always",
      summary: "BORIN_SUM",
      content: doc("BORIN_BODY"),
    }),
    cael: entry({
      id: "cael",
      name: "Cael",
      contextMode: "suppress",
      summary: "CAEL_SUM",
      content: doc("CAEL_BODY"),
    }),
    dara: entry({
      id: "dara",
      name: "Dara",
      contextMode: "suppress",
      summary: "DARA_SUM",
      content: doc("DARA_BODY"),
    }),
    eli: entry({
      id: "eli",
      name: "Elivane",
      parentId: "dara",
      summary: "ELI_SUM",
      content: doc("ELI_BODY"),
    }),
    fenn: entry({
      id: "fenn",
      name: "Fenn",
      contextMode: "always",
      summary: "FENN_SUM",
    }),
    gale: entry({
      id: "gale",
      name: "Galevane",
      summary: "GALE_SUM",
      content: doc("GALE_BODY"),
    }),
    hana: entry({
      id: "hana",
      name: "Hanavane",
      summary: "HANA_SUM",
      content: doc("HANA_BODY"),
    }),
    ivor: entry({
      id: "ivor",
      name: "Ivorvane",
      summary: "IVOR_SUM",
      content: doc("IVOR_BODY"),
    }),
    calm: entry({
      id: "calm",
      name: "Calm",
      summary: "CALM_SUM",
      content: doc("CALM_BODY"),
    }),
    soft: entry({
      id: "soft",
      name: "Soft",
      summary: "SOFT_SUM",
      content: doc("SOFT_BODY"),
    }),
    lift: entry({
      id: "lift",
      name: "Lift",
      contextMode: "hidden",
      summary: "LIFT_SUM",
      content: doc("LIFT_BODY"),
    }),
  };
  /** The text that proves each entry reached the AI (a name only where the body never shows it). */
  const TOKEN: Record<keyof typeof ENTRIES, string> = {
    aria: "ARIA_SUM",
    borin: "BORIN_SUM",
    cael: "CAEL_SUM",
    eli: "ELI_SUM",
    gale: "Galevane",
    hana: "HANA_BODY",
    ivor: "POV of this scene: Ivorvane",
    calm: "CALM_SUM",
    soft: "SOFT_SUM",
    // the next two only carry a parent or a base-hidden state, not a Phase that hides them
    dara: "DARA_SUM",
    fenn: "FENN_SUM",
    lift: "LIFT_SUM",
  };
  /** Public at base, with a hidden Phase anchored at scene 2. */
  const PHASE_HIDDEN = [
    "aria",
    "borin",
    "cael",
    "eli",
    "gale",
    "hana",
    "ivor",
  ] as const;
  const PHASES: CodexEntryPhase[] = [
    ...PHASE_HIDDEN.map((id) =>
      phase({
        id: `p-${id}`,
        entryId: id,
        anchorNodeId: SCENE_2,
        label: `HIDDEN_PHASE_${id}`,
        summaryOverride: `HIDDEN_SUM_${id}`,
        contentOverride: doc(`HIDDEN_BODY_${id}`),
        contextModeOverride: "hidden",
      }),
    ),
    phase({
      id: "p-soft",
      entryId: "soft",
      anchorNodeId: SCENE_2,
      contextModeOverride: "suppress",
    }),
    phase({
      id: "p-lift",
      entryId: "lift",
      anchorNodeId: "scene-1",
      contextModeOverride: "mentioned",
    }),
  ];
  const RELATION = {
    id: "relation-1",
    projectId: "project-1",
    fromCodexId: "fenn",
    toCodexId: "gale",
    relationType: "ally",
    label: "ally",
    directionality: "directed" as const,
    inverseLabel: null,
    semanticKey: "project-1|fenn|gale|ally|ally|directed",
    version: 1,
    depthHint: null,
    sourceMapEdgeId: null,
    category: null,
    categorySource: null,
    createdAt: NOW,
    updatedAt: NOW,
  };

  async function collect(
    sceneId: string,
    options: {
      chronicle?: SceneContextSourceDeps["buildChronicleSnapshot"];
      loadMapBoardMarkdown?: SceneContextSourceDeps["loadMapBoardMarkdown"];
      sceneContentJson?: string;
      contextDetails?: PhaseDepsOptions["contextDetails"];
    } = {},
  ) {
    const entries = Object.values(ENTRIES);
    // The POV is read from the current scene's node, so the scenes that can be current name ivor.
    const currentNodes: TreeNodeData[] = [
      { ...sceneNode, povCharacterId: "ivor" },
      sceneTwo,
      noteNode,
      {
        ...sceneNode,
        id: "scene-archived",
        sortOrder: "a2",
        archivedAt: NOW,
        povCharacterId: "ivor",
      },
    ];
    const base = phaseDeps(PHASES, { contextDetails: options.contextDetails });
    const deps = {
      ...base,
      listTreeNodes: () => currentNodes,
      getTemporalResolution: () => ({
        sceneTimeIndex: buildSceneTimeIndex(currentNodes),
        resolutionMode: "reading" as const,
      }),
      listPinnedCodex: async () => [
        pinnedCodex(ENTRIES.cael),
        pinnedCodex(ENTRIES.dara, "manual", true),
      ],
      listCodexRelations: async () => [RELATION],
      ...(options.chronicle
        ? { buildChronicleSnapshot: options.chronicle }
        : {}),
      ...(options.loadMapBoardMarkdown
        ? { loadMapBoardMarkdown: options.loadMapBoardMarkdown }
        : {}),
    };
    const result = await collectSceneContext(
      request({
        sceneId,
        entries,
        sessionId: "session-1",
        sceneContent: "Aria appears with Calm, Soft and Lift.",
        activeTabId: "hana",
        chronicleEnabled: options.chronicle !== undefined,
        ...(options.sceneContentJson
          ? { sceneContentJson: options.sceneContentJson }
          : {}),
      }),
      deps,
    );
    const haystack = `${JSON.stringify(result.promptInput)}\n${
      buildSystemPrompt(result.promptInput).prompt
    }`;
    return {
      result,
      haystack,
      sceneTimeIndex: buildSceneTimeIndex(currentNodes),
    };
  }

  it("keeps every path public while the scene is in the reading order (the control: the Phase has not started)", async () => {
    const { haystack } = await collect("scene-1");
    for (const id of [...PHASE_HIDDEN, "calm", "soft", "lift"] as const) {
      expect(haystack, id).toContain(TOKEN[id]);
    }
  });

  it.each(["n-note", "no-such-scene", "scene-archived"])(
    "keeps the base visible across context paths when the scene is %s (N4)",
    async (sceneId) => {
      const { haystack } = await collect(sceneId);
      for (const id of PHASE_HIDDEN) {
        // Only the archived scene has a POV source node in this matrix.
        if (id !== "ivor" || sceneId === "scene-archived") {
          expect(haystack, id).toContain(TOKEN[id]);
        }
      }
      for (const marker of [
        "HIDDEN_PHASE_",
        "HIDDEN_SUM_",
        "HIDDEN_BODY_",
        "LIFT_SUM",
      ]) {
        expect(haystack).not.toContain(marker);
      }
    },
  );

  it.each(["n-note", "no-such-scene", "scene-archived"])(
    "keeps entries no Phase hides, a suppress-only Phase and a base-hidden entry the same when the scene is %s",
    async (sceneId) => {
      const { haystack } = await collect(sceneId);
      expect(haystack).toContain(TOKEN.calm);
      expect(haystack).toContain(TOKEN.soft);
      expect(haystack).toContain(TOKEN.dara);
      expect(haystack).not.toContain(TOKEN.lift);
    },
  );

  it("keeps public base names and eligible seeds in the chronicle snapshot input (N4)", async () => {
    const chronicle = vi.fn<SceneContextSourceDeps["buildChronicleSnapshot"]>(
      async () => undefined,
    );
    await collect("n-note", { chronicle });
    const input = chronicle.mock.calls[0]![0];
    const names = [...input.codexNames.keys()];
    expect(names).toEqual(
      expect.arrayContaining([...PHASE_HIDDEN, "calm", "soft"]),
    );
    expect(names).not.toContain("lift");
    expect(input.sceneCodexIds).toEqual(
      expect.arrayContaining(["aria", "calm", "soft"]),
    );
    expect(input.sceneCodexIds).not.toContain("lift");
    expect(input.mentionedCodexIds).not.toContain("lift");
  });

  it.each(["n-note", "no-such-scene", "scene-archived"])(
    "keeps a public base eligible for map references, detail references and semantic links when the scene is %s (N4)",
    async (sceneId) => {
      const loadMapBoardMarkdown = vi.fn<
        SceneContextSourceDeps["loadMapBoardMarkdown"]
      >(async () => undefined);
      const options = {
        loadMapBoardMarkdown,
        sceneContentJson: semanticDoc("The silver witch", "gale", "Old name"),
        contextDetails: [
          {
            entryId: "calm",
            definitionId: "friend",
            fieldName: "Friend",
            fieldType: "codex_reference",
            value: "borin",
          },
        ],
      };
      const { result, haystack } = await collect(sceneId, options);
      const mapIds = loadMapBoardMarkdown.mock.calls[0]![1].map(
        (entry) => entry.id,
      );
      expect(mapIds).toEqual(
        expect.arrayContaining(["borin", "gale", "calm", "soft"]),
      );
      expect(mapIds).not.toContain("cael");
      expect(mapIds).not.toContain("lift");
      expect(semanticLinksFrom(result).map((link) => link.entryId)).toEqual([
        "gale",
      ]);
      expect(haystack).toContain("Friend");
      expect(haystack).toContain("Borin");
    },
  );

  it.each(["n-note", "no-such-scene"])(
    "keeps the explicit pin eligible when the scene is %s (N4)",
    async (sceneId) => {
      const { result } = await collect(sceneId);
      expect(result.promptInput.pinnedCodexEntries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "cael", summary: "CAEL_SUM" }),
        ]),
      );
      expect(result.promptInput.contextDecisions ?? []).toEqual([]);
    },
  );

  it.each(["scene-1", "n-note", "no-such-scene", "scene-archived"])(
    "shows an entry that is public at base to the AI exactly when the agent tool's rule (decideCodexAiVisibility) does not hide it (scene %s)",
    async (sceneId) => {
      const { haystack, sceneTimeIndex } = await collect(sceneId);
      const decision = decideCodexAiVisibility({
        entries: Object.values(ENTRIES),
        phases: PHASES,
        sceneId,
        sceneTimeIndex,
        resolutionMode: { kind: "resolved", mode: "reading" },
      });
      // Base-public entries only: the tool also hides base-hidden and unknown modes (lift is not compared).
      for (const id of [...PHASE_HIDDEN, "calm", "soft"] as const) {
        // The POV name is read from the current scene's node; a note or a missing id has none.
        if (id === "ivor" && ["n-note", "no-such-scene"].includes(sceneId)) {
          continue;
        }
        expect(haystack.includes(TOKEN[id]), id).toBe(!decision.hidden.has(id));
      }
    },
  );
});

describe("collectSceneContext with orphaned hidden Phases (DR-MP4-46)", () => {
  it("keeps public bases eligible for always, mention and explicit pin when hidden Phases are orphaned (N5)", async () => {
    const entries = [
      entry({
        id: "dangling",
        name: "Dangling",
        contextMode: "always",
        summary: "DANGLING_SUM",
      }),
      entry({
        id: "nullanc",
        name: "Nullanc",
        contextMode: "always",
        summary: "NULLANC_SUM",
      }),
      entry({ id: "mentioned", name: "Mentionvane", summary: "MENTIONED_SUM" }),
      entry({ id: "pinned", name: "Pinnedvane", summary: "PINNED_SUM" }),
    ];
    const phases = [
      phase({
        id: "p-dangling",
        entryId: "dangling",
        anchorNodeId: "deleted-scene",
        summaryOverride: "ORPHAN_HIDDEN_SUM",
        contentOverride: doc("ORPHAN_HIDDEN_BODY"),
        contextModeOverride: "hidden",
      }),
      phase({
        id: "p-nullanc",
        entryId: "nullanc",
        anchorNodeId: null,
        summaryOverride: "ORPHAN_HIDDEN_SUM",
        contentOverride: doc("ORPHAN_HIDDEN_BODY"),
        contextModeOverride: "hidden",
      }),
      phase({
        id: "p-mentioned",
        entryId: "mentioned",
        anchorNodeId: null,
        summaryOverride: "ORPHAN_HIDDEN_SUM",
        contentOverride: doc("ORPHAN_HIDDEN_BODY"),
        contextModeOverride: "hidden",
      }),
      phase({
        id: "p-pinned",
        entryId: "pinned",
        anchorNodeId: "deleted-scene",
        summaryOverride: "ORPHAN_HIDDEN_SUM",
        contentOverride: doc("ORPHAN_HIDDEN_BODY"),
        contextModeOverride: "hidden",
      }),
    ];
    const result = await collectSceneContext(
      request({
        sceneId: "scene-1",
        entries,
        sessionId: "session-1",
        sceneContent: "Mentionvane walks in.",
        mentionedCodexIds: ["mentioned"],
        inputPinnedEntryIds: ["pinned"],
      }),
      phaseDeps(phases),
    );
    const haystack = `${JSON.stringify(result.promptInput)}\n${
      buildSystemPrompt(result.promptInput).prompt
    }`;
    for (const token of [
      "DANGLING_SUM",
      "NULLANC_SUM",
      "MENTIONED_SUM",
      "PINNED_SUM",
    ]) {
      expect(haystack, token).toContain(token);
    }
    for (const body of ["ORPHAN_HIDDEN_SUM", "ORPHAN_HIDDEN_BODY"]) {
      expect(haystack, body).not.toContain(body);
    }
  });

  it("leaves an entry whose hiding Phase has a placeable anchor as before (the Phase has not started)", async () => {
    const result = await collectSceneContext(
      request({
        sceneId: "scene-1",
        entries: [
          entry({
            id: "ok",
            name: "Okvane",
            contextMode: "always",
            summary: "OK_SUM",
          }),
        ],
        sessionId: "session-1",
      }),
      createSceneContextSourceDeps({
        ...phaseDeps([
          phase({
            id: "p-ok",
            entryId: "ok",
            anchorNodeId: "scene-2",
            contextModeOverride: "hidden",
          }),
        ]),
        getTemporalResolution: () => ({
          sceneTimeIndex: buildSceneTimeIndex([
            sceneNode,
            { ...sceneNode, id: "scene-2", sortOrder: "a1" },
          ]),
          resolutionMode: "reading" as const,
        }),
      }),
    );
    const haystack = `${JSON.stringify(result.promptInput)}\n${
      buildSystemPrompt(result.promptInput).prompt
    }`;
    expect(haystack).toContain("OK_SUM");
  });
});
