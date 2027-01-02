// 公開 Web 検索の予約量（contextInputOverheadTokens の差）を固定する（試験だけ。動作は変えない）。
// 予約量は、英語・日本語の webSearch 指示文の大きい方（Hermes の時は Hermes 版）の token 数。
// 公開検索の判定だけを差し替え、残りの preflight は実物のまま動かす。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@/features/chat/chatTypes";
import { countTokens } from "@/features/chat/contextBuilder";
import { EN_AGENT_CONTROL } from "@/prompts/en/agentControl";
import { JA_AGENT_CONTROL } from "@/prompts/ja/agentControl";
import { createChatTurnPreflight } from "./chatTurnPreflight";
import { registerChatContextPreparation } from "./chatContextPreparation";
import { resolveChatTurnRoutePolicy } from "./chatTurnRouting";
import { resolveAgentPrivacyPlan } from "@/features/chat/agent/agentPrivacy";
import type { ResolvedChatTurnRoute } from "@/features/chat/turn/resolveTurnRoute";

const flags = vi.hoisted(() => ({ figures: false, pages: false }));
vi.mock("@/../electron/shared/chatPageAvailability", () => ({
  get CHAT_PAGES_OPEN() {
    return flags.pages;
  },
}));
vi.mock("@/../electron/shared/chatFigureAvailability", () => ({
  get CHAT_FIGURES_OPEN() {
    return flags.figures;
  },
}));

vi.mock("./chatTurnRouting", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chatTurnRouting")>();
  return {
    ...actual,
    resolveChatTurnRoutePolicy: vi.fn(actual.resolveChatTurnRoutePolicy),
  };
});

vi.mock("@/features/chat/agent/agentPrivacy", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/chat/agent/agentPrivacy")>();
  return {
    ...actual,
    resolveAgentPrivacyPlan: vi.fn(actual.resolveAgentPrivacyPlan),
  };
});

vi.mock("@/features/chat/turn/resolveTurnRoute", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/features/chat/turn/resolveTurnRoute")
    >();
  return {
    ...actual,
    // 権限キーは route の protocol だけで決まる固定の値にする（比べる両側に同じ関数を使う）。
    resolvedChatTurnRouteAuthorityKey: (route: ResolvedChatTurnRoute | null) =>
      route ? `route:${route.toolProtocol}` : null,
  };
});

const SCENE_STATE = {
  isStreaming: false,
  isLoadingSessions: false,
  isLoadingMessages: false,
  activeSceneId: "scene-1",
  activeProjectId: "project-1",
  activeSessionId: "session-1",
  chatScope: "scene",
  scopeAnchorId: null,
  threadFocusOverride: null,
  ragEnabled: true,
  agentMode: false,
  messages: [] as ChatMessage[],
  sessions: [],
  agentContinuation: null,
  sessionAgentToolsSnapshot: null,
  inputPinnedEntryIds: [] as string[],
  excludedAutoEntryIds: [] as string[],
  sessionStableCodexIds: [] as string[],
  sessionStableContextInitialized: false,
  includeBodies: false,
  includeMapBoard: false,
  mapBoardId: null,
  _lastCachedModel: null,
  error: null,
};

// 送信の前提（資格・権限・設定）は、いずれも通る値にする。
function preflightPorts(route: ResolvedChatTurnRoute | null) {
  const state = { ...SCENE_STATE };
  const get = () => state;
  const set = vi.fn();
  const settings = {
    provider: "openai",
    model: "test-model",
    thinkingEnabled: false,
    reasoningEffortOverride: null,
  };
  const provider = {
    getAiState: () => ({ settings, chatModelOverride: null }),
    getChatApiVariant: () => undefined,
    getCrossProviderChatOverride: () => null,
    resolveRolePathConfig: () => undefined,
    captureAgentAuthority: () => ({ authority: "test" }),
    isSameAgentAuthority: () => true,
    resolveRawAgentTarget: () => ({}),
    resolveAgentTarget: () => ({}),
    resolveConversationTarget: () => ({}),
    resolveCurrentPreflightRoute: () => route,
    resolveCurrentTurnPolicy: () => ({
      route,
      ragActive: true,
      agentToolsSuppressed: false,
      useAgentPath: false,
      publicWebSearchPath: route !== undefined,
    }),
    refreshDynamicCapsForProvider: vi.fn(),
  };
  const runtime = {
    claimSendPreflight: () => "claim-1",
    releaseSendPreflight: vi.fn(),
    isSendPreflightCurrent: () => true,
    hasPendingSessionMutations: () => false,
    getSessionMutationTail: async () => undefined,
    getWorkspaceIdentity: () => null,
    isWorkspaceCurrent: () => true,
    getCurrentProjectId: () => "project-1",
    blockIfPolicyOff: () => false,
    blockIfUnlicensed: () => false,
    snapshotAgentTools: () => [],
    awaitAgentToolCatalog: () => null,
    readSetting: (_key: string, defaultValue: string) => defaultValue,
    translate: (key: string) => key,
    notifyError: vi.fn(),
    randomUuid: () => "00000000-0000-4000-8000-000000000000",
    nowIso: () => "2026-01-01T00:00:00.000Z",
  };
  return {
    ports: { get, set, provider, runtime } as unknown as Parameters<
      typeof createChatTurnPreflight
    >[0],
  };
}

// 公開検索の判定を差し替える。publicWebSearchPath が偽なら、予約量は 0 になる。
function setPublicWebSearch(
  publicWebSearchPath: boolean,
  route: ResolvedChatTurnRoute | null,
  useAgentPath = false,
): void {
  vi.mocked(resolveChatTurnRoutePolicy).mockReturnValue({
    route,
    ragActive: true,
    agentToolsSuppressed: false,
    useAgentPath,
    publicWebSearchPath,
  });
  vi.mocked(resolveAgentPrivacyPlan).mockImplementation(() => ({
    contextMode: publicWebSearchPath ? "public-web" : "private",
    includePrivateContext: !publicWebSearchPath,
    includeConversationHistory: !publicWebSearchPath,
    webSearchConfig: null,
  }));
}

async function overheadFor(
  publicWebSearchPath: boolean,
  route: ResolvedChatTurnRoute | null,
): Promise<number> {
  setPublicWebSearch(publicWebSearchPath, route);
  const { ports } = preflightPorts(route);
  const decision = await createChatTurnPreflight(ports)({
    content: "こんにちは",
  });
  expect(decision).not.toBeNull();
  return decision!.contextInputOverheadTokens;
}

const HERMES_ROUTE = {
  toolProtocol: "hermes",
} as unknown as ResolvedChatTurnRoute;
const NATIVE_ROUTE = {
  toolProtocol: "native",
} as unknown as ResolvedChatTurnRoute;

describe("自動再送の宛先（chatTurnPreflight）", () => {
  beforeEach(() =>
    registerChatContextPreparation({
      prepare: vi.fn(),
      isAuthorityCurrent: () => true,
    }),
  );

  it.each([
    { activeSessionId: "session-2" },
    { activeProjectId: "project-2" },
    { activeSceneId: "scene-2" },
    { chatScope: "project" },
    { scopeAnchorId: "anchor-2" },
  ])("準備待ちで宛先が変わったら送らない: %o", async (change) => {
    setPublicWebSearch(false, NATIVE_ROUTE);
    const { ports } = preflightPorts(NATIVE_ROUTE);
    ports.runtime.hasPendingSessionMutations = () => true;
    const claim = vi.spyOn(ports.runtime, "claimSendPreflight");
    const decision = createChatTurnPreflight(ports)({
      content: "再送",
      options: {
        _retryTurn: {
          target: {
            activeSessionId: "session-1",
            activeProjectId: "project-1",
            activeSceneId: "scene-1",
            chatScope: "scene",
            scopeAnchorId: null,
          },
          current: () => true,
          saved: vi.fn(),
          aborted: vi.fn(),
        },
      },
    });
    Object.assign(ports.get(), change);
    expect(await decision).toBeNull();
    expect(claim).toHaveBeenCalledWith(expect.any(String), "session-1");
    expect(ports.runtime.releaseSendPreflight).toHaveBeenCalledOnce();
    expect(ports.set).not.toHaveBeenCalled();
  });
});

describe("図の履歴の控え（chatTurnPreflight）", () => {
  it.each([
    "対象",
    "旗を閉じる",
    "公開検索",
    "通常経路",
    "Agentなし",
    "新規会話",
    "道具なし",
    "Hermes",
  ])("%s：今回の経路と会話で図が使えるときだけ控える", async (kind) => {
    flags.figures = kind !== "旗を閉じる";
    flags.pages = flags.figures;
    const route = {
      ...(kind === "Hermes" ? HERMES_ROUTE : NATIVE_ROUTE),
      provider: "openai" as const,
      capabilities: { ...NATIVE_ROUTE.capabilities, supportsTools: true },
    };
    setPublicWebSearch(kind === "公開検索", route, kind !== "通常経路");
    const { ports } = preflightPorts(route);
    const reply: ChatMessage = {
      id: "reply",
      sessionId: "session-1",
      role: "assistant",
      content: "図",
      createdAt: "",
      metadata: '{"tool_calls":[]}',
      isSummarized: 1,
    };
    const tool = {
      name: "show_figure",
      description: "図",
      inputSchema: { type: "object" as const, properties: {}, required: [] },
    };
    const tools = [tool, { ...tool, name: "show_page" }];
    ports.runtime.snapshotAgentTools = () => tools;
    Object.assign(ports.get(), {
      agentMode: kind !== "Agentなし",
      activeSessionId: kind === "新規会話" ? null : reply.sessionId,
      sessionAgentToolsSnapshot: kind === "道具なし" ? [] : tools,
      messages: [
        reply,
        { ...reply, id: "other", sessionId: "other" },
        { ...reply, id: "user", role: "user" },
      ],
    });
    const restore = registerChatContextPreparation({
      capture: (input) => ({ value: input }),
      prepare: vi.fn(),
      isAuthorityCurrent: () => true,
    });
    try {
      const result = await createChatTurnPreflight(ports)({
        content: "続けて",
        options: {
          pageRevision: (message) => (message === reply ? 0 : undefined),
        },
      });
      const snapshot = result?.preparationSnapshot?.value;
      expect(
        Boolean(
          (snapshot as { showPageAvailable?: boolean })?.showPageAvailable,
        ),
      ).toBe(kind === "対象" || kind === "新規会話");
      expect(snapshot).toBeDefined();
      if (kind === "対象" || kind === "新規会話")
        expect(snapshot).toHaveProperty("showFigureAvailable", true);
      else expect(snapshot).not.toHaveProperty("showFigureAvailable", true);
      if (kind === "対象") {
        expect(snapshot).toHaveProperty("figureHistory", {
          sessionId: reply.sessionId,
          metadata: [reply.metadata],
          revise: { row: 0, index: 0 },
        });
      } else expect(snapshot).not.toHaveProperty("figureHistory");
    } finally {
      restore();
      flags.figures = false;
      flags.pages = false;
    }
  });
});

// 予約量の期待値（静的な指示文に同じ式を当てたもの）。カタログの読込の仕組みに依らない。
function expectedReserve(hermes: boolean): number {
  const pick = (control: typeof JA_AGENT_CONTROL) =>
    countTokens(
      `\n\n${hermes ? control.webSearchInstructionHermes : control.webSearchInstruction}`,
    );
  return Math.max(pick(JA_AGENT_CONTROL), pick(EN_AGENT_CONTROL));
}

describe("公開 Web 検索の予約量（chatTurnPreflight）", () => {
  // 送信の前段の文脈の準備は、この試験では実行しない（予約量の計算だけを見る）。
  let restoreContextPreparation: () => void = () => undefined;
  beforeEach(() => {
    restoreContextPreparation = registerChatContextPreparation({
      prepare: async () => {
        throw new Error("not used by the reserve test");
      },
      isAuthorityCurrent: () => true,
    });
  });
  afterEach(() => {
    restoreContextPreparation();
    vi.clearAllMocks();
  });

  it("Ollama の送信準備ではセッションの控えを保ち、今回の道具から図を除く", async () => {
    const route = { ...NATIVE_ROUTE, provider: "ollama" as const };
    setPublicWebSearch(false, route);
    const { ports } = preflightPorts(route);
    const snapshot = ["get_scene", "show_figure"].map((name) => ({
      name,
      description: name,
      inputSchema: { type: "object" as const, properties: {}, required: [] },
    }));
    ports.get().sessionAgentToolsSnapshot = snapshot;
    const result = await createChatTurnPreflight(ports)({ content: "図" });
    expect(result?.turnAgentToolsSnapshot).toEqual([snapshot[0]]);
    expect(snapshot).toHaveLength(2);
  });

  it("公開検索でない時は、予約量を足さない", async () => {
    const off = await overheadFor(false, NATIVE_ROUTE);
    const offHermes = await overheadFor(false, HERMES_ROUTE);
    expect(offHermes).toBe(off);
  });

  it("公開検索の時、予約量は ja と en の webSearchInstruction の大きい方", async () => {
    const off = await overheadFor(false, NATIVE_ROUTE);
    const on = await overheadFor(true, NATIVE_ROUTE);
    expect(on - off).toBe(expectedReserve(false));
  });

  it("Hermes の時は webSearchInstructionHermes の大きい方", async () => {
    const off = await overheadFor(false, HERMES_ROUTE);
    const on = await overheadFor(true, HERMES_ROUTE);
    expect(on - off).toBe(expectedReserve(true));
  });

  it("予約量の数値は固定値と一致する（基点で測った値）", async () => {
    const off = await overheadFor(false, NATIVE_ROUTE);
    const on = await overheadFor(true, NATIVE_ROUTE);
    const offHermes = await overheadFor(false, HERMES_ROUTE);
    const onHermes = await overheadFor(true, HERMES_ROUTE);
    expect({
      reserve: on - off,
      reserveHermes: onHermes - offHermes,
    }).toEqual(RESERVE_PINS);
  });
});

// この試験の基点（application の送信コードは master と同じ）で測った予約量（token 数）。
// PR-B の変更で値が変わったら、この試験が落ちる。
const RESERVE_PINS = { reserve: 423, reserveHermes: 497 };

describe("道具の一覧の読み込みを送信が待つ（chatTurnPreflight）", () => {
  let restoreContextPreparation: () => void = () => undefined;
  beforeEach(() => {
    restoreContextPreparation = registerChatContextPreparation({
      prepare: async () => {
        throw new Error("not used by the load-wait test");
      },
      isAuthorityCurrent: () => true,
    });
  });
  afterEach(() => {
    restoreContextPreparation();
    vi.clearAllMocks();
  });
  const route = {
    ...NATIVE_ROUTE,
    provider: "openai" as const,
    capabilities: { ...NATIVE_ROUTE.capabilities, supportsTools: true },
  };

  it("読み込み前の送信は、読み込みの完了まで決まらない", async () => {
    setPublicWebSearch(false, route);
    const { ports } = preflightPorts(route);
    let finishLoading: () => void = () => undefined;
    const loading = new Promise<void>((resolve) => {
      finishLoading = resolve;
    });
    const snapshot = vi.fn(() => []);
    ports.runtime.awaitAgentToolCatalog = () => loading;
    ports.runtime.snapshotAgentTools = snapshot;

    const decision = createChatTurnPreflight(ports)({ content: "こんにちは" });
    expect(decision).toBeInstanceOf(Promise);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(snapshot).not.toHaveBeenCalled();

    finishLoading();
    expect(await decision).not.toBeNull();
    expect(snapshot).toHaveBeenCalledTimes(1);
  });

  it("読み込みに失敗したら送らず、エラーを返す", async () => {
    setPublicWebSearch(false, route);
    const { ports } = preflightPorts(route);
    ports.runtime.awaitAgentToolCatalog = () =>
      Promise.reject(new Error("道具の定義の読み込みに失敗"));

    await expect(
      createChatTurnPreflight(ports)({ content: "こんにちは" }),
    ).rejects.toThrow("道具の定義の読み込みに失敗");
    expect(ports.runtime.releaseSendPreflight).toHaveBeenCalledWith("claim-1");
  });
});
