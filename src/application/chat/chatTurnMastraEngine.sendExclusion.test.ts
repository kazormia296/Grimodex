import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { readFileSync } from "node:fs";
import { toast } from "sonner";
import { chatSourcesForSend } from "@/features/chat/chatSendContext";
import { codexPhaseRead } from "@/features/chat/context/sources/codexPhaseRead.testSupport";
import { useTreeStore } from "@/features/tree/treeStore";
import { useCodexStore } from "@/features/codex/codexStore";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { chatContextPreparationComposition } from "../composition/chatContextPreparationComposition";
import { _pendingAiAuditExecutionCountForTests } from "@/features/ai-audit/executionRegistry";
import {
  announceSendExclusions,
  checkSendExclusions,
  type OmittedSources,
} from "@/features/ai-context/sendExclusion";
import type { ChatSendSources } from "@/features/chat/chatSendContext";
import { listNodes } from "@/features/tree/api";
import {
  createMastraTurnAttempt,
  loadMastraTurnEngineDependencies,
  type MastraTurnEngineDependencies,
  type MastraTurnExecutionContext,
} from "./chatTurnMastraEngine";

const mocks = vi.hoisted(() => ({
  start: vi.fn(),
  cancel: vi.fn(),
  listen: vi.fn(),
  readCodex: vi.fn(),
  entries: vi.fn(),
  contents: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { warning: vi.fn() } }));
vi.mock("@/features/ai-context/sendExclusion", { spy: true });
vi.mock("@/features/tree/api", async (original) => ({
  ...(await original<typeof import("@/features/tree/api")>()),
  listNodes: vi.fn(),
  loadSceneContents: mocks.contents,
}));
vi.mock("@/features/project/contextAtoms", async (original) => ({
  ...(await original()),
  fetchProjectContext: async () => ({ title: "作品", language: "ja" }),
}));
vi.mock("@/features/codex/api", async (original) => ({
  ...(await original()),
  listCodexContextMetadata: mocks.entries,
  listCodexContextSnapshot: async () => ({
    entries: await mocks.entries(),
    phases: [],
  }),
  listCodexEntriesForContextByIds: mocks.entries,
}));
vi.mock("@/features/codex/detailApi", async (original) => ({
  ...(await original()),
  listRawDetailValuesByEntryIds: async () => [],
  listContextDetailsByEntryIds: async () => [],
}));
vi.mock("@/db/client", () => ({
  db: { select: () => ({ from: () => ({ where: mocks.readCodex }) }) },
}));
vi.mock("@/features/codex/phaseApi", async (original) => ({
  ...(await original<typeof import("@/features/codex/phaseApi")>()),
  listPhasesByEntryIds: async () => [],
}));
vi.mock("@/lib/mastraAgentTurn", () => ({
  startMastraAgentTurn: mocks.start,
  cancelMastraAgentTurn: mocks.cancel,
  updateMastraTurnVisibility: vi.fn(),
}));
vi.mock("./mastraAgentTurnResponder", () => ({
  registerMastraAgentTurnResponder: async () => () => {},
  listenMastraAgentTurnProgress: mocks.listen,
}));
vi.mock("./mastraTurnAuthorityWatcher", () => ({
  watchMastraTurnAuthority: () => () => {},
}));
vi.mock("@/features/tree/pendingSceneWrites", () => ({
  awaitPendingSceneContentWrite: async () => {},
}));

const unconfirmed = { aiVisibilityUnconfirmed: true };
const check = vi.mocked(checkSendExclusions);
const allowed = () => true;
const changed = () => false;
const completed = { kind: "completed", response: { blocks: [] } };
const promptWithout = ({
  codex,
  notes,
}: Pick<OmittedSources, "codex" | "notes">) =>
  ["土台", ...[...codex, ...notes].map((id) => `${id} 無し`)].join("／");
const without = vi.fn((omitted: OmittedSources) => ({
  prompt: promptWithout(omitted),
  cacheSegments: ["土台", promptWithout(omitted)],
  volatileTail: `末尾：${promptWithout(omitted)}`,
}));
const announce = vi.fn<ChatSendSources["announce"]>();
const sources: ChatSendSources = {
  projectId: "project",
  codexIds: ["person"],
  notes: {
    ids: ["note"],
    effectiveSceneId: "scene",
    inputPinnedEntryIds: [],
    mentionedSceneIds: [],
    mentionedCodexIds: [],
  },
  without,
  announce,
};
const codexSources: ChatSendSources = {
  ...sources,
  notes: undefined,
  checkChatCodex: ({ entries }) =>
    new Set(
      entries.filter((row) => row.contextMode === "hidden").map(({ id }) => id),
    ),
};
let dependencies: MastraTurnEngineDependencies;

beforeAll(async () => {
  dependencies = await loadMastraTurnEngineDependencies();
});
beforeEach(() => {
  vi.clearAllMocks();
  check.mockReset().mockResolvedValue(allowed);
  mocks.listen.mockResolvedValue(() => {});
  mocks.start.mockReset().mockImplementation(accept);
  mocks.cancel.mockResolvedValue({ kind: "ok", found: true });
});
afterEach(() => {
  vi.useRealTimers();
  expect(_pendingAiAuditExecutionCountForTests()).toBe(0);
});

/** 列の順番が来て、Main が最初の送信と次の送信を受け付けた回。 */
async function accept(_request: unknown, dispatch: () => boolean) {
  if (!dispatch()) return { kind: "cancelled-before-dispatch" };
  const progress = mocks.listen.mock.lastCall![1];
  for (const sendIndex of [1, 2])
    progress({ event: { kind: "send-accepted", sendIndex, usage: {} } });
  return completed;
}

/** 次の照合で、渡した項目とノートを外す。 */
function excludeNext(ids: Partial<Record<"codex" | "notes", string>>) {
  check.mockImplementationOnce(async (_, omitted) => {
    if (ids.codex) omitted.codex.add(ids.codex);
    if (ids.notes) omitted.notes.add(ids.notes);
    return allowed;
  });
}

function run(
  overrides: Partial<MastraTurnExecutionContext> = {},
  provider: "openai" | "anthropic" = "openai",
) {
  const context = {
    chatSessionId: "session",
    projectId: "project",
    projectLoaded: true,
    currentSceneId: "scene",
    questionSceneId: "scene",
    chatMessageId: "assistant",
    userMessageId: "user",
    assistantMessage: { content: "" },
    updateAssistant: vi.fn(),
    messages: [
      { role: "system", content: "土台／リノカ／控え" },
      { role: "assistant", content: "前の返事" },
      { role: "user", content: "続きを考えて" },
    ],
    sendSources: sources,
    route: {
      provider: "openai",
      model: "model",
      outputBudget: {},
      thinking: {},
      toolProtocol: "openai",
    },
    systemCacheSegments: ["土台", "リノカ／控え"],
    systemVolatileTail: "末尾：リノカ／控え",
    fullyInjectedIds: ["person", "friend"],
    fallbackSystem: "土台／リノカ／控え",
    tools: [],
    set: vi.fn(),
    assertAuthority: vi.fn(),
    checkRunningAuthority: vi.fn(),
    signal: new AbortController().signal,
    subscribeChat: () => () => {},
    isSessionVisible: () => true,
    bindingIsCurrent: () => true,
    isCurrentTurn: () => true,
    isAborted: () => false,
    onSendAccepted: vi.fn(),
    onResponseText: vi.fn(),
    updateContextUsage: vi.fn(),
    cancelBeforeTransport: () => false,
    onLegacyFallback: vi.fn(),
    transitionAgentRunning: vi.fn(),
    ...overrides,
  } as unknown as MastraTurnExecutionContext;
  const attempt = createMastraTurnAttempt(
    {
      turnId: "turn",
      provider,
      chatSessionId: "session",
      projectId: "project",
      projectLoaded: true,
      activeSceneId: "scene",
      tools: [],
      userMessage: { metadata: null } as never,
      toolProtocol: provider === "anthropic" ? "native" : "openai",
      publicWebSearch: false,
      cancelBeforeTransport: () => false,
    },
    {
      claimMastraTurn: () => true,
      hasActiveMastraTurn: () => false,
      releaseMastraTurn: vi.fn(),
    } as never,
    dependencies,
    {
      debugLog: { warn: vi.fn() },
      errorDetail: String as never,
      defaultMaxUserQuestions: 1,
    },
  )!;
  return { context, outcome: attempt.run(context) };
}
const sent = () => mocks.start.mock.calls.map(([request]) => request);
const stream = { onTextDelta: vi.fn() } as never;

it("除外が無ければ、出所を渡さない回と同じ要求を 1 回だけ送る", async () => {
  const checked = run();
  await checked.outcome;
  await run({ sendSources: undefined }).outcome;
  const [withSources, plain] = sent();
  expect(JSON.stringify(withSources)).toBe(JSON.stringify(plain));
  expect(check).toHaveBeenCalledOnce();
  expect(without).not.toHaveBeenCalled();
  expect(announce).not.toHaveBeenCalled();
  expect(checked.context.onSendAccepted).toHaveBeenCalledWith(undefined);
});

it.each([
  ["Codex の項目", { codex: "person" }, ["friend"]],
  ["ノート", { notes: "note" }, ["person", "friend"]],
] as const)(
  "準備の後に除外した%sを、送る文のどの欄にも残さない",
  async (_, ids, injected) => {
    excludeNext(ids);
    const { context, outcome } = run();
    await expect(outcome).resolves.toMatchObject({ kind: "completed" });
    const system = without.mock.results[0]!.value;
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({
      messages: [
        { role: "system", content: system.prompt },
        { role: "assistant", content: "前の返事" },
        { role: "user", content: "続きを考えて" },
      ],
      systemCacheSegments: system.cacheSegments,
      systemVolatileTail: system.volatileTail,
      fullyInjectedIds: injected,
      loop: { fallbackSystem: system.prompt },
    });
    expect(JSON.stringify(sent()[0])).not.toMatch(/リノカ|控え/);
    expect(context.onSendAccepted).toHaveBeenNthCalledWith(1, system);
    expect(announce).toHaveBeenCalledExactlyOnceWith({
      codex: new Set("codex" in ids ? [ids.codex] : []),
      manualOnly: new Set(),
      notes: new Set("notes" in ids ? [ids.notes] : []),
    });
  },
);

it("cache の欄を使わない回は、組み直しても空のままにする", async () => {
  excludeNext({ codex: "person" });
  await run({ systemCacheSegments: null, systemVolatileTail: null }).outcome;
  expect(sent()[0]).toMatchObject({
    systemCacheSegments: null,
    systemVolatileTail: null,
    loop: {
      fallbackSystem: promptWithout({
        codex: new Set(["person"]),
        notes: new Set(),
      }),
    },
  });
});

const anthropicRoute = {
  provider: "anthropic",
  model: "model",
  outputBudget: {},
  thinking: {},
  toolProtocol: "native",
} as never;
const anthropicMessages = [
  { role: "system", content: "土台" },
  { role: "system", content: "前の会話の参照" },
  { role: "assistant", content: "前の返事" },
  { role: "user", content: "続きを考えて" },
] as never;

it("区画のある Anthropic で除外が無い回は、前の会話の行を区画の後ろの塊で送る", async () => {
  await run(
    {
      route: anthropicRoute,
      messages: anthropicMessages,
      fallbackSystem: "土台",
    },
    "anthropic",
  ).outcome;
  expect(sent()).toHaveLength(1);
  expect(sent()[0]).toMatchObject({
    messages: [
      { role: "system", content: "土台\n前の会話の参照" },
      { role: "assistant", content: "前の返事" },
      { role: "user", content: "続きを考えて" },
    ],
    systemCacheSegments: ["土台", "リノカ／控え"],
    systemVolatileTail: "末尾：リノカ／控え\n前の会話の参照",
    loop: { fallbackSystem: "土台\n前の会話の参照" },
  });
  expect(without).not.toHaveBeenCalled();
});

it("区画のある Anthropic で除外した回は、組み直した system の後ろに前の会話の行を送る", async () => {
  excludeNext({ codex: "person" });
  await expect(
    run({ route: anthropicRoute, messages: anthropicMessages }, "anthropic")
      .outcome,
  ).resolves.toMatchObject({ kind: "completed" });
  const system = without.mock.results[0]!.value;
  expect(sent()).toHaveLength(1);
  const [request] = sent();
  expect(
    request.messages.filter(({ role }: { role: string }) => role === "system"),
  ).toHaveLength(1);
  expect(request.messages[0]).toEqual({
    role: "system",
    content: `${system.prompt}\n前の会話の参照`,
  });
  expect(request.loop.fallbackSystem).toBe(request.messages[0].content);
  expect(request).toMatchObject({
    systemCacheSegments: system.cacheSegments,
    systemVolatileTail: `${system.volatileTail}\n前の会話の参照`,
  });
  expect(JSON.stringify(request)).not.toMatch(/リノカ|控え/);
});

it("列で待つ間に除外が変われば、その要求を送らずに 1 回だけ組み直す", async () => {
  check.mockResolvedValueOnce(changed);
  excludeNext({ codex: "person" });
  await expect(run().outcome).resolves.toMatchObject({ kind: "completed" });
  expect(sent().map(({ loop }) => loop.fallbackSystem)).toEqual([
    "土台／リノカ／控え",
    "土台／person 無し",
  ]);
  expect(announce).toHaveBeenCalledOnce();
});

it("最初の照合と、列で待つ間の別々の除外を合わせて送る", async () => {
  check.mockImplementationOnce(async (_sources, omitted) => {
    omitted.codex.add("person");
    return changed;
  });
  excludeNext({ notes: "note" });
  await expect(run().outcome).resolves.toMatchObject({ kind: "completed" });
  expect(sent().map(({ loop }) => loop.fallbackSystem)).toEqual([
    "土台／person 無し",
    "土台／person 無し／note 無し",
  ]);
  expect(announce).toHaveBeenCalledOnce();
});

it.each([
  ["Agent の回", {}],
  ["Agent オフの回", { stream }],
])("%s：組み直した要求でも除外が変われば、送らずに止める", async (_, mode) => {
  check.mockResolvedValueOnce(changed);
  check.mockImplementationOnce(async (_sources, omitted) => {
    omitted.codex.add("person");
    return changed;
  });
  excludeNext({ notes: "note" });
  const { context, outcome } = run(mode);
  await expect(outcome).rejects.toMatchObject(unconfirmed);
  expect(mocks.start).toHaveBeenCalledTimes(2);
  expect(context.onSendAccepted).not.toHaveBeenCalled();
  expect(context.onLegacyFallback).not.toHaveBeenCalled();
  expect(announce).not.toHaveBeenCalled();
});

it("列で待つ間に除外以外で公開の条件が狭まれば、組み直さずに止める", async () => {
  check.mockResolvedValueOnce(changed);
  await expect(run().outcome).rejects.toMatchObject(unconfirmed);
  expect(mocks.start).toHaveBeenCalledOnce();
  expect(without).not.toHaveBeenCalled();
});

it.each([false, true])(
  "枠を待った後は 1 秒後に権限を確かめ、非公開にした項目を外して一度だけ送る（automatic: %s）",
  async (automatic) => {
    vi.useFakeTimers();
    mocks.start.mockImplementationOnce(async (_, dispatch) => {
      expect(dispatch()).toBe(true);
      excludeNext({ codex: "person" });
      return { kind: "refused", reason: "busy", waitedForSlot: true };
    });
    mocks.start.mockImplementationOnce(async (_, dispatch) => {
      expect(dispatch()).toBe(true);
      mocks.listen.mock.lastCall![1]({
        event: { kind: "send-accepted", sendIndex: 1, usage: {} },
      });
      return completed;
    });
    const { context, outcome } = run({ automatic });
    await vi.advanceTimersByTimeAsync(999);
    expect(mocks.start).toHaveBeenCalledOnce();
    expect(context.onSendAccepted).not.toHaveBeenCalled();
    vi.mocked(context.assertAuthority).mockClear();
    await vi.advanceTimersByTimeAsync(1);
    await expect(outcome).resolves.toMatchObject({ kind: "completed" });
    expect(context.assertAuthority).toHaveBeenCalledOnce();
    expect(mocks.start).toHaveBeenCalledTimes(2);
    expect(sent()[1].fullyInjectedIds).toEqual(["friend"]);
    expect(JSON.stringify(sent()[1])).not.toContain("リノカ");
    expect(context.onSendAccepted).toHaveBeenCalledOnce();
    expect(context.onLegacyFallback).not.toHaveBeenCalled();
  },
);

it.each(["capacity", "busy"])(
  "%s の空きを待った後の要求も、送る前に照合する",
  async (reason) => {
    vi.useFakeTimers();
    mocks.start.mockImplementationOnce(async (_, dispatch) => {
      expect(dispatch()).toBe(true);
      excludeNext({ notes: "note" });
      return { kind: "refused", reason };
    });
    const { outcome } = run({ automatic: true });
    await vi.advanceTimersByTimeAsync(1000);
    await expect(outcome).resolves.toMatchObject({ kind: "completed" });
    expect(sent().map(({ loop }) => loop.fallbackSystem)).toEqual([
      "土台／リノカ／控え",
      "土台／note 無し",
    ]);
    expect(announce).toHaveBeenCalledOnce();
  },
);

it("空きを待つ間に除外以外で公開の条件が狭まれば、次の要求を出さない", async () => {
  vi.useFakeTimers();
  const allow = vi.fn(allowed);
  check.mockResolvedValueOnce(allow);
  mocks.start.mockImplementationOnce(async (_, dispatch) => {
    expect(dispatch()).toBe(true);
    allow.mockReturnValue(false);
    return { kind: "refused", reason: "capacity" };
  });
  const { outcome } = run({ automatic: true });
  const stopped = expect(outcome).rejects.toMatchObject(unconfirmed);
  await vi.advanceTimersByTimeAsync(1000);
  await stopped;
  expect(mocks.start).toHaveBeenCalledOnce();
});

it("空きを待つたびに、列の待ちでの組み直しを 1 回まで許す", async () => {
  vi.useFakeTimers();
  check.mockResolvedValueOnce(changed);
  excludeNext({ codex: "person" });
  check.mockResolvedValueOnce(changed);
  excludeNext({ notes: "note" });
  mocks.start
    .mockImplementationOnce(accept)
    .mockImplementationOnce(async (_, dispatch) => {
      expect(dispatch()).toBe(true);
      return { kind: "refused", reason: "capacity" };
    });
  const { outcome } = run({ automatic: true });
  await vi.advanceTimersByTimeAsync(1000);
  await expect(outcome).resolves.toMatchObject({ kind: "completed" });
  expect(sent().at(-1).loop.fallbackSystem).toBe(
    "土台／person 無し／note 無し",
  );
});

it("受け付けられずに従来の経路へ移る回は、除外を知らせない", async () => {
  excludeNext({ codex: "person" });
  mocks.start.mockImplementation(async (_, dispatch) => {
    expect(dispatch()).toBe(true);
    return { kind: "refused", reason: "busy" };
  });
  const { context, outcome } = run();
  await expect(outcome).resolves.toEqual({ kind: "fallback" });
  expect(context.onLegacyFallback).toHaveBeenCalledOnce();
  expect(announce).not.toHaveBeenCalled();
});

it.each(["列で待つ間", "照合の間"])(
  "%sに作者が止めた回は、除外が変わっても送り直さず取消しにする",
  async (when) => {
    const stop = new AbortController();
    if (when === "照合の間")
      check.mockImplementationOnce(async () => {
        stop.abort();
        throw new Error("read failed");
      });
    else {
      check.mockResolvedValueOnce(changed);
      mocks.start.mockImplementationOnce(async (_, dispatch) => {
        expect(dispatch()).toBe(false);
        stop.abort();
        return { kind: "cancelled-before-dispatch" };
      });
    }
    const { outcome } = run({ signal: stop.signal });
    await expect(outcome).resolves.toEqual({ kind: "cancelled" });
    expect(mocks.start).toHaveBeenCalledTimes(when === "照合の間" ? 0 : 1);
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledOnce();
    expect(announce).not.toHaveBeenCalled();
  },
);

// ここから下は、照合も本物を通す。
describe.each([
  ["Agent の回", {}],
  ["Agent オフの回", { stream }],
])("%s", (_, mode) => {
  const person = {
    id: "person",
    projectId: "project",
    summary: null,
    contextMode: "always",
  };
  beforeEach(async () => {
    const real = await vi.importActual<
      typeof import("@/features/ai-context/sendExclusion")
    >("@/features/ai-context/sendExclusion");
    check.mockImplementation(real.checkSendExclusions);
  });

  it.each([
    ["always", "土台／リノカ／控え"],
    ["hidden", "土台／person 無し"],
  ])(
    "保存値が %s の Codex の項目を、その値のとおりに扱う",
    async (contextMode, system) => {
      mocks.readCodex.mockResolvedValue([{ ...person, contextMode }]);
      const { outcome } = run({ sendSources: codexSources, ...mode });
      await expect(outcome).resolves.toMatchObject({ kind: "completed" });
      expect(mocks.readCodex).toHaveBeenCalledOnce();
      expect(sent().map(({ loop }) => loop.fallbackSystem)).toEqual([system]);
    },
  );

  it.each(["hidden", "suppress", "suppress → hidden"])(
    "本文の言及：準備後に %s にした項目を受付まで照合する",
    async (change) => {
      const entry = {
        ...codexPhaseRead("project", "scene").entry,
        ...person,
        name: "リノカ",
        summary: "航路の案内役",
      };
      mocks.entries.mockResolvedValue([entry]);
      mocks.readCodex.mockResolvedValue([entry]);
      useTreeStore.setState({
        nodes: [
          makeNodeData({
            id: "scene",
            projectId: "project",
            nodeType: "scene",
          }),
        ],
      });
      mocks.contents.mockResolvedValue(
        new Map([
          [
            "scene",
            JSON.stringify({
              type: "doc",
              content: [
                {
                  type: "paragraph",
                  content: [
                    { type: "mention", attrs: { id: person.id } },
                    { type: "text", text: "が出航。" },
                  ],
                },
              ],
            }),
          ],
        ]),
      );
      const wasm = readFileSync("node_modules/tiktoken/lite/tiktoken_bg.wasm");
      vi.stubGlobal(
        "fetch",
        async () =>
          new Response(new Uint8Array(wasm), {
            headers: { "Content-Type": "application/wasm" },
          }),
      );
      const prepared = await chatContextPreparationComposition
        .prepare({
          requestId: "test",
          purpose: "send",
          privacy: "private",
          projectId: "project",
          sessionId: null,
          effectiveSceneId: null,
          activeSceneId: "scene",
          activeProjectId: "project",
          chatScope: "project",
          scopeAnchorId: null,
          threadFocus: null,
          mode: "agent",
          agentToolsAvailable: false,
          route: null,
          budget: { contextWindow: 16384, deliveryMode: "cache" },
          messages: [],
          outgoingUserMessage: "",
          mentionedSceneIds: ["scene"],
          mentionedCodexIds: [],
          inputPinnedEntryIds: [],
          excludedAutoEntryIds: [],
          sessionStableCodexIds: [],
          sessionStableContextInitialized: false,
          includeBodies: false,
          includeMapBoard: false,
          mapBoardId: null,
          trackRecallPromote: false,
          allowSceneRecallSeedFallback: false,
        })
        .finally(() => vi.unstubAllGlobals());
      expect(prepared.prompt).toContain("@リノカが出航。");
      expect(prepared.prompt).toContain(entry.summary);
      const contextMode = change === "hidden" ? "hidden" : "suppress";
      mocks.readCodex.mockResolvedValue([{ ...entry, contextMode }]);
      if (change === "suppress → hidden") {
        mocks.start.mockImplementationOnce(async (request, dispatch) => {
          const hidden = { ...entry, contextMode: "hidden" };
          mocks.readCodex.mockResolvedValue([hidden]);
          useCodexStore.setState({ completionTargets: [hidden] });
          return accept(request, dispatch);
        });
      }
      const { context, outcome } = run({
        ...mode,
        sendSources: chatSourcesForSend(prepared),
        messages: [{ role: "system", content: prepared.prompt }],
        fallbackSystem: prepared.prompt,
        systemCacheSegments: prepared.cacheSegments ?? null,
        systemVolatileTail: prepared.volatileTail ?? null,
      });
      await expect(outcome)
        .resolves.toMatchObject({ kind: "completed" })
        .finally(() => useCodexStore.setState({ completionTargets: [] }));
      expect(sent()).toHaveLength(change === "suppress → hidden" ? 2 : 1);
      const request = sent().at(-1);
      expect(request.fullyInjectedIds).toEqual(["friend"]);
      expect(request.messages[0].content).toContain("が出航。");
      expect(request.loop.fallbackSystem).toBe(request.messages[0].content);
      expect(JSON.stringify(request)).not.toContain(entry.summary);
      expect(JSON.stringify(request).includes("リノカ")).toBe(
        change === "suppress",
      );
      expect(toast.warning).toHaveBeenCalledOnce();
      expect(context.onSendAccepted).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: request.messages[0].content }),
      );
    },
  );

  it("Codex の保存値を読めなければ送らず、別の経路でも送らない", async () => {
    mocks.readCodex.mockRejectedValue(new Error("read failed"));
    const { context, outcome } = run({ sendSources: codexSources, ...mode });
    await expect(outcome).rejects.toMatchObject(unconfirmed);
    expect(mocks.readCodex).toHaveBeenCalledOnce();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(context.onLegacyFallback).not.toHaveBeenCalled();
    expect(announce).not.toHaveBeenCalled();
  });

  it("ノートの一覧を読めなければ、外して送り、知らせる", async () => {
    vi.mocked(listNodes).mockRejectedValueOnce(new Error("read failed"));
    const { outcome } = run({
      sendSources: {
        ...sources,
        codexIds: [],
        announce: announceSendExclusions,
      },
      ...mode,
    });
    await expect(outcome).resolves.toMatchObject({ kind: "completed" });
    expect(listNodes).toHaveBeenCalledOnce();
    expect(sent().map(({ loop }) => loop.fallbackSystem)).toEqual([
      "土台／note 無し",
    ]);
    expect(toast.warning).toHaveBeenCalledOnce();
  });
});
