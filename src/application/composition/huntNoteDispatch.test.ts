// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import type { SQL } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { excludedHtml, htmlMention } from "@/lib/__fixtures__/sceneBodies";
import i18next from "@/lib/i18n";
import { ensureTokenizer } from "@/features/chat/contextBuilder";
import { codexPhaseRead } from "@/features/chat/context/sources/codexPhaseRead.testSupport";
import type { CodexEntryPhase } from "@/features/codex/phaseApi";
import {
  prepareChatContext,
  registerChatContextPreparation,
  type ChatContextPreparationInput,
} from "@/application/chat/chatContextPreparation";
import {
  sendChatMessageStream,
  sendAgentMessage,
} from "@/features/chat/chatApi";
import {
  beginAiAuditExecution,
  cancelAiAuditExecution,
  markAiAuditDispatched,
} from "@/features/ai-audit/api";
import { beginNoteExclusion } from "@/features/editor/inlineAi/inlineAiPhaseBody";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { useTreeStore } from "@/features/tree/treeStore";
import { usePlotThreadStore } from "@/features/plot-threads/plotThreadStore";
import { getSceneForeshadowContext } from "@/features/foreshadow/api";
import {
  listNodes,
  loadSceneContent,
  loadSceneContents,
} from "@/features/tree/api";
import { useTabStore } from "@/features/editor/tabStore";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useCodexStore } from "@/features/codex/codexStore";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { persistSceneBody } from "@/features/editor/persistSceneBody";
import { chatContextPreparationComposition as chat } from "./chatContextPreparationComposition";

const restorePreparation = registerChatContextPreparation(chat);

const projectId = "fixture";
const old = "NOTE_OLD_PRIVATE_819";
const fresh = "NOTE_REPLACEMENT_572";
const doc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
const scene = makeNodeData({ id: "scene", nodeType: "scene", projectId });
function note(mode: string) {
  return makeNodeData({
    id: "note",
    title: "控え",
    projectId,
    nodeType: "note",
    contextMode: mode,
    content: doc(old),
  });
}
let saved = note("hidden");
vi.mock("@/features/tree/api", async (original) => ({
  ...(await original()),
  getNode: async (id: string) => (id === "note" ? saved : scene),
  listNodes: vi.fn(async () =>
    [scene, saved].map(({ content: _, ...row }) => row),
  ),
  listNoteContents: async () => new Map([["note", saved.content]]),
  loadSceneContent: vi.fn(async (id: string) =>
    id === "note" ? saved.content : doc("場面の文章"),
  ),
  loadSceneContents: vi.fn(async () => new Map([["note", saved.content]])),
  updateNode: async (_id: string, patch: object) =>
    (saved = { ...saved, ...patch }),
}));
vi.mock("@/features/editor/sceneBodyBundleApi", () => ({
  saveSceneBodyBundle: async (payload: {
    contentJson: string;
    updatedAt: string;
  }) => {
    saved = { ...saved, content: payload.contentJson };
    return {
      contentVersion: 2,
      contentUpdatedAt: payload.updatedAt,
      dbTransactionCount: 1,
      foreshadowRows: [],
    };
  },
}));
vi.mock("@/features/timelapse/bodyWriteMode", async (original) => ({
  ...(await original()),
  runOrdinaryTimelapseBodyReplacement: async (
    _: unknown,
    c: { commit: () => Promise<unknown> },
  ) => c.commit(),
}));
vi.mock("@/lib/editorAnalysisScheduler", async (original) => ({
  ...(await original()),
  scheduleEditorAnalysisTask: vi.fn(),
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleSceneIndex: vi.fn(),
}));
vi.mock("@/features/project/contextAtoms", async (original) => ({
  ...(await original()),
  fetchProjectContext: async () => ({ title: "作品", language: "ja" }),
}));
const summary = "CODEX_ONLY_647";
function person(contextMode: string) {
  return {
    id: "person",
    name: "リノカ",
    projectId,
    type: "character",
    parentId: null as string | null,
    aliases: null,
    excludedAliases: null,
    summary,
    content: doc("公開設定の対照"),
    tagsCache: null,
    contextMode,
    childrenBudget: "compact",
    sourceChatMessageId: null,
    version: 7,
    createdAt: "",
    updatedAt: "",
  };
}
let people: ReturnType<typeof person>[] = [];
let phases: CodexEntryPhase[] = [];
vi.mock("sonner", () => ({ toast: { warning: vi.fn() } }));
vi.mock("@/features/chat/chatApi", async (original) => ({
  ...(await original()),
  getSessionForProject: async () => ({ id: "session" }),
  listPinnedCodexEntries: async () => [
    { id: "person", pinSource: "manual", withChildren: true },
  ],
  listPinnedSnippetEntries: async () => [],
  listPinnedStickyEntries: async () => [],
  listSummaries: async () => [],
}));
let relations: {
  fromCodexId: string;
  toCodexId: string;
  relationType: string;
}[] = [];
vi.mock("@/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({
        // id を指定した読み取りでは、実際の DB と同じく、ほかの項目を返さない。
        where: async (condition: SQL) => {
          const { params } = new SQLiteSyncDialect().sqlToQuery(condition);
          const ids = params.filter((param) => param !== projectId);
          return ids.length
            ? people.filter(({ id }) => ids.includes(id))
            : people;
        },
      }),
    }),
  },
}));
vi.mock("@/features/ai-context/sendExclusion", { spy: true });
import { checkSendExclusions } from "@/features/ai-context/sendExclusion";
vi.mock("@/features/codex/api", async (original) => ({
  ...(await original<typeof import("@/features/codex/api")>()),
  listCodexContextMetadata: async () => people,
  listCodexContextSnapshot: async () => ({ entries: people, phases }),
  listCodexEntriesForContextByIds: async (_projectId: string, ids: string[]) =>
    people.filter((p) => ids.includes(p.id)),
  updateCodexEntry: async (_projectId: string, id: string, patch: object) => {
    people = people.map((p) =>
      p.id === id ? { ...p, ...patch, version: p.version + 1 } : p,
    );
    return {
      ...people[0],
      __writeReceipt: {
        undoJournalId: "fixture",
        maintenanceTransactionId: "tx",
      },
    };
  },
}));
vi.mock("@/features/codex/phaseApi", async (original) => ({
  ...(await original()),
  listPhasesByEntryIds: async (ids: string[]) =>
    phases.filter(({ entryId }) => ids.includes(entryId)),
  listDetailOverridesByPhaseIds: async () => [],
}));
vi.mock("@/features/codex/detailApi", async (original) => ({
  ...(await original()),
  listRawDetailValuesByEntryIds: async () => [],
  listContextDetailsByEntryIds: async () => [],
}));
vi.mock("@/features/codex/rustMatcher", async (original) => ({
  ...(await original()),
  findMentionedEntriesAsync: async (text: string, rows: { name: string }[]) =>
    rows.filter((r) => text.includes(r.name)),
}));
vi.mock("@/features/codex/codexRelationApi", async (original) => ({
  ...(await original()),
  listCodexRelations: async () => relations,
}));
vi.mock("@/features/labels/labelApi", async (original) => ({
  ...(await original()),
  listNodeLabels: async () => [],
}));
vi.mock("@/features/foreshadow/api", async (original) => ({
  ...(await original()),
  getSceneForeshadowContext: vi.fn(async () => ({ setups: [], payoffs: [] })),
  listOpenForeshadowsForContext: async () => [],
}));
vi.mock("@/features/chronicle/api", async (original) => ({
  ...(await original()),
  getProjectCalendar: async () => null,
  listEvents: async () => [],
  listEventParticipantsForProject: async () => [],
  listEventRelations: async () => [],
  listSceneEventsForProject: async () => [],
}));
vi.mock("@/features/chat/semanticRecall", async (original) => ({
  ...(await original()),
  fetchSemanticRecall: async () => [],
}));

vi.mock("@/features/chat/chatRecall", async (original) => ({
  ...(await original()),
  fetchChatRecall: async () => [],
}));
vi.mock("@/features/ai-audit/api", () => ({
  snapshotAiAuditWorkspacePath: () => "fixture.gdx",
  beginAiAuditExecution: vi.fn(async (args) => ({
    ...args,
    executionId: args.executionId ?? crypto.randomUUID(),
    startedAt: 1,
  })),
  markAiAuditDispatched: vi.fn(),
  recordAiAuditPartials: vi.fn(),
  completeAiAuditExecution: vi.fn(),
  cancelAiAuditExecution: vi.fn(),
  failAiAuditExecution: vi.fn(),
}));
const sent: {
  command: string;
  mode: string | null | undefined;
  text: string;
  cacheSegments?: string[] | null;
  executionId: string;
}[] = [];
beforeAll(async () => {
  const wasm = readFileSync("node_modules/tiktoken/lite/tiktoken_bg.wasm");
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(new Uint8Array(wasm), {
        headers: { "Content-Type": "application/wasm" },
      }),
  );
  vi.spyOn(WebAssembly, "instantiateStreaming").mockImplementation(
    async (source, imports) =>
      WebAssembly.instantiate(await (await source).arrayBuffer(), imports),
  );
  await ensureTokenizer();
  useAiSettingsStore.setState({
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "openrouter",
      model: "gpt-5.6",
    },
  });
  const listeners = new Map<string, (payload: unknown) => void>();
  vi.stubGlobal("grimodex", {
    shell: "electron",
    listen(event: string, handler: (payload: unknown) => void) {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    },
    async invoke(
      command: string,
      args: {
        streamId: string;
        auditContext: { executionId: string };
        messages: { content: string }[];
        systemCacheSegments?: string[];
        systemVolatileTail?: string;
      },
    ) {
      if (
        command === "send_chat_message_stream" ||
        command === "send_agent_message"
      ) {
        const text = [
          ...args.messages.map((m) => m.content),
          ...(args.systemCacheSegments ?? []),
          args.systemVolatileTail,
        ].join("\n");
        sent.push({
          command,
          mode: saved.contextMode,
          text,
          cacheSegments: args.systemCacheSegments,
          executionId: args.auditContext.executionId,
        });
        if (command === "send_chat_message_stream")
          listeners.get("chat:stream-error")?.({
            streamId: args.streamId,
            message: "fixture-stop",
          });
      }
      return { ok: true, value: { blocks: [] } };
    },
  });
});
afterAll(() => {
  restorePreparation();
  publishCurrentProjectId(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function load(mode: string) {
  saved = note(mode);
  useTreeStore.setState({ projectId, nodes: [scene, { ...saved }] });
  usePhaseStore.getState().recomputeSceneOrder([scene]);
}
beforeEach(() => {
  vi.clearAllMocks();
  sent.length = 0;
  usePlotThreadStore.setState({ threads: [], links: [] });
  useTabStore.setState({ tabs: [], activeTabId: null, activeGroupIndex: 0 });
  publishCurrentProjectId(projectId);
  people = [];
  phases = [];
  relations = [];
  useCodexStore.setState({ entries: [], completionTargets: [] });
  load("hidden");
});
function request(id = "scene"): ChatContextPreparationInput {
  return {
    requestId: "test",
    purpose: "send",
    privacy: "private",
    projectId,
    activeProjectId: projectId,
    sessionId: null,
    effectiveSceneId: id,
    activeSceneId: id,
    chatScope: "scene",
    scopeAnchorId: null,
    threadFocus: null,
    mode: "chat",
    agentToolsAvailable: false,
    route: null,
    budget: { contextWindow: 16384, deliveryMode: "cache" },
    messages: [],
    outgoingUserMessage: "続きを考えて",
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
  };
}
async function dispatch(
  input: ChatContextPreparationInput,
  snapshot?: ReturnType<NonNullable<typeof chat.capture>>,
  beforeSend?: () => void,
) {
  const p = await prepareChatContext(input, snapshot);
  beforeSend?.();
  const messages = [
    { role: "system" as const, content: p.prompt },
    { role: "user" as const, content: input.outgoingUserMessage },
  ];
  if (input.mode === "agent") {
    await sendAgentMessage(
      messages,
      [],
      {
        projectId,
        operationId: "agent",
        pathId: "chat_agent_main",
        sendSources: p.sendSources,
      },
      undefined,
      p.cacheSegments,
      null,
      null,
      p.volatileTail,
    );
  } else {
    await sendChatMessageStream(
      messages,
      undefined,
      {
        onTextDelta: vi.fn(),
        onThinkingDelta: vi.fn(),
        onDone: vi.fn(),
        onError: vi.fn(),
      },
      {
        projectId,
        operationId: "chat",
        pathId: "chat_stream_non_agent",
        sendSources: p.sendSources,
      },
      p.cacheSegments,
      null,
      p.volatileTail,
    );
  }
  return p;
}
async function text(...args: Parameters<typeof dispatch>) {
  await dispatch(...args);
  expect(sent).toHaveLength(1);
  return sent[0].text;
}
async function expectRebuilt(marker: string) {
  const starts = vi.mocked(beginAiAuditExecution).mock;
  expect(starts.calls).toHaveLength(2);
  const [first, last] = await Promise.all(
    starts.results.map(({ value }) => value),
  );
  expect(first.executionId).not.toBe(last.executionId);
  expect(cancelAiAuditExecution).toHaveBeenCalledExactlyOnceWith(
    first,
    expect.objectContaining({
      metadata: expect.objectContaining({ providerDispatched: false }),
    }),
  );
  expect(
    vi.mocked(cancelAiAuditExecution).mock.invocationCallOrder[0],
  ).toBeLessThan(starts.invocationCallOrder[1]);
  expect(sent[0].executionId).toBe(last.executionId);
  expect(JSON.stringify(starts.calls[0][0].request)).toContain(marker);
  expect(JSON.stringify(starts.calls[1][0].request)).not.toContain(marker);
}
it("送信準備より前から除外中の Codex は初回送信に含めない", async () => {
  people = [person("hidden")];
  useCodexStore.setState({
    entries: people as never,
    completionTargets: people,
  });
  expect(
    await text({ ...request(), inputPinnedEntryIds: ["person"] }),
  ).not.toContain(summary);
});
for (const mode of ["chat", "agent"] as const) {
  it(`${mode}: 除外しない場合も監査前と送出前に同じ照合を通る`, async () => {
    load("always");
    people = [person("always")];
    useCodexStore.setState({
      entries: people as never,
      completionTargets: people,
    });
    const prepared = await dispatch({ ...request(), mode });
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain(prepared.prompt);
    expect(sent[0].cacheSegments).toEqual(prepared.cacheSegments ?? null);
    expect(sent[0].text).toContain(summary);
    expect(sent[0].text).toContain(old);
    expect(toast.warning).not.toHaveBeenCalled();
    expect(checkSendExclusions).toHaveBeenCalledTimes(2);
    const [first, last] =
      vi.mocked(checkSendExclusions).mock.invocationCallOrder;
    expect(first).toBeLessThan(
      vi.mocked(beginAiAuditExecution).mock.invocationCallOrder[0],
    );
    expect(last).toBeGreaterThan(
      vi.mocked(markAiAuditDispatched).mock.invocationCallOrder[0],
    );
  });
  it(`${mode}: 監査の待ちで AI から除外した Codex の概要を初回送信に残さない`, async () => {
    people = [person("always")];
    useCodexStore.setState({
      entries: people as never,
      completionTargets: people,
    });
    vi.mocked(markAiAuditDispatched).mockImplementationOnce(async () => {
      await useCodexStore
        .getState()
        .update("person", { contextMode: "hidden" }, { baseVersion: 7 });
    });
    const result = await text({
      ...request(),
      mode,
      agentToolsAvailable: mode === "agent",
    });
    expect(people[0].contextMode).toBe("hidden");
    expect(useCodexStore.getState().completionTargets[0].contextMode).toBe(
      "hidden",
    );
    expect(result).not.toContain(summary);
    await expectRebuilt(summary);
  });
  it(`${mode}: 監査の待ちで AI から除外したノートを初回送信に残さない`, async () => {
    load("always");
    vi.mocked(markAiAuditDispatched).mockImplementationOnce(async () => {
      const finish = beginNoteExclusion("note");
      try {
        await useTreeStore
          .getState()
          .patchNode("note", { contextMode: "hidden" });
      } finally {
        finish();
      }
    });
    const result = await text({
      ...request(),
      mode,
      agentToolsAvailable: mode === "agent",
    });
    expect(sent[0].mode).toBe("hidden");
    expect(useTreeStore.getState().nodes[1].contextMode).toBe("hidden");
    expect(result).not.toContain(old);
    await expectRebuilt(old);
  });
  it(`${mode}: 作り直した要求でも除外が変われば送らずに止まる`, async () => {
    load("always");
    people = [person("always")];
    useCodexStore.setState({
      entries: people as never,
      completionTargets: people,
    });
    vi.mocked(markAiAuditDispatched)
      .mockImplementationOnce(async () => {
        saved = note("hidden");
      })
      .mockImplementationOnce(async () => {
        people = [person("hidden")];
      });
    await expect(dispatch({ ...request(), mode })).rejects.toMatchObject({
      aiVisibilityUnconfirmed: true,
    });
    expect(sent).toHaveLength(0);
    expect(beginAiAuditExecution).toHaveBeenCalledTimes(2);
    expect(cancelAiAuditExecution).toHaveBeenCalledTimes(2);
    const second = JSON.stringify(
      vi.mocked(beginAiAuditExecution).mock.calls[1][0].request,
    );
    expect(second).not.toContain(old);
    expect(second).toContain(summary);
    expect(toast.warning).not.toHaveBeenCalled();
  });
}
it("準備後と監査中の除外を合わせ、最後の照合後に一度だけ知らせる", async () => {
  load("always");
  people = [person("always")];
  vi.mocked(markAiAuditDispatched).mockImplementationOnce(async () => {
    people = [person("hidden")];
  });
  const result = await text(request(), undefined, () => {
    saved = note("hidden");
  });
  expect(result).not.toContain(old);
  expect(result).not.toContain(summary);
  await expectRebuilt(summary);
  expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
    i18next.t("chat.context.decisionSummary", { count: 2 }),
    { description: i18next.t("chat.context.decisionExcluded") },
  );
  expect(vi.mocked(toast.warning).mock.invocationCallOrder[0]).toBeGreaterThan(
    vi.mocked(checkSendExclusions).mock.invocationCallOrder.at(-1)!,
  );
});

it("照合でノート一覧を読めなければノートを外し、送信時に知らせる", async () => {
  load("always");
  const prepared = await dispatch(request(), undefined, () => {
    vi.mocked(listNodes).mockRejectedValueOnce(new Error("read failed"));
  });
  expect(prepared.prompt).toContain(old);
  expect(sent).toHaveLength(1);
  expect(sent[0].text).not.toContain(old);
  expect(toast.warning).toHaveBeenCalledOnce();
});

it("取消の追記中に別の項目が除外されたら次の要求を作らない", async () => {
  load("always");
  people = [person("always")];
  useCodexStore.setState({
    entries: people as never,
    completionTargets: people,
  });
  vi.mocked(markAiAuditDispatched).mockImplementationOnce(async () => {
    saved = note("hidden");
  });
  vi.mocked(cancelAiAuditExecution).mockImplementationOnce(async () => {
    people = [person("hidden")];
  });
  await expect(dispatch(request())).rejects.toMatchObject({
    aiVisibilityUnconfirmed: true,
  });
  expect(sent).toHaveLength(0);
  expect(beginAiAuditExecution).toHaveBeenCalledOnce();
});

it("取消の追記が失敗したら次の要求を作らない", async () => {
  load("always");
  vi.mocked(markAiAuditDispatched).mockImplementationOnce(async () => {
    saved = note("hidden");
  });
  vi.mocked(cancelAiAuditExecution).mockRejectedValueOnce(
    new Error("cancel failed"),
  );
  await expect(dispatch(request())).rejects.toThrow("cancel failed");
  expect(sent).toHaveLength(0);
  expect(beginAiAuditExecution).toHaveBeenCalledOnce();
});

it("親に付けた子の名前も ID で照合し、その子だけ外す", async () => {
  const child = {
    ...person("mentioned"),
    id: "child",
    parentId: "person",
    name: "子の名前",
    summary: "CHILD_SUMMARY",
  };
  people = [person("always"), child];
  useCodexStore.setState({
    entries: people as never,
    completionTargets: people,
  });
  vi.mocked(markAiAuditDispatched).mockImplementationOnce(async () => {
    people = [people[0], { ...child, contextMode: "hidden" }];
  });
  const result = await text(request());
  expect(result).toContain(summary);
  expect(result).not.toContain(child.name);
  await expectRebuilt(child.name);
});

it("予定ビートにだけ出る視点を監査中に除外したら、指示は残して名前を外す", async () => {
  people = [person("mentioned")];
  useCodexStore.setState({
    entries: people as never,
    completionTargets: people,
  });
  vi.mocked(loadSceneContent).mockResolvedValueOnce(
    JSON.stringify({
      type: "doc",
      content: [
        {
          type: "sceneBeat",
          attrs: { id: "b1", beatType: "free", pov: "person" },
          content: [{ type: "text", text: "港へ戻る" }],
        },
      ],
    }),
  );
  vi.mocked(markAiAuditDispatched).mockImplementationOnce(async () => {
    people = [person("hidden")];
  });
  const result = await text(request());
  expect(result).toContain("港へ戻る");
  expect(result).not.toContain(people[0].name);
  await expectRebuilt(people[0].name);
});

const codexRequest = (): ChatContextPreparationInput => ({
  ...request(),
  effectiveSceneId: null,
  chatScope: "codex",
  scopeAnchorId: "person",
});

const mentionBody = (text: string, prefix = "") =>
  JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: prefix },
          { type: "mention", attrs: { id: "person", label: "保存した旧名" } },
          { type: "text", text },
        ],
      },
    ],
  });

const bodySources = [
  "今の場面",
  "常時のノート",
  "選んだノート",
  "開いたノート",
  "指定場面",
  "場面なしの指定場面",
  "場面なしのノート",
  "章の集約",
  "作品の集約",
];
it.each(
  bodySources.flatMap((source) => [
    [source, "doc"],
    [source, "HTML"],
  ]),
)(
  "本文の言及：%s（%s）で準備した後に除外した名前を system 全体と設定欄から外す",
  async (source, format) => {
    const closed = { ...person("hidden"), id: "closed", name: "隠した名前" };
    people = [person("always"), closed];
    const content =
      format === "HTML"
        ? `<p>${excludedHtml}${htmlMention("person")}が出航する。</p>`
        : mentionBody("が出航する。");
    const folder = makeNodeData({
      id: "folder",
      projectId,
      nodeType: "folder",
    });
    const other = makeNodeData({
      id: "other",
      projectId,
      nodeType: "scene",
      parentId: folder.id,
    });
    const input = request(source === "開いたノート" ? "note" : "scene");
    if (source.includes("ノート")) {
      saved = {
        ...note(source === "常時のノート" ? "always" : "mentioned"),
        content,
      };
      if (source !== "常時のノート" && source !== "開いたノート")
        input.mentionedSceneIds = ["note"];
    } else if (source === "今の場面") {
      vi.mocked(loadSceneContent).mockResolvedValueOnce(content);
    } else {
      vi.mocked(loadSceneContents).mockResolvedValueOnce(
        new Map([[other.id, content]]),
      );
      if (source.includes("指定場面")) input.mentionedSceneIds = [other.id];
    }
    if (source.startsWith("場面なし") || source.includes("集約")) {
      input.effectiveSceneId = null;
      input.chatScope = source === "章の集約" ? "folder" : "project";
      input.scopeAnchorId = input.chatScope === "folder" ? folder.id : null;
      input.includeBodies = source.includes("集約");
    }
    useTreeStore.setState({ nodes: [folder, scene, other, saved] });
    const prepared = await dispatch(input, undefined, () => {
      people = [person("hidden")];
      saved = { ...saved, content: doc(fresh) };
    });
    expect(prepared.prompt).toContain("@リノカが出航する。");
    expect(prepared.prompt).not.toMatch(
      /保存した旧名|隠した名前|closed|deleted|foreign|data-id/,
    );
    expect(prepared.sendSources?.codexIds).toEqual(["person"]);
    expect(prepared.prompt).toContain(summary);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("が出航する。");
    expect(sent[0].text).not.toMatch(
      /リノカ|保存した旧名|CODEX_ONLY|NOTE_REPLACEMENT/,
    );
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
      i18next.t("chat.context.decisionSummary", { count: 1 }),
      expect.anything(),
    );
  },
);

it("本文の言及：設定欄のない名前も照合し、同じ表記の手入力と別の項目は残す", async () => {
  const friend = { ...person("suppress"), id: "friend", name: "仲間" };
  people = [person("suppress"), friend];
  const content = JSON.parse(mentionBody("が出航する。", "手入力@リノカ／"));
  content.content[0].content.push({ type: "mention", attrs: { id: "friend" } });
  vi.mocked(loadSceneContent).mockResolvedValueOnce(JSON.stringify(content));
  const prepared = await dispatch(request(), undefined, () => {
    people = [person("hidden"), { ...friend, name: "変更後の名前" }];
  });
  expect(prepared.prompt).toContain("手入力@リノカ／@リノカが出航する。@仲間");
  expect(sent[0].text).toContain("手入力@リノカ／が出航する。@仲間");
  expect(sent[0].text).not.toMatch(/／@リノカ|変更後の名前/);
  expect(loadSceneContent).toHaveBeenCalledOnce();
});

it("本文の言及：手動のみへの変更では設定欄だけを消し、1 件として知らせる", async () => {
  people = [person("always")];
  vi.mocked(loadSceneContent).mockResolvedValueOnce(mentionBody("の航路"));
  const prepared = await dispatch(request(), undefined, () => {
    people = [person("suppress")];
  });
  expect(prepared.prompt).toContain(summary);
  expect(sent[0].text).not.toContain(summary);
  expect(sent[0].text).toContain("@リノカの航路");
  expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
    i18next.t("chat.context.decisionSummary", { count: 1 }),
    expect.anything(),
  );
});

it.each(["mentioned", "suppress"])(
  "本文の言及：本文だけの %s が手動のみなら組み直しも知らせもない",
  async (mode) => {
    people = [person(mode)];
    saved = { ...note("always"), content: mentionBody("の航路") };
    useTreeStore.setState({ nodes: [scene, saved] });
    useCodexStore.setState({ completionTargets: people });
    vi.mocked(markAiAuditDispatched).mockImplementationOnce(async () => {
      people = [person("suppress")];
      useCodexStore.setState({ completionTargets: people });
    });
    const prepared = await dispatch(request());
    expect(prepared.sendSources?.codexIds).toContain("person");
    expect(prepared.prompt).not.toContain(summary);
    expect(sent[0].text).toContain("@リノカの航路");
    expect(beginAiAuditExecution).toHaveBeenCalledOnce();
    expect(cancelAiAuditExecution).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  },
);

it("本文の言及：手動のみで組み直した後に除外へ変われば、名前も消して送る", async () => {
  people = [person("always")];
  vi.mocked(loadSceneContent).mockResolvedValueOnce(mentionBody("の航路"));
  vi.mocked(markAiAuditDispatched).mockImplementationOnce(async () => {
    people = [person("hidden")];
  });
  await dispatch(request(), undefined, () => {
    people = [person("suppress")];
  });
  expect(sent).toHaveLength(1);
  expect(sent[0].text).toContain("の航路");
  expect(sent[0].text).not.toMatch(/リノカ|CODEX_ONLY/);
  expect(beginAiAuditExecution).toHaveBeenCalledTimes(2);
  expect(cancelAiAuditExecution).toHaveBeenCalledOnce();
  expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
    i18next.t("chat.context.decisionSummary", { count: 1 }),
    expect.anything(),
  );
});

it("本文の言及：別の項目への言及があっても、監査の前と途中の除外を合わせて送る", async () => {
  load("always");
  const friend = { ...person("suppress"), id: "friend", name: "仲間" };
  people = [person("always"), friend];
  vi.mocked(loadSceneContent).mockResolvedValueOnce(
    mentionBody("と歩く。").replace('"person"', '"friend"'),
  );
  vi.mocked(markAiAuditDispatched).mockImplementationOnce(async () => {
    people = [person("hidden"), friend];
  });
  await dispatch(request(), undefined, () => {
    saved = note("hidden");
  });
  expect(sent).toHaveLength(1);
  expect(sent[0].text).toContain("@仲間と歩く。");
  expect(sent[0].text).not.toMatch(/リノカ|CODEX_ONLY/);
  expect(sent[0].text).not.toContain(old);
});

it.each(["場面の会話", "項目の会話"])(
  "本文の言及：本文の見出しと同じ行が指定場面にあっても、予算で残った名前を照合する（%s）",
  async (kind) => {
    const focus = { ...person("mentioned"), id: "focus", name: "主題" };
    people = [focus, person("suppress")];
    const other = makeNodeData({ id: "other", nodeType: "scene", projectId });
    useTreeStore.setState({ nodes: [scene, other] });
    const body = JSON.parse(mentionBody("が前置き。"));
    for (const text of ["### シーン本文", "海へ出た。".repeat(3000)])
      body.content.push({
        type: "paragraph",
        content: [{ type: "text", text }],
      });
    vi.mocked(loadSceneContents).mockResolvedValueOnce(
      new Map([[other.id, JSON.stringify(body)]]),
    );
    const prepared = await dispatch(
      {
        ...(kind === "項目の会話" ? codexRequest() : request()),
        ...(kind === "項目の会話" && { scopeAnchorId: focus.id }),
        includeBodies: false,
        mentionedSceneIds: [other.id],
        budget: { contextWindow: 4096, deliveryMode: "cache" },
      },
      undefined,
      () => {
        people = [focus, person("hidden")];
      },
    );
    expect(prepared.prompt).toContain("@リノカが前置き。");
    expect(prepared.sendSources?.codexIds).toContain("person");
    expect(sent[0].text).toContain("が前置き。");
    expect(sent[0].text).not.toContain("リノカ");
  },
);

it.each([16384, 4096])(
  "本文の言及：糸の主題の本文も照合し、除外した名前を消す（窓 %i）",
  async (contextWindow) => {
    people = [person("suppress")];
    usePlotThreadStore.setState({
      threads: [{ id: "thread", projectId, title: "糸" }] as never,
      links: [
        { id: "link", threadId: "thread", sceneId: scene.id, nodeId: scene.id },
      ] as never,
    });
    const tail = contextWindow === 4096 ? "海へ出た。".repeat(3000) : "";
    vi.mocked(loadSceneContents).mockResolvedValueOnce(
      new Map([[scene.id, mentionBody("が糸の主題。" + tail)]]),
    );
    const prepared = await dispatch(
      {
        ...request(),
        effectiveSceneId: null,
        chatScope: "project",
        threadFocus: { threadId: "thread", title: "糸" } as never,
        budget: { contextWindow, deliveryMode: "cache" },
      },
      undefined,
      () => {
        people = [person("hidden")];
      },
    );
    expect(prepared.prompt).toContain("@リノカが糸の主題。");
    expect(prepared.sendSources?.codexIds).toEqual(["person"]);
    // 組み直しでも、準備した範囲より後の本文は足さない。
    const [kept] = sent[0].text.match(/が糸の主題。(海へ出た。)*/)!;
    expect(prepared.prompt).toContain(`@リノカ${kept}`);
    expect(sent[0].text).not.toContain("リノカ");
  },
);

it("本文の言及：開いている常時のノートは、場面の欄とノートの欄の両方から名前を消す", async () => {
  people = [person("suppress")];
  saved = { ...note("always"), content: mentionBody("が出航する。") };
  useTreeStore.setState({ nodes: [scene, saved] });
  const prepared = await dispatch(request("note"), undefined, () => {
    people = [person("hidden")];
  });
  const count = (text: string, part: string) => text.split(part).length - 1;
  expect(count(prepared.prompt, "@リノカが出航する。")).toBe(2);
  expect(sent[0].text).toContain("が出航する。");
  expect(sent[0].text).not.toContain("リノカ");
});

it("本文の言及：最初の監査中に手動のみ、次の監査中に除外へ移ったら再送しない", async () => {
  people = [person("always")];
  vi.mocked(loadSceneContent).mockResolvedValueOnce(mentionBody("の航路"));
  vi.mocked(markAiAuditDispatched)
    .mockImplementationOnce(async () => {
      people = [person("suppress")];
    })
    .mockImplementationOnce(async () => {
      people = [person("hidden")];
    });
  await expect(dispatch(request())).rejects.toMatchObject({
    aiVisibilityUnconfirmed: true,
  });
  expect(sent).toHaveLength(0);
  expect(beginAiAuditExecution).toHaveBeenCalledTimes(2);
  expect(cancelAiAuditExecution).toHaveBeenCalledTimes(2);
  expect(toast.warning).not.toHaveBeenCalled();
});

it.each(["公開のまま", "基本を除外", "最新だけ除外"])(
  "本文の言及：項目の会話でも今の場面の公開条件を照合する（%s）",
  async (change) => {
    const early = makeNodeData({ id: "early", projectId, sortOrder: "Zz" });
    useTreeStore.setState({ nodes: [early, scene] });
    usePhaseStore.getState().recomputeSceneOrder([early, scene]);
    const focus = { ...person("mentioned"), id: "focus", name: "主題" };
    people = [focus, person("mentioned")];
    const { phase } = codexPhaseRead(projectId, scene.id);
    phases = [
      {
        ...phase,
        entryId: "person",
        contextModeOverride: change === "最新だけ除外" ? "hidden" : "mentioned",
      },
    ];
    vi.mocked(loadSceneContents).mockResolvedValueOnce(
      new Map([[scene.id, mentionBody("の航路")]]),
    );
    const prepared = await dispatch(
      {
        ...codexRequest(),
        scopeAnchorId: focus.id,
        activeSceneId: early.id,
        mentionedSceneIds: [scene.id],
      },
      undefined,
      () => {
        if (change === "基本を除外") people = [focus, person("hidden")];
      },
    );
    expect(prepared.prompt).toContain("@リノカの航路");
    expect(prepared.sendSources?.codexIds).toContain("person");
    expect(sent).toHaveLength(1);
    expect(sent[0].text.includes("リノカ")).toBe(change !== "基本を除外");
    expect(toast.warning).toHaveBeenCalledTimes(
      change === "基本を除外" ? 1 : 0,
    );
  },
);

it("本文の言及：本文なしの場面は照合にもノート除外後の再描画にも含めない", async () => {
  load("always");
  people = [person("suppress")];
  vi.mocked(loadSceneContent).mockResolvedValueOnce(mentionBody("の航路"));
  const prepared = await dispatch(
    { ...request(), includeBodies: false },
    undefined,
    () => {
      saved = note("hidden");
    },
  );
  expect(prepared.sendSources?.codexIds).toEqual([]);
  expect(prepared.prompt).toContain(old);
  expect(sent[0].text).not.toContain(old);
  expect(sent[0].text).not.toMatch(/リノカ|の航路/);
});

it("HTML のノートの予算が名前の途中で切れても、送信前に対象の言及だけを取り除く", async () => {
  const pilot = { ...person("suppress"), name: "海<空>&波" };
  const friend = { ...person("suppress"), id: "friend", name: "友" };
  people = [pilot, friend];
  const prefix = `前&@友@${pilot.name}`;
  const pad = "あ".repeat(1497 - prefix.length);
  const content = `<p><b>前&amp;</b>${htmlMention("friend")}${htmlMention("person")}${pad}${htmlMention("person")}境界外</p>`;
  saved = { ...note("always"), content };
  useTreeStore.setState({ nodes: [scene, saved] });
  const prepared = await dispatch(request(), undefined, () => {
    people = [{ ...pilot, contextMode: "hidden" }, friend];
  });
  expect(prepared.prompt).toContain(`${prefix}${pad}@海<…`);
  expect(prepared.sendSources?.codexIds.slice().sort()).toEqual([
    "friend",
    "person",
  ]);
  expect(sent[0].text).toContain(`前&@友${pad}…`);
  expect(sent[0].text).not.toMatch(/@海|空>|境界外|保存した旧名/);
});

it.each([
  ["今の場面", 5],
  ["常時のノート", 5],
  ["今の場面", ["ab", "cd"]],
])(
  "本文の言及：%sで文字列でない text の後ろにある名前も照合して消す（%j）",
  async (source, text) => {
    people = [person("suppress")];
    const body = JSON.parse(mentionBody("が出航する。"));
    body.content[0].content.unshift({ type: "text", text });
    const content = JSON.stringify(body);
    if (source === "今の場面")
      vi.mocked(loadSceneContent).mockResolvedValueOnce(content);
    else {
      saved = { ...note("always"), content };
      useTreeStore.setState({ nodes: [scene, saved] });
    }
    const prepared = await dispatch(request(), undefined, () => {
      people = [person("hidden")];
    });
    expect(prepared.prompt).toContain(`${text}@リノカが出航する。`);
    expect(prepared.sendSources?.codexIds).toEqual(["person"]);
    expect(sent[0].text).toContain(`${text}が出航する。`);
    expect(sent[0].text).not.toContain("リノカ");
  },
);

it("本文の言及：途中で読めない場面が先にあっても、次の場面の除外した名前だけを消す", async () => {
  people = [person("suppress")];
  const broken = JSON.parse(mentionBody("", "あ".repeat(16)));
  broken.content[0].content.push(null);
  const first = makeNodeData({
    id: "first",
    projectId,
    nodeType: "scene",
    title: "壱",
    sortOrder: "a0",
  });
  const second = makeNodeData({
    id: "second",
    projectId,
    nodeType: "scene",
    title: "弐",
    sortOrder: "a1",
  });
  useTreeStore.setState({ nodes: [first, second] });
  vi.mocked(loadSceneContents).mockResolvedValueOnce(
    new Map([
      [first.id, JSON.stringify(broken)],
      [second.id, mentionBody("が出航する。続きの文。")],
    ]),
  );
  const prepared = await dispatch(
    { ...request(), effectiveSceneId: null, chatScope: "project" },
    undefined,
    () => {
      people = [person("hidden")];
    },
  );
  expect(prepared.prompt).toContain("@リノカが出航する。続きの文。");
  expect(sent[0].text).toContain(prepared.prompt.replace("@リノカ", ""));
  expect(sent[0].text).not.toContain("リノカ");
});

it.each([
  ["段落", "p"],
  ["箇条書き", "li"],
])(
  "HTML のノートで言及だけの%sを除外しても、予算の外の名前と本文を足さない",
  async (_, tag) => {
    const friend = { ...person("suppress"), id: "friend", name: "友人の名" };
    people = [person("suppress"), friend];
    const block = `<${tag}>${htmlMention("person")}</${tag}>`;
    const head = "@リノカ\n".repeat(8);
    const pad = "あ".repeat(1500 - head.length);
    const content = `${tag === "li" ? "<ul>" : ""}${block.repeat(8)}<p>${pad}${htmlMention("friend")}が来る。</p>`;
    saved = { ...note("always"), content };
    useTreeStore.setState({ nodes: [scene, saved] });
    const prepared = await dispatch(request(), undefined, () => {
      people = people.map((entry) => ({ ...entry, contextMode: "hidden" }));
    });
    expect(prepared.prompt).toContain(`${head}${pad}…`);
    expect(prepared.sendSources?.codexIds).toEqual(["person"]);
    expect(sent[0].text).toContain(`${pad}…`);
    expect(sent[0].text).not.toMatch(/リノカ|友人|が来る/);
  },
);

it("本文の言及：ノートの文字数制限より後の名前を照合せず、組み直しでも本文を広げない", async () => {
  const outside = { ...person("suppress"), id: "outside", name: "欄外" };
  people = [person("suppress"), outside];
  const content = JSON.parse(mentionBody("あ".repeat(1496) + "境界外"));
  content.content[0].content.push({
    type: "mention",
    attrs: { id: outside.id },
  });
  saved = { ...note("always"), content: JSON.stringify(content) };
  useTreeStore.setState({ nodes: [scene, saved] });
  const prepared = await dispatch(request(), undefined, () => {
    people = [person("hidden"), outside];
  });
  expect(prepared.prompt).toContain("@リノカあ");
  expect(prepared.prompt).not.toContain("境界外");
  expect(prepared.sendSources?.codexIds).toEqual(["person"]);
  expect(sent[0].text).not.toMatch(/リノカ|境界外|欄外/);
});

it("本文の言及：指定場面の途中が予算の切れ目でも、組み直しで末尾を落とさない", async () => {
  people = [person("suppress")];
  const other = makeNodeData({ id: "other", nodeType: "scene", projectId });
  useTreeStore.setState({ nodes: [scene, other] });
  vi.mocked(loadSceneContents).mockResolvedValueOnce(
    new Map([
      [other.id, mentionBody("指定場面の末尾", "海へ出た。".repeat(3000))],
    ]),
  );
  const prepared = await dispatch(
    {
      ...request(),
      mentionedSceneIds: [other.id],
      budget: { contextWindow: 4096, deliveryMode: "cache" },
    },
    undefined,
    () => {
      people = [person("hidden")];
    },
  );
  expect(prepared.prompt).toContain("@リノカ指定場面の末尾");
  expect(prepared.prompt).not.toContain("場面の文章");
  expect(sent[0].text).toContain(prepared.prompt.replace("@リノカ", ""));
  expect(sent[0].text).not.toContain("リノカ");
});

it.each(["通常", "著者情報の中"])(
  "本文の言及：集約の予算で落とした先頭の名前を照合せず、組み直し後も同じ末尾を使う（%s）",
  async (kind) => {
    const outside = { ...person("suppress"), id: "outside", name: "欄外" };
    people = [person("suppress"), outside];
    const inside = kind === "著者情報の中";
    const prefix = inside ? '<span data-authorship="human">' : "";
    const body = JSON.parse(
      mentionBody(
        inside ? "末尾</span>" : "末尾",
        prefix + "海へ出た。".repeat(3000),
      ),
    );
    body.content[0].content.unshift({
      type: "mention",
      attrs: { id: outside.id },
    });
    vi.mocked(loadSceneContents).mockResolvedValueOnce(
      new Map([[scene.id, JSON.stringify(body)]]),
    );
    const prepared = await dispatch(
      {
        ...request(),
        effectiveSceneId: null,
        chatScope: "project",
        budget: { contextWindow: 4096, deliveryMode: "cache" },
      },
      undefined,
      () => {
        people = [person("hidden"), outside];
      },
    );
    expect(prepared.prompt).toContain("@リノカ末尾");
    expect(prepared.prompt).not.toContain("欄外");
    expect(prepared.sendSources?.codexIds).toEqual(["person"]);
    expect(sent[0].text).toContain(prepared.prompt.replace("@リノカ", ""));
    expect(sent[0].text).not.toMatch(/リノカ|<\/span>/);
  },
);

for (const mode of ["suppress", "hidden"] as const) {
  it.each([
    ["自動", {}, false],
    ["@", { mentionedSceneIds: ["note"] }, true],
    ["固定", { inputPinnedEntryIds: ["note"] }, true],
    ["項目の @", { mentionedCodexIds: ["note"] }, true],
  ] as const)(
    `ノート: %s で準備した後に ${mode}`,
    async (_, selection, explicit) => {
      load("always");
      const prepared = await dispatch(
        { ...request(), ...selection },
        undefined,
        () => {
          saved = note(mode);
        },
      );
      expect(prepared.prompt).toContain(old);
      expect(sent).toHaveLength(1);
      const keep = explicit && mode === "suppress";
      expect(sent[0].text.includes(old)).toBe(keep);
      expect(toast.warning).toHaveBeenCalledTimes(keep ? 0 : 1);
    },
  );

  it.each([
    ["自動", request(), false],
    ["名前の自動検出", { ...request(), outgoingUserMessage: "リノカ" }, false],
    ["@", { ...request(), mentionedCodexIds: ["person"] }, true],
    ["入力欄の固定", { ...request(), inputPinnedEntryIds: ["person"] }, true],
    [
      "作品の @",
      {
        ...request(),
        chatScope: "project",
        effectiveSceneId: null,
        mentionedCodexIds: ["person"],
      },
      true,
    ],
    ["主題", codexRequest(), true],
    ["タブ", request(), true],
  ] as const)(
    `Codex: %s で準備した後に ${mode}`,
    async (kind, input, explicit) => {
      people = [person("always")];
      if (kind === "タブ") {
        useTabStore.setState({
          activeTabId: "person",
          tabs: [{ nodeId: "person", contentType: "codex", isPreview: false }],
        });
      }
      const prepared = await dispatch(input, undefined, () => {
        people = [person(mode)];
      });
      expect(prepared.prompt).toContain(summary);
      expect(sent).toHaveLength(1);
      const keep = explicit && mode === "suppress";
      expect(sent[0].text.includes(summary)).toBe(keep);
      expect(toast.warning).toHaveBeenCalledTimes(keep ? 0 : 1);
    },
  );

  it.each(["scene", "project"] as const)(
    `Codex: %s で固定した親の直接の子を準備後に ${mode}`,
    async (chatScope) => {
      const child = {
        ...person("mentioned"),
        id: "child",
        parentId: "person",
        name: "子の名前",
        summary: "CHILD_SUMMARY",
      };
      people = [person("mentioned"), child];
      const prepared = await dispatch(
        {
          ...request(),
          chatScope,
          effectiveSceneId: chatScope === "scene" ? "scene" : null,
          sessionId: "session",
        },
        undefined,
        () => {
          people = [
            person(mode === "hidden" ? "mentioned" : mode),
            { ...child, contextMode: mode },
          ];
        },
      );
      expect(prepared.prompt).toContain(child.summary);
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toContain(summary);
      expect(sent[0].text.includes(child.summary)).toBe(mode === "suppress");
    },
  );
}

it.each(["suppress", "hidden", "mentioned"])(
  "監査中に固定した項目を %s に変更した時の送信判定",
  async (contextMode) => {
    people = [person("always")];
    useCodexStore.setState({
      entries: people as never,
      completionTargets: people,
    });
    vi.mocked(markAiAuditDispatched).mockImplementationOnce(async () => {
      await useCodexStore
        .getState()
        .update("person", { contextMode }, { baseVersion: 7 });
    });
    const send = dispatch({ ...request(), sessionId: "session" });
    if (contextMode === "mentioned") {
      await expect(send).rejects.toMatchObject({
        aiVisibilityUnconfirmed: true,
      });
      expect(sent).toHaveLength(0);
      expect(toast.warning).not.toHaveBeenCalled();
      return;
    }
    await send;
    expect(sent).toHaveLength(1);
    expect(sent[0].text.includes(summary)).toBe(contextMode === "suppress");
    expect(cancelAiAuditExecution).toHaveBeenCalledTimes(
      contextMode === "hidden" ? 1 : 0,
    );
    expect(toast.warning).toHaveBeenCalledTimes(
      contextMode === "hidden" ? 1 : 0,
    );
  },
);

for (const anchor of ["latest", "scene"] as const) {
  it.each(["段階なし", "基本は非公開で後から公開", "最後の段階は非公開"])(
    `${anchor}: %s のままなら準備した項目をどちらの照合でも外さない`,
    async (kind) => {
      const early = makeNodeData({ id: "early", projectId, sortOrder: "Zz" });
      useTreeStore.setState({ nodes: [early, scene] });
      usePhaseStore.getState().recomputeSceneOrder([early, scene]);
      const released = kind === "基本は非公開で後から公開";
      const { phase } = codexPhaseRead(
        projectId,
        released ? scene.id : early.id,
      );
      people = [person(released ? "hidden" : "always")];
      if (kind !== "段階なし") phases = [{ ...phase, entryId: "person" }];
      if (kind === "最後の段階は非公開")
        phases.push({
          ...phases[0],
          id: "last",
          anchorNodeId: scene.id,
          contextModeOverride: "hidden",
          summaryOverride: "非公開の概要",
        });
      const prepared = await dispatch(
        anchor === "latest"
          ? { ...codexRequest(), activeSceneId: early.id }
          : request(),
      );
      expect(prepared.prompt).toContain(
        phases.length ? phase.summaryOverride : summary,
      );
      expect(prepared.prompt).not.toContain("非公開の概要");
      if (anchor === "latest") expect(prepared.scopeAnchor?.id).toBe("person");
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toContain(prepared.prompt);
      expect(checkSendExclusions).toHaveBeenCalledTimes(2);
      for (const [sources, omitted] of vi.mocked(checkSendExclusions).mock
        .calls) {
        expect(sources.codexIds).toContain("person");
        expect(omitted.codex.size).toBe(0);
      }
      expect(cancelAiAuditExecution).not.toHaveBeenCalled();
      expect(toast.warning).not.toHaveBeenCalled();
    },
  );
}

it.each(["chat", "agent"] as const)(
  "%s: 準備後に主題を隠したら監査前に外して一度だけ知らせる",
  async (mode) => {
    people = [person("always")];
    const prepared = await dispatch(
      { ...codexRequest(), mode },
      undefined,
      () => {
        people = [person("hidden")];
      },
    );
    expect(prepared.prompt).toContain(summary);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).not.toContain(summary);
    expect(beginAiAuditExecution).toHaveBeenCalledOnce();
    expect(cancelAiAuditExecution).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
      i18next.t("chat.context.layer.FOCUS"),
      { description: i18next.t("chat.context.decisionExcluded") },
    );
  },
);

it("主題に使った段階を準備後に隠したら基本が公開でも外す", async () => {
  const { phase } = codexPhaseRead(projectId, scene.id);
  people = [person("always")];
  phases = [{ ...phase, entryId: "person" }];
  const prepared = await dispatch(codexRequest(), undefined, () => {
    phases = [{ ...phases[0], contextModeOverride: "hidden" }];
  });
  expect(prepared.prompt).toContain(phase.summaryOverride);
  expect(sent).toHaveLength(1);
  expect(sent[0].text).not.toContain(phase.summaryOverride);
  expect(toast.warning).toHaveBeenCalledOnce();
});

it("場面への自動注入を準備後に手動のみに変えたら外して知らせる", async () => {
  people = [person("always")];
  const prepared = await dispatch(request(), undefined, () => {
    people = [person("suppress")];
  });
  expect(prepared.prompt).toContain(summary);
  expect(sent).toHaveLength(1);
  expect(sent[0].text).not.toContain(summary);
  expect(toast.warning).toHaveBeenCalledOnce();
});

it("手動のみの主題を明示して開いたままなら照合で外さない", async () => {
  people = [person("suppress")];
  expect(await text(codexRequest())).toContain(summary);
  expect(toast.warning).not.toHaveBeenCalled();
});

it.each(["行なし", "別の作品"])(
  "照合で主題の保存行を確認できなければ監査も送信も始めない（%s）",
  async (reason) => {
    people = [person("always")];
    await expect(
      dispatch(codexRequest(), undefined, () => {
        people =
          reason === "行なし" ? [] : [{ ...people[0], projectId: "other" }];
      }),
    ).rejects.toMatchObject({ aiVisibilityUnconfirmed: true });
    expect(beginAiAuditExecution).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  },
);

it("Codex を開いた会話でも、監査中に除外された項目は送らない", async () => {
  people = [person("always")];
  useCodexStore.setState({
    entries: people as never,
    completionTargets: people,
  });
  vi.mocked(markAiAuditDispatched).mockImplementationOnce(async () => {
    people = [person("hidden")];
  });
  const result = await text(codexRequest());
  expect(result).not.toContain(summary);
  await expectRebuilt(summary);
  expect(toast.warning).toHaveBeenCalledOnce();
});

it("関係をたどった行に除外した起点の名前を残さない", async () => {
  const related = {
    ...person("mentioned"),
    id: "other",
    name: "航海士",
    summary: "",
  };
  people = [person("always"), related];
  relations = [
    { fromCodexId: "person", toCodexId: "other", relationType: "friend" },
  ];
  useCodexStore.setState({
    entries: people as never,
    completionTargets: people,
  });
  vi.mocked(markAiAuditDispatched).mockImplementationOnce(async () => {
    people = [person("hidden"), related];
  });
  const result = await text(request());
  expect(
    JSON.stringify(vi.mocked(beginAiAuditExecution).mock.calls[0][0].request),
  ).toContain(related.name);
  expect(result).not.toContain(people[0].name);
  await expectRebuilt(people[0].name);
});

it("開いているノートを監査中に除外したら題も本文も送らない", async () => {
  load("always");
  vi.mocked(markAiAuditDispatched).mockImplementationOnce(async () => {
    saved = note("hidden");
  });
  const result = await text(request("note"));
  expect(result).not.toContain(old);
  expect(result).not.toContain(saved.title);
  await expectRebuilt(old);
});

it("今のノートの本文は除外を確かめた行から取り、別に読み直さない", async () => {
  load("always");
  expect(await text(request("note"))).toContain(old);
  expect(loadSceneContent).not.toHaveBeenCalledWith("note");
});

for (const source of ["筋", "伏線"]) {
  it(`${source}: 準備途中に除外したノートの題を送らない`, async () => {
    load("mentioned");
    if (source === "筋") {
      usePlotThreadStore.setState({
        threads: [{ id: "thread", name: "航海の筋", sortOrder: "a0" }] as never,
        links: [
          { threadId: "thread", nodeId: "scene", phaseType: "develop" },
          { threadId: "thread", nodeId: "note", phaseType: "turn" },
        ] as never,
      });
    }
    const foreshadow = {
      setups: [],
      payoffs:
        source === "筋"
          ? []
          : [{ title: "回収の題", intent: null, setupSceneTitle: saved.title }],
    };
    vi.mocked(getSceneForeshadowContext).mockResolvedValueOnce(foreshadow);
    expect(await text(request())).toContain(saved.title);
    sent.length = 0;
    vi.mocked(getSceneForeshadowContext).mockImplementationOnce(async () => {
      saved = note("hidden");
      return foreshadow;
    });
    const result = await text(request());
    expect(result).toContain(source === "筋" ? "航海の筋" : "回収の題");
    expect(result).not.toContain(saved.title);
    expect(beginAiAuditExecution).toHaveBeenCalledTimes(2);
    expect(
      JSON.stringify(vi.mocked(beginAiAuditExecution).mock.calls[1][0].request),
    ).not.toContain(saved.title);
    expect(cancelAiAuditExecution).not.toHaveBeenCalled();
  });
}

it("除外したノートのままなら開いていても新規に送らない", async () => {
  expect(await text(request("note"))).not.toContain(old);
});
it("手動のみのノートを開くだけでは、その本文を今のシーンとして送らない", async () => {
  load("suppress");
  expect(await text(request("note"))).not.toContain(old);
});
for (const mode of ["hidden", "suppress"] as const) {
  it(`常時の送信準備中に ${mode} に変えたら保存値で外す`, async () => {
    load("always");
    const input = request();
    const snapshot = chat.capture!(input);
    await useTreeStore.getState().patchNode("note", { contextMode: mode });
    expect(saved.contextMode).toBe(mode);
    expect(await text(input, snapshot)).not.toContain(old);
  });
}
it("除外中に本文を差し替えて保存した後、常時に戻すと新しい本文だけが入る", async () => {
  const editor = new Editor({
    extensions: [StarterKit],
    content: `<p>${fresh}</p>`,
  });
  try {
    await persistSceneBody("note", editor.state.doc, {
      baseVersion: 1,
      unplacedBeatsDoc: "[]",
      writer: "editor-autosave",
    });
  } finally {
    editor.destroy();
  }
  expect(saved.contextMode).toBe("hidden");
  expect(saved.content).toContain(fresh);
  expect(saved.content).not.toContain(old);
  await useTreeStore.getState().patchNode("note", { contextMode: "always" });
  expect(saved.contextMode).toBe("always");
  const result = await text(request());
  expect.soft(result).not.toContain(old);
  expect(result).toContain(fresh);
});
